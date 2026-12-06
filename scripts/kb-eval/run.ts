// KB evaluation runner (report §6; benchmark protocol: docs/kb/BENCH.md).
// Runs the real agent in Node against a set: in-memory store → real ingestion →
// real KbService (BM25 + the app's embedder, cached on disk) → runKbAgent, with
// the model reached through the app's /api/kb/* routes (a running server).
//
//   npx vite-node --config vitest.config.ts scripts/kb-eval/run.ts -- --set tests/eval/sets/smoke.json \
//       --mode record|replay|live --base http://localhost:3000 \
//       [--model mercury-3] [--provider mercury] [--effort low] [--profile lookup]
//       [--embed arctic|gemma|off] [--decisions auto|local] [--egress snippets]
//       [--split dev|test] [--only id1,id2] [--limit N] [--concurrency 4] [--repeat 1]
//       [--tag name] [--out runs/<dir>] [--min-grounded 0.9] [--events]
//
// --events also writes every agent event and the root step requests of each item
// to <out>/events/<id>-r<n>.json (error analysis).
//
// Writes <out>/{results.jsonl,summary.json,summary.md}; default out is
// runs/<date>-<sha>-<tag>-<set>-<mode>[-<split>]. Record/replay recordings live in
// tests/eval/recordings/<set>/<provider>-<model>-<effort> (REC_DIR overrides).
// --embed defaults to arctic (the browser's WASM tier); the committed smoke
// recordings were made BM25-only, so eval:replay passes --embed off.
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createMemoryStore } from '@/lib/kb/store';
import { ingestFile } from '@/lib/kb/ingest/pipeline';
import { createKbService, type LocalKbService } from '@/lib/kb/service/kb-service';
import { runKbAgent } from '@/lib/kb/agent/run';
import { createHttpGateway } from '@/lib/kb/rlm/gateway';
import { ARCTIC_EMBED_XS, EMBEDDING_GEMMA, type EmbedModelSpec } from '@/lib/kb/embed/models';
import { createTransformersEmbedder } from '@/lib/kb/embed/transformers-embedder';
import type { Embedder } from '@/lib/kb/embed/types';
import type { EgressMode, KbAgentEvent, KbStepRequest } from '@/lib/kb/contracts';
import type { ProviderId } from '@/lib/ai/types';
import type { ReasoningEffort } from '@/lib/types';
import { createReplayFetch, type ReplayMode } from '../../tests/eval/replay';
import { scoreItem, summarize, type Summary } from '../../tests/eval/score';
import type { EvalItem, EvalResult, EvalSet, ItemScore } from '../../tests/eval/types';
import { cachedEmbedder } from './embed-cache';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : fallback;
}

const DEFAULT_COLLECTION = 'eval';
const TEXT_MIME = /^(text\/|application\/(json|xml|xhtml))/;

/** Content-derived doc ids keep request bodies identical across runs (replay hits). Collections other than the default get a suffix so one text can live in several libraries. */
function docIdFor(collection: string) {
  const suffix = collection === DEFAULT_COLLECTION ? '' : `-${createHash('sha1').update(collection).digest('hex').slice(0, 8)}`;
  return (sha: string) => `d${sha.slice(0, 11)}${suffix}`;
}

function embedSpec(name: string): EmbedModelSpec | null {
  if (name === 'off') return null;
  if (name === 'arctic') return { ...ARCTIC_EMBED_XS, device: 'cpu' };
  if (name === 'gemma') return { ...EMBEDDING_GEMMA, device: 'cpu' };
  throw new Error(`--embed must be arctic, gemma or off (got ${name})`);
}

/** Runs async jobs with at most `limit` in flight, preserving result order. */
async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/**
 * What the root model saw: the user-role messages (opening, then one
 * observation per turn) of the last /api/kb/step request whose opening is this
 * question's task. Sub-agent steps have a different task and are skipped.
 */
function rootContexts(steps: KbStepRequest[], question: string): string[] {
  const task = `## Task\n\n${question.trim()}`;
  for (let i = steps.length - 1; i >= 0; i--) {
    const msgs = steps[i].messages;
    const firstUser = msgs.find((m) => m.role === 'user');
    const text = typeof firstUser?.content === 'string' ? firstUser.content : '';
    if (!text.startsWith(task)) continue;
    return msgs.filter((m) => m.role === 'user' || m.role === 'tool').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
  }
  return [];
}

function fmtSummary(title: string, s: Summary): string {
  const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : 'n/a');
  const ci = (c: [number, number]) => `${pct(c[0])}–${pct(c[1])}`;
  return [
    `# ${title}`,
    '',
    `| Metric | Value |`,
    `|---|---|`,
    `| Items | ${s.n} |`,
    `| Accuracy (Wilson 95%) | ${pct(s.accuracy)} (${ci(s.accuracyWilson)}) |`,
    `| Grounded accuracy (Wilson 95%) | ${pct(s.groundedAccuracy)} (${ci(s.groundedWilson)}) |`,
    `| Answer token F1 (mean) | ${s.meanAnswerF1 === null ? 'n/a' : s.meanAnswerF1.toFixed(3)} |`,
    `| Citation exact rate | ${pct(s.citationExactRate)} |`,
    `| Cited gold-doc recall (mean) | ${s.meanCitedDocRecall === null ? 'n/a' : s.meanCitedDocRecall.toFixed(3)} |`,
    `| Evidence F1 (mean) | ${s.meanEvidenceF1 === null ? 'n/a' : s.meanEvidenceF1.toFixed(3)} |`,
    `| Abstention precision / recall | ${pct(s.abstentionPrecision)} / ${pct(s.abstentionRecall)} |`,
    `| Latency p50 / p95 / max | ${(s.latencyP50 / 1000).toFixed(1)} s / ${(s.latencyP95 / 1000).toFixed(1)} s / ${(s.latencyMax / 1000).toFixed(1)} s |`,
    `| Server calls (median) | ${s.callsMedian} |`,
    `| Egress chars median / p95 | ${Math.round(s.egressMedian)} / ${Math.round(s.egressP95)} |`,
    `| Cost (total) | $${s.costTotal.toFixed(4)} |`,
    `| Stopped by | ${Object.entries(s.stoppedBy).map(([k, v]) => `${k}: ${v}`).join(', ')} |`,
  ].join('\n');
}

async function main() {
  const setPath = path.resolve(arg('set', 'tests/eval/sets/smoke.json')!);
  const mode = arg('mode', 'live') as ReplayMode;
  const baseUrl = arg('base', 'http://localhost:3000')!;
  const provider = arg('provider') as ProviderId | undefined;
  const model = arg('model', 'mercury-3')!;
  const effort = arg('effort', 'low') as ReasoningEffort;
  const profile = arg('profile', 'lookup') as 'lookup' | 'deep';
  const egressMode = arg('egress', 'snippets') as EgressMode;
  const decisions = arg('decisions', 'auto') as 'auto' | 'local';
  const embedName = arg('embed', 'arctic')!;
  const repeat = Math.max(1, Number(arg('repeat', '1')));
  const concurrency = Math.max(1, Number(arg('concurrency', '1')));
  const split = arg('split') as 'dev' | 'test' | undefined;
  const limit = arg('limit') ? Number(arg('limit')) : undefined;
  const only = arg('only')?.split(',').filter(Boolean);
  /** Exit 1 when grounded accuracy falls below this (CI regression gate). */
  const minGrounded = arg('min-grounded') ? Number(arg('min-grounded')) : undefined;
  const dumpEvents = process.argv.includes('--events');

  const set = JSON.parse(readFileSync(setPath, 'utf8')) as EvalSet;
  let items = set.items.filter((it) => (!only || only.includes(it.id)) && (!split || it.split === split));
  if (limit !== undefined) items = items.slice(0, limit);
  const usedCollections = new Set(items.map((it) => it.collection ?? DEFAULT_COLLECTION));

  // ---- Embedder (the browser's WASM tier unless told otherwise), cached on disk.
  const spec = embedSpec(embedName);
  let embedder: Embedder | undefined;
  if (spec) {
    const inner = createTransformersEmbedder(spec, { modelBase: process.env.NEXT_PUBLIC_KB_MODEL_BASE });
    await inner.load();
    embedder = cachedEmbedder(inner, path.resolve(process.env.KB_EMBED_CACHE ?? 'bench/cache/embed'));
  }

  // ---- Ingestion: every doc of every collection the selected items use.
  const t0 = Date.now();
  const store = createMemoryStore();
  const now = Date.now();
  const docTexts = new Map<string, string>(); // `${collection}\0${docName}` → canon text
  const docNames = new Map<string, string>(); // docId → EvalDoc.name
  for (const col of usedCollections) await store.putCollection({ id: col, name: `${set.name}/${col}`, createdAt: now, updatedAt: now, egressMode });
  let ingested = 0;
  let ingestChars = 0;
  for (const d of set.docs) {
    const col = d.collection ?? DEFAULT_COLLECTION;
    if (!usedCollections.has(col)) continue;
    let bytes: ArrayBuffer;
    if (d.text !== undefined) bytes = new TextEncoder().encode(d.text).buffer as ArrayBuffer;
    else {
      const file = path.resolve(path.dirname(setPath), d.path!);
      const buf = TEXT_MIME.test(d.mime) ? new TextEncoder().encode(readFileSync(file, 'utf8')) : new Uint8Array(readFileSync(file));
      bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    }
    const rec = await ingestFile(store, { name: d.name, mime: d.mime, bytes }, col, { docId: docIdFor(col) });
    if (rec.status !== 'ready') throw new Error(`ingest failed for ${col}/${d.name}: ${rec.error ?? rec.status}`);
    const canon = await store.getCanon(rec.id);
    docTexts.set(`${col}\0${d.name}`, canon?.text ?? '');
    docNames.set(rec.id, d.name);
    ingested++;
    ingestChars += canon?.text.length ?? 0;
    if (ingested % 500 === 0) console.log(`ingested ${ingested} docs (${(ingestChars / 1e6).toFixed(1)}M chars, ${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  }
  const ingestMs = Date.now() - t0;
  console.log(`ingested ${ingested} docs, ${(ingestChars / 1e6).toFixed(2)}M chars in ${(ingestMs / 1000).toFixed(1)} s`);

  // ---- One service per collection (scope is per service), embedded before the first question.
  const services = new Map<string, LocalKbService>();
  const t1 = Date.now();
  for (const col of usedCollections) {
    const service = createKbService(store, embedder ? { embedder, autoEmbed: true } : {});
    await service.setScope([col]);
    services.set(col, service);
  }
  if (embedder) {
    for (const s of services.values()) await s.whenEmbedded();
  }
  const embedMs = Date.now() - t1;
  if (embedder) console.log(`embedded in ${(embedMs / 1000).toFixed(1)} s`, (embedder as ReturnType<typeof cachedEmbedder>).stats());

  const sha = execSync('git rev-parse --short HEAD').toString().trim();
  const dirty = execSync('git status --porcelain -- lib app scripts tests/eval').toString().trim().length > 0;
  const tag = arg('tag') ?? `${provider ?? 'default'}-${model.replace(/[^a-z0-9.-]+/gi, '_')}-${effort}`;
  const outDir = path.resolve(arg('out') ?? path.join('runs', `${new Date().toISOString().slice(0, 10)}-${sha}${dirty ? '+dirty' : ''}-${tag}-${set.name}-${mode}${split ? `-${split}` : ''}`));
  mkdirSync(outDir, { recursive: true });
  if (dumpEvents) mkdirSync(path.join(outDir, 'events'), { recursive: true });
  const recordings = process.env.REC_DIR ?? path.resolve('tests/eval/recordings', set.name, `${provider ?? 'default'}-${model.replace(/[^a-z0-9.-]+/gi, '_')}-${effort}`);

  const runOne = async (item: EvalItem, r: number) => {
    const col = item.collection ?? DEFAULT_COLLECTION;
    const service = services.get(col)!;
    let calls = 0;
    const steps: KbStepRequest[] = [];
    const replayFetch = createReplayFetch({ mode, dir: recordings, baseUrl, onCall: () => calls++ });
    const fetchImpl: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/kb/step') && typeof init?.body === 'string') {
        try {
          steps.push(JSON.parse(init.body) as KbStepRequest);
        } catch {
          /* not JSON: nothing to capture */
        }
      }
      return replayFetch(input, init);
    };
    const gateway = createHttpGateway(fetchImpl);
    const events: KbAgentEvent[] = [];
    let answer = '';
    const started = Date.now();
    let view;
    let error: string | undefined;
    try {
      view = await runKbAgent({
        runId: `${item.id}-r${r}`,
        chatId: `eval-${item.id}`,
        question: item.question,
        collectionIds: [col],
        provider,
        model,
        effort,
        profile,
        egressMode,
        service,
        gateway,
        decisions,
        signal: new AbortController().signal,
        emit: (e) => {
          events.push(e);
          if (e.t === 'answer') answer = e.text;
        },
        // Unattended runs: clarifications proceed on stated assumptions, consent prompts are approved once.
        approve: async (req) =>
          req.kind === 'clarify' ? { id: req.id, type: 'answer', text: 'Proceed with your best interpretation.' } : { id: req.id, type: 'approved', scope: 'once' },
      });
    } catch (err) {
      error = (err as Error).message;
    }
    const finish = events.findLast((e) => e.t === 'finish') as Extract<KbAgentEvent, { t: 'finish' }> | undefined;
    const names = docNames;
    const touched = new Set<string>();
    for (const e of events) {
      if (e.t === 'egress') for (const id of e.docIds) touched.add(names.get(id) ?? id);
      if (e.t === 'citation') touched.add(e.citation.docName);
    }
    const gates = events
      .filter((e): e is Extract<KbAgentEvent, { t: 'decision' }> => e.t === 'decision')
      .map((e) => ({ gate: e.gate, engine: e.engine, choice: e.choice, fallback: /\(fallback: ([a-z-]+)\)/.exec(e.reason ?? '')?.[1] ?? null, ms: e.ms }));
    const result: EvalResult = {
      id: item.id,
      answer,
      status: view?.status ?? finish?.status ?? 'failed',
      stoppedBy: view?.stoppedBy ?? finish?.stoppedBy ?? 'error',
      citations: view?.citations ?? [],
      ms: Date.now() - started,
      serverCalls: calls,
      egressChars: view?.usage?.egressChars ?? 0,
      costUsd: view?.usage?.costUsd ?? 0,
      error: error ?? view?.error,
      contexts: rootContexts(steps, item.question),
      touchedDocs: [...touched],
      turns: view?.usage?.turns,
      inputTokens: view?.usage?.tokensIn,
      outputTokens: view?.usage?.tokensOut,
    };
    const score = scoreItem(item, result, (name) => docTexts.get(`${col}\0${name}`));
    if (dumpEvents) writeFileSync(path.join(outDir, 'events', `${item.id}-r${r}.json`), JSON.stringify({ events, steps }, null, 1));
    console.log(
      `${item.id}  ${score.grounded ? 'GROUNDED' : score.correct ? 'correct ' : 'wrong   '}  ${result.status}/${result.stoppedBy}  ${(result.ms / 1000).toFixed(1)}s  calls=${calls}  cites=${score.citationExact}/${score.citationTotal}${result.error ? `  error=${result.error}` : ''}`,
    );
    return { item, result, score, line: JSON.stringify({ ...result, question: item.question, answers: item.answers, split: item.split, type: item.type, repeat: r, score, gates, events: events.length }) };
  };

  const done: Awaited<ReturnType<typeof runOne>>[] = [];
  for (let r = 0; r < repeat; r++) done.push(...(await pool(items, concurrency, (it) => runOne(it, r))));

  const scores: ItemScore[] = done.map((d) => d.score);
  const results: EvalResult[] = done.map((d) => d.result);
  const summary = summarize(scores, results);
  const strata: Record<string, Summary> = {};
  for (const key of ['split', 'type'] as const) {
    const groups = new Map<string, number[]>();
    done.forEach((d, i) => {
      const v = d.item[key];
      if (v) groups.set(`${key}=${v}`, [...(groups.get(`${key}=${v}`) ?? []), i]);
    });
    for (const [g, idx] of groups) strata[g] = summarize(idx.map((i) => scores[i]), idx.map((i) => results[i]));
  }
  writeFileSync(path.join(outDir, 'results.jsonl'), done.map((d) => d.line).join('\n') + '\n');
  writeFileSync(
    path.join(outDir, 'summary.json'),
    JSON.stringify(
      { set: set.name, setPath: path.relative(process.cwd(), setPath), mode, provider, model, effort, profile, egressMode, decisions, embed: embedName, split, concurrency, repeat, sha, dirty, ingest: { docs: ingested, chars: ingestChars, ms: ingestMs }, embedMs, summary, strata },
      null,
      2,
    ),
  );
  const md = [fmtSummary(`${set.name} · ${tag} · ${mode}${split ? ` · ${split}` : ''} · ${sha}${dirty ? '+dirty' : ''}`, summary)];
  for (const [g, s] of Object.entries(strata)) md.push('', fmtSummary(g, s).replace(/^# /, '## '));
  writeFileSync(path.join(outDir, 'summary.md'), md.join('\n') + '\n');
  console.log(`\n${md[0]}\n\nwrote ${outDir}`);
  for (const s of services.values()) s.dispose();
  if (minGrounded !== undefined && !(summary.groundedAccuracy >= minGrounded)) {
    console.error(`grounded accuracy ${summary.groundedAccuracy} is below --min-grounded ${minGrounded}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
