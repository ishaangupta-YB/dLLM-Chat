// Fidelity check: run the real KB service (createKbService over an in-memory
// store, documents ingested as .txt canons) on a BEIR set with the cached
// embeddings, and compare its kb.bm25 / kb.semantic / kb.hybrid results
// (k = 100, MaxP) with the evaluator's TREC runs (bm25, dense, hybrid).
//   npx vite-node --config vitest.config.ts scripts/kb-bench/beir/fidelity.ts -- --set scifact
// Requires: run.ts --set <set> --config bm25 --config dense --config hybrid --trec
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PIPELINE_VERSION } from '@/lib/kb/contracts';
import type { Embedder } from '@/lib/kb/embed/types';
import { createKbService } from '@/lib/kb/service/kb-service';
import { textToBlocks } from '@/lib/kb/ingest/markdown';
import { buildCanon } from '@/lib/kb/canon';
import { createTestStore } from '@/tests/unit/kb-service-helpers';
import { MODELS, RUNS, chunkCorpus, embedAll, loadSet } from './common';
import { maxP } from './evaluate';
import { Bm25Index } from '@/lib/kb/index/bm25';
import { VectorIndex } from '@/lib/kb/index/vectors';
import { reciprocalRankFusion } from '@/lib/kb/index/fusion';
import type { Hit } from '@/lib/kb/types';

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}

async function main() {
  const set = loadSet(arg('set', 'scifact'));
  const cc = chunkCorpus(set, {});
  const emb = await embedAll(set, 'arctic', {}, cc);
  const byText = new Map<string, Float32Array>();
  cc.embedTexts.forEach((t, i) => byText.set(t, emb.docVecs[i]));
  const byQuery = new Map(set.queries.map((q) => [q.text, emb.queryVecs.get(q._id)!]));
  let misses = 0;
  const spec = MODELS.arctic;
  const embedder: Embedder = {
    modelId: spec.id,
    dim: spec.dim,
    dtype: spec.dtype,
    async embed(texts, kind) {
      return texts.map((t) => {
        const v = kind === 'query' ? byQuery.get(t) : byText.get(t);
        if (!v) {
          misses++;
          return new Float32Array(spec.dim);
        }
        return v;
      });
    },
  };

  const store = createTestStore();
  for (const d of set.corpus) {
    const canon = buildCanon(d._id, textToBlocks(d.title ? `${d.title}\n\n${d.text}` : d.text));
    if (!canon.text) continue;
    await store.putCanon(canon);
    await store.putDoc({
      id: d._id,
      collectionId: 'c1',
      name: `${d._id}.txt`,
      mime: 'text/plain',
      format: 'text',
      bytes: canon.text.length,
      sha256: createHash('sha256').update(canon.text).digest('hex'),
      createdAt: 1,
      updatedAt: 1,
      status: 'ready',
      chars: canon.text.length,
      pipelineVersion: PIPELINE_VERSION,
    });
  }
  // Documents with identical canonical text get one representative id: the fake embedder returns
  // one vector per distinct text, while the cached run embedded duplicates in different batches
  // (float-rounding differences), so only their relative order may legitimately differ.
  const rep = new Map<string, string>();
  const firstByText = new Map<string, string>();
  for (const c of cc.canons) {
    const r = firstByText.get(c.text) ?? c.docId;
    firstByText.set(c.text, r);
    rep.set(c.docId, r);
  }
  const collapse = (ids: string[]) => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const d of ids) {
      const r = rep.get(d) ?? d;
      if (!seen.has(r)) out.push(r);
      seen.add(r);
    }
    return out;
  };
  const kb = createKbService(store, { embedder, persist: false, queryEmbedTimeoutMs: 60_000 });
  const t0 = performance.now();
  await kb.bm25('warm up', { k: 1 });
  await kb.whenEmbedded();
  await kb.semantic('warm up', { k: 1 }); // first semantic call warms the embedder
  await new Promise((r) => setTimeout(r, 50));
  console.error(`service loaded + embedded in ${((performance.now() - t0) / 1000).toFixed(1)} s; embed misses ${misses}`);

  // The evaluator's code path (as in evaluate.ts), fed the same text-canonical vectors as the fake embedder.
  const bm = new Bm25Index();
  for (const sh of cc.shards) bm.addShard(sh);
  const vi = new VectorIndex({ modelId: spec.id, dim: spec.dim, dtype: spec.dtype });
  const groups = new Map<string, number[]>();
  cc.rows.forEach((r, i) => (groups.get(r.docId) ?? groups.set(r.docId, []).get(r.docId)!).push(i));
  for (const [d, idx] of groups) vi.add(d, idx.map((i) => cc.rows[i]), idx.map((i) => byText.get(cc.embedTexts[i])!));
  const ids = cc.canons.map((c) => c.docId);
  const evalPath = (fn: string, q: { _id: string; text: string }): string[] => {
    const v = emb.queryVecs.get(q._id)!;
    let hits: Hit[];
    if (fn === 'bm25') hits = bm.search(q.text, { k: 100, docIds: ids });
    else if (fn === 'semantic') hits = vi.search(v, { k: 100, docIds: ids });
    else hits = reciprocalRankFusion([bm.search(q.text, { k: 100, docIds: ids }), vi.search(v, { k: 100, docIds: ids })], { limit: 100 });
    return maxP(hits);
  };
  const trec = (cfg: string) => {
    const m = new Map<string, string[]>();
    for (const l of readFileSync(path.join(RUNS, set.name, `${cfg}.trec`), 'utf8').split('\n').filter(Boolean)) {
      const [q, , d] = l.split(' ');
      (m.get(q) ?? m.set(q, []).get(q)!).push(d);
    }
    return m;
  };
  const out: Record<string, unknown> = { set: set.name };
  for (const [fn, cfg] of [
    ['bm25', 'bm25'],
    ['semantic', 'dense'],
    ['hybrid', 'hybrid'],
  ] as const) {
    const ref = trec(cfg);
    let identical = 0;
    let identicalModuloDuplicates = 0;
    let identicalSameVectors = 0;
    let firstDiff: number[] = [];
    const sources = new Set<string>();
    for (const q of set.queries) {
      const hits = await kb[fn](q.text, { k: 100 });
      hits.forEach((h) => sources.add(h.source));
      const got = maxP(hits);
      const want = ref.get(q._id) ?? [];
      const same = evalPath(fn, q);
      if (same.length === got.length && same.every((d, i) => d === got[i])) identicalSameVectors++;
      const cg = collapse(got);
      const cw = collapse(want);
      if (cg.length === cw.length && cg.every((d, i) => d === cw[i])) identicalModuloDuplicates++;
      if (got.length === want.length && got.every((d, i) => d === want[i])) identical++;
      else {
        const at = got.findIndex((d, i) => d !== want[i]);
        firstDiff.push(at);
        if (process.argv.includes('--debug') && at < 3) console.error(fn, q._id, 'service', hits.slice(Math.max(0, at - 1), at + 3).map((h) => `${h.docId}:${h.start}:${h.score.toFixed(6)}`), 'eval', want.slice(Math.max(0, at - 1), at + 3));
      }
    }
    firstDiff = firstDiff.sort((a, b) => a - b);
    out[fn] = { identicalRankings: identical, identicalModuloDuplicateTexts: identicalModuloDuplicates, identicalToEvaluatorWithSameVectors: identicalSameVectors, queries: set.queries.length, firstDiffRanks: firstDiff.slice(0, 20), sources: [...sources] };
  }
  out.embedMisses = misses;
  console.log(JSON.stringify(out));
  kb.dispose();
}
void main();
