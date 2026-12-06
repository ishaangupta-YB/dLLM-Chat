// BEIR retrieval evaluator for the KB's own retrievers (library; CLI is run.ts).
//
//   npx vite-node --config vitest.config.ts scripts/kb-bench/beir/run.ts -- --set scifact --config hybrid [--config bm25 ...] [--trec]
//
// Writes bench/runs/beir/<set>/<config>.json (summary + per-query metrics) and,
// with --trec, a TREC run file next to it (for pytrec_eval). Embeddings must be
// cached first (embed.ts); a missing cache is built on the fly.
//
// Config names: a base, then any number of `+key=value` overrides, e.g.
//   bm25 | dense | dense-exact | hybrid | hybrid-exact | convex
//   hybrid+rrfK=20   bm25+k1=0.9+b=0.4   bm25+tok=porter   dense+rescore=0.1+minRescore=100
//   dense+model=gemma   hybrid+target=100   convex+alpha=0.3   hybrid+k=10
// Keys: model (arctic|gemma), k (chunks requested, service MAX_K=100), k1, b,
// tok (kb|nostop|nostem|nostop-nostem|porter|lucene), target/max (chunker words),
// rrfK, wBm25, wDense (weighted RRF), depth (per-list fusion depth, service:
// max(k, 50)), rescore (fraction), minRescore (floor; service: max(20k, 256)),
// alpha (convex weight on dense), norm (minmax|zscore).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ChunkOptions } from '@/lib/kb/chunk';
import { Bm25Index } from '@/lib/kb/index/bm25';
import { reciprocalRankFusion } from '@/lib/kb/index/fusion';
import { VectorIndex } from '@/lib/kb/index/vectors';
import { compareHits } from '@/lib/kb/index/bm25';
import type { Hit } from '@/lib/kb/types';
import {
  CACHE,
  MODELS,
  ROOT,
  RUNS,
  SERVICE,
  chunkCorpus,
  embedAll,
  loadSet,
  mean,
  mrrAt,
  ndcgAt,
  quantile,
  recallAt,
  type BeirSet,
  type ChunkedCorpus,
  type EmbeddingCache,
} from './common';
import { setTokenizerMode, type TokMode } from './tokenize-variant';

export interface Config {
  name: string;
  retriever: 'bm25' | 'dense' | 'dense-exact' | 'hybrid' | 'hybrid-exact' | 'convex' | 'convex-exact';
  model: string;
  k: number;
  k1: number;
  b: number;
  /** 'kbv' = the KB tokenizer through the variant code path (equivalence check). */
  tok: TokMode | 'kbv';
  chunk: ChunkOptions;
  rrfK: number;
  wBm25: number;
  wDense: number;
  depth?: number;
  rescore: number;
  minRescore?: number;
  alpha: number;
  norm: 'minmax' | 'zscore';
}

export function parseConfig(name: string): Config {
  const [base, ...over] = name.split('+');
  const retrievers = ['bm25', 'dense', 'dense-exact', 'hybrid', 'hybrid-exact', 'convex', 'convex-exact'];
  if (!retrievers.includes(base)) throw new Error(`unknown base config ${base}`);
  const c: Config = {
    name,
    retriever: base as Config['retriever'],
    model: 'arctic',
    k: SERVICE.MAX_K,
    k1: 1.2,
    b: 0.75,
    tok: 'kb',
    chunk: {},
    rrfK: SERVICE.RRF_K,
    wBm25: 1,
    wDense: 1,
    rescore: SERVICE.RESCORE_FRACTION,
    alpha: 0.5,
    norm: 'minmax',
  };
  for (const o of over) {
    const [key, v] = o.split('=');
    switch (key) {
      case 'model':
        if (!MODELS[v]) throw new Error(`unknown model ${v}`);
        c.model = v;
        break;
      case 'tok':
        c.tok = v as Config['tok'];
        break;
      case 'norm':
        c.norm = v as Config['norm'];
        break;
      case 'target':
        c.chunk = { ...c.chunk, targetWords: Number(v) };
        break;
      case 'max':
        c.chunk = { ...c.chunk, maxWords: Number(v) };
        break;
      case 'k':
      case 'k1':
      case 'b':
      case 'rrfK':
      case 'wBm25':
      case 'wDense':
      case 'depth':
      case 'rescore':
      case 'minRescore':
      case 'alpha':
        (c as unknown as Record<string, number>)[key] = Number(v);
        if (!Number.isFinite(Number(v))) throw new Error(`bad value in ${o}`);
        break;
      default:
        throw new Error(`unknown override ${key}`);
    }
  }
  return c;
}

// ---------------- index construction (memoised across configs) ----------------

interface Built {
  cc: ChunkedCorpus;
  chunkMs: number;
  /** All doc ids, as the service passes them (every in-scope doc). */
  ids: string[];
}
const chunkMemo = new Map<string, Built>();
function chunked(set: BeirSet, chunk: ChunkOptions): Built {
  const key = JSON.stringify(chunk);
  let b = chunkMemo.get(key);
  if (!b) {
    const t = performance.now();
    const cc = chunkCorpus(set, chunk);
    b = { cc, chunkMs: performance.now() - t, ids: cc.canons.map((c) => c.docId) };
    chunkMemo.set(key, b);
  }
  return b;
}

type SearchFn = (q: string, opts: { k: number; docIds?: readonly string[] }) => Hit[];
interface LexIndex {
  search: SearchFn;
  buildMs: number;
  bytes: number;
  heapDelta?: number;
}
const lexMemo = new Map<string, LexIndex>();

function gcHeap(): number | undefined {
  const g = (globalThis as { gc?: () => void }).gc;
  if (!g) return undefined;
  g();
  g();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
}

/** Bytes of the typed arrays a shard holds in Bm25Index (excludes JS object/string overhead). */
function shardBytes(cc: ChunkedCorpus): number {
  let n = 0;
  for (const s of cc.shards) {
    let T = 0;
    for (const [, rows] of s.postings) T += rows.length;
    n += 12 * s.chunkIds.length + 8 * s.postings.length + 4 + 6 * T;
  }
  return n;
}

let variantMod: Promise<{ Bm25Index: typeof Bm25Index }> | null = null;
/** lib/kb/index/bm25.ts with only its tokenizer import swapped for the ablation tokenizer. */
function bm25Variant(): Promise<{ Bm25Index: typeof Bm25Index }> {
  if (!variantMod) {
    const src = readFileSync(path.join(ROOT, 'lib/kb/index/bm25.ts'), 'utf8');
    const a = "import { tokenize } from './tokenize';";
    const b = "import type { DocId, Hit } from '../types';";
    if (!src.includes(a) || !src.includes(b)) throw new Error('bm25.ts imports changed; update bm25Variant()');
    const out = src.replace(a, `import { tokenize } from '${path.join(ROOT, 'scripts/kb-bench/beir/tokenize-variant')}';`).replace(b, "import type { DocId, Hit } from '@/lib/kb/types';");
    const dir = path.join(CACHE, 'gen');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'bm25-variant.ts');
    if (!existsSync(file) || readFileSync(file, 'utf8') !== out) writeFileSync(file, out);
    variantMod = import(/* @vite-ignore */ file) as Promise<{ Bm25Index: typeof Bm25Index }>;
  }
  return variantMod;
}

async function lexical(set: BeirSet, c: Config): Promise<LexIndex> {
  const key = JSON.stringify([c.chunk, c.k1, c.b, c.tok]);
  let li = lexMemo.get(key);
  if (li) return li;
  const { cc, chunkMs } = chunked(set, c.chunk);
  const h0 = gcHeap();
  const t = performance.now();
  let index: Bm25Index;
  if (c.tok === 'kb') {
    // Service path: shards built by buildBm25Shard (chunkCorpus), merged with addShard.
    index = new Bm25Index({ k1: c.k1, b: c.b });
    for (const s of cc.shards) index.addShard(s);
  } else {
    const { Bm25Index: V } = await bm25Variant();
    setTokenizerMode(c.tok === 'kbv' ? 'kb' : c.tok);
    index = new V({ k1: c.k1, b: c.b });
    const byDoc = new Map<string, ChunkedCorpus['rows']>();
    for (const r of cc.rows) (byDoc.get(r.docId) ?? byDoc.set(r.docId, []).get(r.docId)!).push(r);
    for (const canon of cc.canons) {
      index.add(
        canon.docId,
        (byDoc.get(canon.docId) ?? []).map((r) => ({ id: r.id, start: r.start, end: r.end, text: canon.text.slice(r.start, r.end) })),
      );
    }
  }
  const buildMs = performance.now() - t + (c.tok === 'kb' ? chunkMs : 0);
  const h1 = gcHeap();
  const tok = c.tok;
  li = {
    search: (q, o) => {
      if (tok !== 'kb') setTokenizerMode(tok === 'kbv' ? 'kb' : tok);
      return index.search(q, o);
    },
    buildMs,
    bytes: shardBytes(cc),
    heapDelta: h0 != null && h1 != null ? h1 - h0 : undefined,
  };
  lexMemo.set(key, li);
  return li;
}

interface DenseIndex {
  emb: EmbeddingCache;
  index: VectorIndex;
  exact: (q: Float32Array, k: number) => Hit[];
  buildMs: number;
  bytes: number;
  heapDelta?: number;
}
const denseMemo = new Map<string, DenseIndex>();

async function dense(set: BeirSet, c: Config): Promise<DenseIndex> {
  const key = JSON.stringify([c.chunk, c.model]);
  let di = denseMemo.get(key);
  if (di) return di;
  const { cc } = chunked(set, c.chunk);
  const emb = await embedAll(set, c.model, c.chunk, cc);
  const spec = MODELS[c.model];
  const h0 = gcHeap();
  const t = performance.now();
  const index = new VectorIndex({ modelId: spec.id, dim: spec.dim, dtype: spec.dtype });
  // One shard per document, as the service adds them (descending docId keeps the sorted insert O(1) per doc).
  const groups = new Map<string, number[]>();
  cc.rows.forEach((r, i) => (groups.get(r.docId) ?? groups.set(r.docId, []).get(r.docId)!).push(i));
  const docIds = [...groups.keys()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  for (const d of docIds) {
    const idx = groups.get(d)!;
    index.add(
      d,
      idx.map((i) => cc.rows[i]),
      idx.map((i) => emb.docVecs[i]),
    );
  }
  const buildMs = performance.now() - t;
  const h1 = gcHeap();
  const n = cc.rows.length;
  const dim = spec.dim;
  const flat = new Float32Array(n * dim);
  emb.docVecs.forEach((v, i) => flat.set(v, i * dim));
  const exact = (q: Float32Array, k: number): Hit[] => {
    const scores = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      const o = i * dim;
      for (let j = 0; j < dim; j++) s += q[j] * flat[o + j];
      scores[i] = s; // vectors are L2-normalised by the embedder: dot = cosine
    }
    const idx = [...scores.keys()].sort((a, b) => scores[b] - scores[a]).slice(0, k * 2);
    return idx
      .map((i) => ({ docId: cc.rows[i].docId, start: cc.rows[i].start, end: cc.rows[i].end, score: scores[i], chunkId: cc.rows[i].id }))
      .sort(compareHits)
      .slice(0, k);
  };
  di = { emb, index, exact, buildMs, bytes: n * (Math.ceil(dim / 32) * 4 + dim + 4), heapDelta: h0 != null && h1 != null ? h1 - h0 : undefined };
  denseMemo.set(key, di);
  return di;
}

// ---------------- fusion ----------------

function weightedRrf(lists: Hit[][], weights: number[], k: number, limit: number): Hit[] {
  if (weights.every((w) => w === 1)) return reciprocalRankFusion(lists, { k, limit });
  const key = (h: Hit) => `${h.docId}\u0000${h.start}\u0000${h.end}`;
  const fused = new Map<string, Hit>();
  lists.forEach((list, li) =>
    list.forEach((h, i) => {
      const add = weights[li] / (k + i + 1);
      const prev = fused.get(key(h));
      fused.set(key(h), prev ? { ...prev, score: prev.score + add } : { ...h, score: add });
    }),
  );
  return [...fused.values()].sort(compareHits).slice(0, limit);
}

function normalise(list: Hit[], how: Config['norm']): Map<string, number> {
  const out = new Map<string, number>();
  if (!list.length) return out;
  const s = list.map((h) => h.score);
  if (how === 'minmax') {
    const lo = Math.min(...s);
    const hi = Math.max(...s);
    list.forEach((h) => out.set(`${h.docId}\u0000${h.start}\u0000${h.end}`, hi > lo ? (h.score - lo) / (hi - lo) : 1));
  } else {
    const m = mean(s);
    const sd = Math.sqrt(mean(s.map((x) => (x - m) ** 2))) || 1;
    list.forEach((h) => out.set(`${h.docId}\u0000${h.start}\u0000${h.end}`, (h.score - m) / sd));
  }
  return out;
}

/** Score-normalised convex combination: alpha·dense + (1−alpha)·bm25; a hit missing from a list gets that list's minimum. */
function convex(lex: Hit[], vec: Hit[], alpha: number, how: Config['norm'], limit: number): Hit[] {
  const nl = normalise(lex, how);
  const nv = normalise(vec, how);
  const minL = nl.size ? Math.min(...nl.values()) : 0;
  const minV = nv.size ? Math.min(...nv.values()) : 0;
  const all = new Map<string, Hit>();
  for (const h of [...lex, ...vec]) all.set(`${h.docId}\u0000${h.start}\u0000${h.end}`, h);
  const out: Hit[] = [];
  for (const [key, h] of all) out.push({ ...h, score: alpha * (nv.get(key) ?? minV) + (1 - alpha) * (nl.get(key) ?? minL) });
  return out.sort(compareHits).slice(0, limit);
}

/** MaxP: a document's score is its best chunk's; documents in order of first appearance in the score-sorted chunk list. */
export function maxP(hits: Hit[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of hits) {
    if (seen.has(h.docId)) continue;
    seen.add(h.docId);
    out.push(h.docId);
  }
  return out;
}

// ---------------- run ----------------

export interface RunResult {
  set: string;
  config: Config;
  queries: number;
  ndcg10: number;
  recall100: number;
  mrr10: number;
  /** Mean number of distinct documents returned (MaxP over k chunks). */
  docsReturned: number;
  latencyMs: { p50: number; p95: number; mean: number };
  queryEmbedMs?: { p50: number; p95: number };
  build: { bm25Ms?: number; vectorMs?: number; bm25Bytes?: number; vectorBytes?: number; bm25HeapDelta?: number; vectorHeapDelta?: number; chunks: number; docs: number; embed?: Record<string, unknown> };
  perQuery: { id: string; ndcg10: number; recall100: number; mrr10: number }[];
  date: string;
}

export async function runConfig(set: BeirSet, c: Config, trec = false): Promise<RunResult> {
  const { cc, ids } = chunked(set, c.chunk);
  const needLex = c.retriever === 'bm25' || c.retriever.startsWith('hybrid') || c.retriever.startsWith('convex');
  const needVec = c.retriever !== 'bm25';
  const lex = needLex ? await lexical(set, c) : undefined;
  const den = needVec ? await dense(set, c) : undefined;
  const exactDense = c.retriever.endsWith('-exact');
  const depth = c.depth ?? Math.max(c.k, SERVICE.FUSION_DEPTH);
  const vsearch = (v: Float32Array, k: number): Hit[] =>
    exactDense
      ? den!.exact(v, k)
      : den!.index.search(v, { k, docIds: ids, rescoreFraction: c.rescore, ...(c.minRescore != null ? { minRescore: c.minRescore } : {}) });

  const lat: number[] = [];
  const perQuery: RunResult['perQuery'] = [];
  const trecLines: string[] = [];
  let docsReturned = 0;
  for (const q of set.queries) {
    const v = den?.emb.queryVecs.get(q._id);
    if (needVec && !v) throw new Error(`no query vector for ${q._id}`);
    const t = performance.now();
    let hits: Hit[];
    switch (c.retriever) {
      case 'bm25':
        hits = lex!.search(q.text, { k: c.k, docIds: ids });
        break;
      case 'dense':
      case 'dense-exact':
        hits = vsearch(v!, c.k);
        break;
      case 'hybrid':
      case 'hybrid-exact':
        hits = weightedRrf([lex!.search(q.text, { k: depth, docIds: ids }), vsearch(v!, depth)], [c.wBm25, c.wDense], c.rrfK, c.k);
        break;
      default:
        hits = convex(lex!.search(q.text, { k: depth, docIds: ids }), vsearch(v!, depth), c.alpha, c.norm, c.k);
    }
    lat.push(performance.now() - t);
    const ranked = maxP(hits);
    docsReturned += ranked.length;
    const rels = set.qrels.get(q._id)!;
    perQuery.push({ id: q._id, ndcg10: ndcgAt(ranked, rels, 10), recall100: recallAt(ranked, rels, 100), mrr10: mrrAt(ranked, rels, 10) });
    if (trec) ranked.forEach((d, i) => trecLines.push(`${q._id} Q0 ${d} ${i + 1} ${(1000 - i).toFixed(0)} kb`));
  }
  const emsAll = den ? [...den.emb.queryEmbedMs.values()] : [];
  const res: RunResult = {
    set: set.name,
    config: c,
    queries: perQuery.length,
    ndcg10: mean(perQuery.map((p) => p.ndcg10)),
    recall100: mean(perQuery.map((p) => p.recall100)),
    mrr10: mean(perQuery.map((p) => p.mrr10)),
    docsReturned: docsReturned / perQuery.length,
    latencyMs: { p50: quantile(lat, 0.5), p95: quantile(lat, 0.95), mean: mean(lat) },
    ...(den ? { queryEmbedMs: { p50: quantile(emsAll, 0.5), p95: quantile(emsAll, 0.95) } } : {}),
    build: {
      chunks: cc.rows.length,
      docs: cc.canons.length,
      ...(lex ? { bm25Ms: lex.buildMs, bm25Bytes: lex.bytes, bm25HeapDelta: lex.heapDelta } : {}),
      ...(den ? { vectorMs: den.buildMs, vectorBytes: den.bytes, vectorHeapDelta: den.heapDelta, embed: den.emb.meta } : {}),
    },
    perQuery,
    date: new Date().toISOString(),
  };
  const dir = path.join(RUNS, set.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${c.name}.json`), JSON.stringify(res));
  if (trec) writeFileSync(path.join(dir, `${c.name}.trec`), trecLines.join('\n') + '\n');
  return res;
}

export function summaryLine(r: RunResult): string {
  return JSON.stringify({
    set: r.set,
    config: r.config.name,
    ndcg10: +r.ndcg10.toFixed(4),
    recall100: +r.recall100.toFixed(4),
    mrr10: +r.mrr10.toFixed(4),
    docs: +r.docsReturned.toFixed(1),
    p50: +r.latencyMs.p50.toFixed(2),
    p95: +r.latencyMs.p95.toFixed(2),
  });
}

export function resetMemo() {
  chunkMemo.clear();
  lexMemo.clear();
  denseMemo.clear();
}
