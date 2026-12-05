import { describe, expect, it } from 'vitest';
import {
  VectorIndex,
  VectorModelMismatchError,
  binaryCode,
  cosine,
  popcount32,
  quantizeInt8,
  readVectorShardHeader,
  type VectorRow,
} from '@/lib/kb/index/vectors';

/** Deterministic PRNG (mulberry32) + Box–Muller normals. */
function rng(seed: number) {
  let a = seed >>> 0;
  const uni = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => Math.sqrt(-2 * Math.log(uni() + 1e-12)) * Math.cos(2 * Math.PI * uni());
  return { uni, normal };
}

const MODEL = { modelId: 'test-model', dim: 384, dtype: 'q8' };

function randomVectors(n: number, dim: number, seed: number): Float32Array[] {
  const r = rng(seed);
  return Array.from({ length: n }, () => Float32Array.from({ length: dim }, r.normal));
}

/** Points around `clusters` random centres, with spread `noise` relative to the centre norm. */
function clusteredVectors(n: number, dim: number, clusters: number, noise: number, seed: number): Float32Array[] {
  const r = rng(seed);
  const centres = randomVectors(clusters, dim, seed + 1);
  return Array.from({ length: n }, (_, i) => {
    const c = centres[i % clusters];
    return Float32Array.from({ length: dim }, (_, j) => c[j] + noise * r.normal());
  });
}

function rowsFor(docId: string, n: number, offset = 0): VectorRow[] {
  return Array.from({ length: n }, (_, i) => ({ id: `${docId}:c${i}`, start: (offset + i) * 10, end: (offset + i) * 10 + 9 }));
}

function buildIndex(vecs: Float32Array[], docs = 10) {
  const index = new VectorIndex(MODEL);
  const per = Math.ceil(vecs.length / docs);
  const ids: string[] = [];
  for (let d = 0; d < docs; d++) {
    const slice = vecs.slice(d * per, (d + 1) * per);
    const docId = `doc${String(d).padStart(2, '0')}`;
    index.add(docId, rowsFor(docId, slice.length), slice);
    slice.forEach((_, i) => ids.push(`${docId}:c${i}`));
  }
  return { index, ids };
}

function recallAt10(vecs: Float32Array[], queries: Float32Array[], opts: { rescoreFraction?: number } = {}) {
  const { index, ids } = buildIndex(vecs);
  let found = 0;
  for (const q of queries) {
    const exact = vecs
      .map((v, i) => ({ id: ids[i], s: cosine(q, v) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, 10)
      .map((x) => x.id);
    const got = new Set(index.search(q, { k: 10, ...opts }).map((h) => h.chunkId));
    found += exact.filter((id) => got.has(id)).length;
  }
  return found / (queries.length * 10);
}

describe('vector primitives', () => {
  it('popcount, sign codes and int8 quantisation', () => {
    expect(popcount32(0)).toBe(0);
    expect(popcount32(0xffffffff | 0)).toBe(32);
    expect(popcount32(0b1011)).toBe(3);
    const v = Float32Array.from({ length: 40 }, (_, i) => (i % 3 === 0 ? 1 : -1));
    const code = binaryCode(v, 40);
    expect(code).toHaveLength(2);
    expect(popcount32(code[0]) + popcount32(code[1])).toBe(14);
    const q = new Int8Array(4);
    const inv = quantizeInt8([0.5, -1, 0.25, 0], 4, q);
    expect(Array.from(q)).toEqual([64, -127, 32, 0]);
    expect(inv).toBeCloseTo(1 / Math.hypot(64, 127, 32));
    expect(quantizeInt8([0, 0, 0, 0], 4, q)).toBe(0);
  });
});

describe('VectorIndex', () => {
  it('finds exact neighbours and ranks deterministically', () => {
    const vecs = randomVectors(500, 384, 1);
    const { index } = buildIndex(vecs, 5);
    const hits = index.search(vecs[123], { k: 5 });
    expect(hits[0]).toMatchObject({ docId: 'doc01', chunkId: 'doc01:c23', start: 230, end: 239 });
    expect(hits[0].score).toBeGreaterThan(0.99);
    expect(index.search(vecs[123], { k: 5 })).toEqual(hits);
    for (let i = 1; i < hits.length; i++) expect(hits[i - 1].score).toBeGreaterThanOrEqual(hits[i].score);
    expect(index.size).toEqual({ docs: 5, vectors: 500 });
  });

  it('filters by document and supports remove / replace', () => {
    const vecs = randomVectors(200, 384, 2);
    const { index } = buildIndex(vecs, 4);
    expect(index.search(vecs[0], { k: 10, docIds: ['doc02'] }).every((h) => h.docId === 'doc02')).toBe(true);
    expect(index.remove('doc00')).toBe(true);
    expect(index.remove('doc00')).toBe(false);
    expect(index.search(vecs[0], { k: 10 }).some((h) => h.docId === 'doc00')).toBe(false);
    expect(index.size.vectors).toBe(150);
    index.add('doc01', rowsFor('doc01', 2), vecs.slice(0, 2));
    expect(index.size).toEqual({ docs: 3, vectors: 102 });
    expect(() => index.search(new Float32Array(10))).toThrow(/dimensions/);
    expect(() => index.add('x', rowsFor('x', 1), [new Float32Array(3)])).toThrow(/dimensions/);
  });

  it('recall@10 ≥ 0.9 against exact cosine on random data with rescoring', () => {
    // Isotropic Gaussian data is the worst case for sign bits (no structure:
    // the true top-10 barely separates from the bulk), so it needs a wider
    // rescore than the default; real and clustered data do not.
    const vecs = randomVectors(10_000, 384, 3);
    const queries = randomVectors(30, 384, 5);
    expect(recallAt10(vecs, queries, { rescoreFraction: 0.25 })).toBeGreaterThanOrEqual(0.9);
    // Exact duplicates are always found at the default setting.
    const { index } = buildIndex(vecs);
    for (const i of [0, 4321, 9999]) expect(index.search(vecs[i], { k: 1 })[0].score).toBeGreaterThan(0.99);
  });

  it('recall@10 ≥ 0.9 against exact cosine on clustered data', () => {
    const vecs = clusteredVectors(10_000, 384, 50, 0.6, 6);
    const queries = clusteredVectors(40, 384, 50, 0.6, 7).map((v, i) => (i % 2 ? v : vecs[i * 211]));
    expect(recallAt10(vecs, queries)).toBeGreaterThanOrEqual(0.9);
  });

  it('round-trips a shard through ArrayBuffer and refuses other models', () => {
    const vecs = randomVectors(64, 384, 8);
    const index = new VectorIndex(MODEL);
    index.add('a', rowsFor('a', 64), vecs);
    const buf = index.exportShard('a')!;
    expect(buf).toBeInstanceOf(ArrayBuffer);
    // ~1 bit + 1 byte + 4 bytes per dimension-ish: binary 48 B, int8 384 B, norm 4 B per vector, plus header.
    expect(buf.byteLength).toBeLessThan(64 * (48 + 384 + 4) + 4096);
    expect(readVectorShardHeader(buf)).toMatchObject({ v: 1, modelId: 'test-model', dim: 384, dtype: 'q8', docId: 'a', n: 64 });

    const copy = new VectorIndex(MODEL);
    copy.addShard(buf);
    expect(copy.search(vecs[5], { k: 5 })).toEqual(index.search(vecs[5], { k: 5 }));
    expect(copy.rowsOf('a')).toEqual(index.rowsOf('a'));

    expect(() => new VectorIndex({ ...MODEL, modelId: 'other' }).addShard(buf)).toThrow(VectorModelMismatchError);
    expect(() => new VectorIndex({ ...MODEL, dtype: 'q4' }).addShard(buf)).toThrow(/re-embed/);
    expect(() => new VectorIndex({ ...MODEL, dim: 256 }).addShard(buf)).toThrow(VectorModelMismatchError);
    expect(() => copy.addShard(new ArrayBuffer(16))).toThrow(/Not a vector shard/);
    expect(() => copy.addShard(buf.slice(0, buf.byteLength - 8))).toThrow(/Truncated/);
  });

  it('handles empty indexes and zero vectors', () => {
    const index = new VectorIndex({ modelId: 'm', dim: 8, dtype: 'fp32' });
    expect(index.search(new Float32Array(8))).toEqual([]);
    index.add('z', rowsFor('z', 2), [new Float32Array(8), Float32Array.from({ length: 8 }, () => 1)]);
    const hits = index.search(Float32Array.from({ length: 8 }, () => 1), { k: 2 });
    expect(hits.map((h) => h.chunkId)).toEqual(['z:c1', 'z:c0']);
    expect(hits[1].score).toBe(0);
  });
});
