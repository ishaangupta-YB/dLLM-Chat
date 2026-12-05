// KB evaluation runner (report §6). Runs the real agent in Node against a
// set: in-memory store → real ingestion → real KbService → runKbAgent, with
// the model reached through the app's /api/kb/* routes (a running server).
//
//   npx vite-node --config vitest.config.ts scripts/kb-eval/run.ts -- --set tests/eval/sets/smoke.json \
//       --mode record|replay|live --base http://localhost:3000 \
//       [--model mercury-3] [--provider mercury] [--effort low] [--profile lookup]
//       [--repeat 1] [--only smoke-01,smoke-02] [--egress snippets]
//
// Writes runs/<date>-<sha>-<provider>-<model>-<effort>/{results.jsonl,summary.json,summary.md}.
// Record/replay recordings live in tests/eval/recordings/<set>/<provider>-<model>-<effort>.
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createMemoryStore } from '@/lib/kb/store';
import { ingestFile } from '@/lib/kb/ingest/pipeline';
import { createKbService } from '@/lib/kb/service/kb-service';
import { runKbAgent } from '@/lib/kb/agent/run';
import { createHttpGateway } from '@/lib/kb/rlm/gateway';
import type { EgressMode, KbAgentEvent } from '@/lib/kb/contracts';
import type { ProviderId } from '@/lib/ai/types';
import type { ReasoningEffort } from '@/lib/types';
import { createReplayFetch, type ReplayMode } from '../../tests/eval/replay';
import { scoreItem, summarize } from '../../tests/eval/score';
import type { EvalResult, EvalSet } from '../../tests/eval/types';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : fallback;
}

async function main() {
  const setPath = path.resolve(arg('set', 'tests/eval/sets/smoke.json')!);
  const mode = arg('mode', 'live') as ReplayMode;
  const baseUrl = arg('base', 'http://localhost:3000')!;
  const provider = arg('provider') as ProviderId | undefined;
  const model = arg('model', 'mercury-3')!;
  const effort = arg('effort', 'low') as ReasoningEffort;
  const profile = (arg('profile', 'lookup') as 'lookup' | 'deep');
  const egressMode = arg('egress', 'snippets') as EgressMode;
  const repeat = Math.max(1, Number(arg('repeat', '1')));
  const only = arg('only')?.split(',').filter(Boolean);
  /** Exit 1 when grounded accuracy falls below this (CI regression gate). */
  const minGrounded = arg('min-grounded') ? Number(arg('min-grounded')) : undefined;

  const set = JSON.parse(readFileSync(setPath, 'utf8')) as EvalSet;
  const store = createMemoryStore();
  const collectionId = 'eval';
  const now = Date.now();
  await store.putCollection({ id: collectionId, name: set.name, createdAt: now, updatedAt: now, egressMode });
  const docTexts = new Map<string, string>();
  for (const d of set.docs) {
    const text = d.text ?? readFileSync(path.resolve(path.dirname(setPath), d.path!), 'utf8');
    const bytes = new TextEncoder().encode(text);
    const rec = await ingestFile(store, { name: d.name, mime: d.mime, bytes: bytes.buffer as ArrayBuffer }, collectionId, {
      // Content-derived ids keep request bodies identical across runs, so replay hits.
      docId: (sha) => `d${sha.slice(0, 11)}`,
    });
    if (rec.status !== 'ready') throw new Error(`ingest failed for ${d.name}: ${rec.error ?? rec.status}`);
    const canon = await store.getCanon(rec.id);
    docTexts.set(d.name, canon?.text ?? '');
  }
  const service = createKbService(store);
  await service.setScope([collectionId]);

  const sha = execSync('git rev-parse --short HEAD').toString().trim();
  const tag = `${provider ?? 'default'}-${model.replace(/[^a-z0-9.-]+/gi, '_')}-${effort}`;
  const outDir = path.resolve('runs', `${new Date().toISOString().slice(0, 10)}-${sha}-${tag}-${set.name}-${mode}`);
  mkdirSync(outDir, { recursive: true });
  const recordings = process.env.REC_DIR ?? process.env.REC_DIR ?? path.resolve('tests/eval/recordings', set.name, tag);

  const items = set.items.filter((it) => !only || only.includes(it.id));
  const results: EvalResult[] = [];
  const scores = [];
  const lines: string[] = [];
  for (let r = 0; r < repeat; r++) {
    for (const item of items) {
      let calls = 0;
      const fetchImpl = createReplayFetch({ mode, dir: recordings, baseUrl, onCall: () => calls++ });
      const gateway = createHttpGateway(fetchImpl);
      const events: KbAgentEvent[] = [];
      let answer = '';
      const started = Date.now();
      const ctrl = new AbortController();
      let view;
      let error: string | undefined;
      try {
        view = await runKbAgent({
          runId: `${item.id}-r${r}`,
          chatId: `eval-${item.id}`,
          question: item.question,
          collectionIds: [collectionId],
          provider,
          model,
          effort,
          profile,
          egressMode,
          service,
          gateway,
          signal: ctrl.signal,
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
      };
      const score = scoreItem(item, result, (name) => docTexts.get(name));
      results.push(result);
      scores.push(score);
      lines.push(JSON.stringify({ ...result, score, events: events.length }));
      console.log(
        `${item.id}  ${score.grounded ? 'GROUNDED' : score.correct ? 'correct ' : 'wrong   '}  ${result.status}/${result.stoppedBy}  ${(result.ms / 1000).toFixed(1)}s  calls=${calls}  cites=${score.citationExact}/${score.citationTotal}${result.error ? `  error=${result.error}` : ''}`,
      );
    }
  }
  const summary = summarize(scores, results);
  writeFileSync(path.join(outDir, 'results.jsonl'), lines.join('\n') + '\n');
  writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify({ set: set.name, mode, provider, model, effort, profile, egressMode, repeat, sha, summary }, null, 2));
  const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : 'n/a');
  const md = [
    `# ${set.name} · ${tag} · ${mode} · ${sha}`,
    '',
    `| Metric | Value |`,
    `|---|---|`,
    `| Items | ${summary.n} |`,
    `| Accuracy | ${pct(summary.accuracy)} |`,
    `| Grounded accuracy (95% CI) | ${pct(summary.groundedAccuracy)} (${pct(summary.groundedCI[0])}–${pct(summary.groundedCI[1])}) |`,
    `| Citation exact rate | ${pct(summary.citationExactRate)} |`,
    `| Abstention precision / recall | ${pct(summary.abstentionPrecision)} / ${pct(summary.abstentionRecall)} |`,
    `| Evidence F1 (mean) | ${summary.meanEvidenceF1 === null ? 'n/a' : summary.meanEvidenceF1.toFixed(2)} |`,
    `| Latency p50 / p95 / max | ${(summary.latencyP50 / 1000).toFixed(1)} s / ${(summary.latencyP95 / 1000).toFixed(1)} s / ${(summary.latencyMax / 1000).toFixed(1)} s |`,
    `| Server calls (median) | ${summary.callsMedian} |`,
    `| Egress chars median / p95 | ${Math.round(summary.egressMedian)} / ${Math.round(summary.egressP95)} |`,
    `| Cost (total) | $${summary.costTotal.toFixed(4)} |`,
    `| Stopped by | ${Object.entries(summary.stoppedBy).map(([k, v]) => `${k}: ${v}`).join(', ')} |`,
  ].join('\n');
  writeFileSync(path.join(outDir, 'summary.md'), md + '\n');
  console.log(`\n${md}\n\nwrote ${outDir}`);
  if (minGrounded !== undefined && !(summary.groundedAccuracy >= minGrounded)) {
    console.error(`grounded accuracy ${summary.groundedAccuracy} is below --min-grounded ${minGrounded}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
