// Shared pieces of the BEIR evaluator: data loading, canonicalisation and
// chunking through the KB's own code (buildCanon + textToBlocks, the .txt
// ingestion path; buildBm25Shard = the service's shard builder), the
// embedding cache, and metrics.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { blockIndexAt, buildCanon } from '@/lib/kb/canon';
import { CHUNKER_VERSION, type ChunkOptions } from '@/lib/kb/chunk';
import { ARCTIC_EMBED_XS, EMBEDDING_GEMMA, type EmbedModelSpec } from '@/lib/kb/embed/models';
import { createTransformersEmbedder } from '@/lib/kb/embed/transformers-embedder';
import { textToBlocks } from '@/lib/kb/ingest/markdown';
import { buildBm25Shard } from '@/lib/kb/index/shard';
import type { Bm25ShardSnapshot } from '@/lib/kb/index/bm25';
import type { CanonDoc } from '@/lib/kb/types';

export const ROOT = path.resolve(__dirname, '../../..');
export const RAW = path.join(ROOT, 'bench/raw/beir');
export const CACHE = path.join(ROOT, 'bench/cache/beir');
export const RUNS = path.join(ROOT, 'bench/runs/beir');

/** Must match lib/kb/service/kb-service.ts (not exported there). */
export const SERVICE = { MAX_K: 100, FUSION_DEPTH: 50, EMBED_TEXT_CHARS: 4_000, RRF_K: 60, RESCORE_FRACTION: 0.05 } as const;

export interface BeirDoc {
  _id: string;
  title: string;
  text: string;
}
export interface BeirSet {
  name: string;
  corpus: BeirDoc[];
  queries: { _id: string; text: string }[];
  qrels: Map<string, Map<string, number>>;
  corpusSha: string;
}

export function readJsonl<T>(file: string): T[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);
}

export function loadSet(name: string): BeirSet {
  const dir = path.join(RAW, name);
  const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const corpus = readJsonl<BeirDoc>(path.join(dir, 'corpus.jsonl'));
  const qrels = new Map<string, Map<string, number>>();
  const lines = readFileSync(path.join(dir, 'qrels/test.tsv'), 'utf8').split('\n').slice(1).filter(Boolean);
  for (const l of lines) {
    const [q, d, s] = l.split('\t');
    const rel = Number(s);
    if (!qrels.has(q)) qrels.set(q, new Map());
    qrels.get(q)!.set(d, rel);
  }
  const queries = readJsonl<{ _id: string; text: string }>(path.join(dir, 'queries.jsonl')).filter((q) => qrels.has(q._id));
  return { name, corpus, queries, qrels, corpusSha: meta.corpus_sha256 };
}

/** Canonical document exactly as the .txt ingestion path would build it from title + "\n\n" + text. */
export function canonOf(d: BeirDoc): CanonDoc {
  const body = d.title ? `${d.title}\n\n${d.text}` : d.text;
  return buildCanon(d._id, textToBlocks(body));
}

export interface ChunkedCorpus {
  canons: CanonDoc[];
  shards: Bm25ShardSnapshot[];
  /** Flat chunk table, in corpus order. */
  rows: { docId: string; id: string; start: number; end: number }[];
  /** Text handed to the embedder for each row (heading trail + chunk text, capped as in the service). */
  embedTexts: string[];
}

export function chunkCorpus(set: BeirSet, chunk: ChunkOptions = {}): ChunkedCorpus {
  const canons: CanonDoc[] = [];
  const shards: Bm25ShardSnapshot[] = [];
  const rows: ChunkedCorpus['rows'] = [];
  const embedTexts: string[] = [];
  for (const d of set.corpus) {
    const canon = canonOf(d);
    if (!canon.text) continue;
    const shard = buildBm25Shard(canon, chunk);
    canons.push(canon);
    shards.push(shard);
    for (let i = 0; i < shard.chunkIds.length; i++) {
      const start = shard.starts[i];
      const end = shard.ends[i];
      rows.push({ docId: canon.docId, id: shard.chunkIds[i], start, end });
      // Same as kb-service.ts enqueueEmbed().
      const b = canon.blocks[Math.max(0, blockIndexAt(canon, start))];
      const trail = b?.headingPath.length ? `${b.headingPath.join(' › ')}\n` : '';
      embedTexts.push((trail + canon.text.slice(start, end)).slice(0, SERVICE.EMBED_TEXT_CHARS));
    }
  }
  return { canons, shards, rows, embedTexts };
}

export const MODELS: Record<string, EmbedModelSpec> = {
  arctic: { ...ARCTIC_EMBED_XS, device: 'cpu' },
  gemma: { ...EMBEDDING_GEMMA, device: 'cpu' },
};

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export function cacheKey(spec: EmbedModelSpec, chunk: ChunkOptions, corpusSha: string): string {
  const k = JSON.stringify({ id: spec.id, dtype: spec.dtype, dim: spec.dim, pooling: spec.pooling, prefixes: spec.prefixes, maxTokens: spec.maxTokens, chunk, chunker: CHUNKER_VERSION, corpusSha });
  return sha(k).slice(0, 16);
}

export function chunkTag(chunk: ChunkOptions): string {
  return `t${chunk.targetWords ?? 200}m${chunk.maxWords ?? Math.round((chunk.targetWords ?? 200) * 1.6)}`;
}

export interface EmbeddingCache {
  dir: string;
  dim: number;
  docVecs: Float32Array[];
  queryVecs: Map<string, Float32Array>;
  queryEmbedMs: Map<string, number>;
  meta: Record<string, unknown>;
}

function writeF32(file: string, vecs: Float32Array[], dim: number) {
  const buf = new Float32Array(vecs.length * dim);
  vecs.forEach((v, i) => buf.set(v, i * dim));
  writeFileSync(file, Buffer.from(buf.buffer));
}
function readF32(file: string, dim: number): Float32Array[] {
  const b = readFileSync(file);
  const all = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const out: Float32Array[] = [];
  for (let i = 0; i < all.length / dim; i++) out.push(all.subarray(i * dim, (i + 1) * dim));
  return out;
}

/**
 * Embed every chunk (document side) and every query (query side, one at a
 * time like kb.semantic, timing each call), caching to bench/cache/beir.
 * Documents are embedded in length-sorted batches of the model's batch size
 * (padding cost only; the attention mask makes the output independent of the
 * batch up to float rounding), checkpointed every few thousand chunks.
 */
export async function embedAll(set: BeirSet, modelName: string, chunk: ChunkOptions, cc: ChunkedCorpus, log = console.error): Promise<EmbeddingCache> {
  const spec = MODELS[modelName];
  if (!spec) throw new Error(`unknown model ${modelName}`);
  const key = cacheKey(spec, chunk, set.corpusSha);
  const dir = path.join(CACHE, set.name, `${modelName}-${spec.dtype}-${chunkTag(chunk)}-${key}`);
  mkdirSync(dir, { recursive: true });
  const textsSha = sha(cc.embedTexts.join('\u0001'));
  const docFile = path.join(dir, 'docs.f32');
  const qFile = path.join(dir, 'queries.json');
  const metaFile = path.join(dir, 'meta.json');
  if (existsSync(docFile) && existsSync(qFile) && existsSync(metaFile)) {
    const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
    if (meta.textsSha === textsSha && meta.n === cc.embedTexts.length) {
      if (!existsSync(path.join(dir, 'textshas.json'))) writeFileSync(path.join(dir, 'textshas.json'), JSON.stringify(cc.embedTexts.map((t) => sha(t).slice(0, 24))));
      const q = JSON.parse(readFileSync(qFile, 'utf8')) as { id: string; v: number[]; ms: number }[];
      return {
        dir,
        dim: spec.dim,
        docVecs: readF32(docFile, spec.dim),
        queryVecs: new Map(q.map((x) => [x.id, Float32Array.from(x.v)])),
        queryEmbedMs: new Map(q.map((x) => [x.id, x.ms])),
        meta,
      };
    }
    log(`cache ${dir} is stale; re-embedding`);
  }

  const embedder = createTransformersEmbedder(spec, {});
  const t0 = performance.now();
  await embedder.load();
  const loadMs = performance.now() - t0;
  const n = cc.embedTexts.length;
  const out: Float32Array[] = new Array(n);
  const textShas = cc.embedTexts.map((t) => sha(t).slice(0, 24));
  // Reuse vectors of identical texts from other chunk configurations of the same model and corpus.
  const known = new Map<string, Float32Array>();
  const prefix = `${modelName}-${spec.dtype}-`;
  for (const other of existsSync(path.join(CACHE, set.name)) ? readdirSync(path.join(CACHE, set.name)) : []) {
    const od = path.join(CACHE, set.name, other);
    if (od === dir || !other.startsWith(prefix) || !existsSync(path.join(od, 'textshas.json')) || !existsSync(path.join(od, 'docs.f32'))) continue;
    const shas = JSON.parse(readFileSync(path.join(od, 'textshas.json'), 'utf8')) as string[];
    const vecs = readF32(path.join(od, 'docs.f32'), spec.dim);
    shas.forEach((h, i) => known.set(h, vecs[i]));
  }
  let reused = 0;
  textShas.forEach((h, i) => {
    const v = known.get(h);
    if (v) {
      out[i] = v;
      reused++;
    }
  });
  known.clear();
  if (reused) log(`reusing ${reused}/${n} vectors of identical texts from other chunk configurations`);
  const order = [...cc.embedTexts.keys()].filter((i) => !out[i]).sort((a, b) => cc.embedTexts[a].length - cc.embedTexts[b].length);
  const CK = 2048;
  let done = 0;
  let embedMs = 0;
  for (let p = 0; p * CK < order.length; p++) {
    const ids = order.slice(p * CK, (p + 1) * CK);
    const partFile = path.join(dir, `part-${textsSha.slice(0, 8)}-${p}.f32`);
    let vecs: Float32Array[];
    if (existsSync(partFile)) vecs = readF32(partFile, spec.dim);
    else {
      const t = performance.now();
      vecs = await embedder.embed(ids.map((i) => cc.embedTexts[i]), 'document');
      embedMs += performance.now() - t;
      writeF32(partFile, vecs, spec.dim);
    }
    ids.forEach((i, j) => (out[i] = vecs[j]));
    done += ids.length;
    log(`${set.name}/${modelName}: ${done + reused}/${n} chunks (${embedMs ? ((done / embedMs) * 1000).toFixed(1) : '?'} chunks/s this run)`);
  }
  // Queries: one call each, as kb.semantic / kb.hybrid do. Warm up first.
  await embedder.embed(['warm up'], 'query');
  const qs: { id: string; v: number[]; ms: number }[] = [];
  for (const q of set.queries) {
    const t = performance.now();
    const [v] = await embedder.embed([q.text], 'query');
    qs.push({ id: q._id, v: Array.from(v), ms: performance.now() - t });
  }
  writeF32(docFile, out, spec.dim);
  writeFileSync(qFile, JSON.stringify(qs));
  writeFileSync(path.join(dir, 'textshas.json'), JSON.stringify(textShas));
  const meta = { model: spec.id, dtype: spec.dtype, dim: spec.dim, chunk, n, reused, textsSha, loadMs, docEmbedMs: embedMs, chunksPerSec: embedMs ? ((n - reused) / embedMs) * 1000 : null, avgChars: cc.embedTexts.reduce((a, t) => a + t.length, 0) / n };
  writeFileSync(metaFile, JSON.stringify(meta, null, 1));
  for (const f of readdirSync(dir)) if (f.startsWith('part-')) {
    // keep parts small on disk: they are redundant once docs.f32 exists
    try {
      (await import('node:fs')).unlinkSync(path.join(dir, f));
    } catch {}
  }
  await embedder.dispose();
  return { dir, dim: spec.dim, docVecs: out, queryVecs: new Map(qs.map((x) => [x.id, Float32Array.from(x.v)])), queryEmbedMs: new Map(qs.map((x) => [x.id, x.ms])), meta };
}

// ---------------- metrics (trec_eval / pytrec_eval definitions) ----------------

/**
 * nDCG@k as trec_eval's ndcg_cut (what BEIR reports via pytrec_eval):
 * linear gain = graded relevance, discount 1/log2(rank+1), ideal DCG from all
 * judged relevant documents of the query sorted by grade.
 */
export function ndcgAt(ranked: string[], rels: Map<string, number>, k: number): number {
  let dcg = 0;
  for (let i = 0; i < Math.min(k, ranked.length); i++) {
    const g = rels.get(ranked[i]) ?? 0;
    if (g > 0) dcg += g / Math.log2(i + 2);
  }
  const ideal = [...rels.values()].filter((g) => g > 0).sort((a, b) => b - a);
  let idcg = 0;
  for (let i = 0; i < Math.min(k, ideal.length); i++) idcg += ideal[i] / Math.log2(i + 2);
  return idcg > 0 ? dcg / idcg : 0;
}
export function recallAt(ranked: string[], rels: Map<string, number>, k: number): number {
  const relevant = [...rels].filter(([, g]) => g > 0).map(([d]) => d);
  if (!relevant.length) return 0;
  const top = new Set(ranked.slice(0, k));
  return relevant.filter((d) => top.has(d)).length / relevant.length;
}
export function mrrAt(ranked: string[], rels: Map<string, number>, k: number): number {
  for (let i = 0; i < Math.min(k, ranked.length); i++) if ((rels.get(ranked[i]) ?? 0) > 0) return 1 / (i + 1);
  return 0;
}

export function quantile(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
export const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);

/** Paired two-sided sign-flip randomization test on per-query differences. */
export function randomizationTest(a: number[], b: number[], iters = 10_000, seed = 2026): { diff: number; p: number } {
  const d = a.map((x, i) => x - b[i]);
  const obs = Math.abs(mean(d));
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let hits = 0;
  for (let it = 0; it < iters; it++) {
    let sum = 0;
    for (const x of d) sum += rnd() < 0.5 ? -x : x;
    if (Math.abs(sum / d.length) >= obs - 1e-12) hits++;
  }
  return { diff: mean(d), p: (hits + 1) / (iters + 1) };
}

export function holm(ps: number[]): number[] {
  const idx = ps.map((p, i) => [p, i] as const).sort((x, y) => x[0] - y[0]);
  const out = new Array<number>(ps.length);
  let run = 0;
  idx.forEach(([p, i], r) => {
    run = Math.max(run, Math.min(1, (ps.length - r) * p));
    out[i] = run;
  });
  return out;
}
