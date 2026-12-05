// Brute-force vector index for the KB worker. Each vector is kept twice:
// sign bits (1 bit per dimension) for an asymmetric pre-scan (q · sign(v)
// through byte lookup tables), and
// int8 (symmetric, per-vector scale) for cosine rescoring of the best few
// percent. No ANN graph to build or persist; documents are added and removed
// as shards, and a shard serialises to one ArrayBuffer (store segment
// `vec:<docId>`) whose header records model id, dimension and dtype, so
// vectors from different models are never mixed.
import type { DocId, Hit } from '../types';
import { compareHits } from './bm25';

export interface VectorModelInfo {
  modelId: string;
  dim: number;
  /** Embedding model dtype (e.g. 'q8', 'q4'); informational, but must match too. */
  dtype: string;
}

export interface VectorRow {
  /** Chunk id. */
  id: string;
  start: number;
  end: number;
}

export interface VectorHit extends Hit {
  chunkId: string;
}

export interface VectorSearchOptions {
  k?: number;
  docIds?: ReadonlySet<DocId> | readonly DocId[];
  /** Fraction of candidate vectors rescored with int8 cosine after the binary scan. Default 0.05 (recall@10 0.90 on real arctic-xs vectors; 0.85 at 0.03). */
  rescoreFraction?: number;
  /** Lower bound on the number rescored. Default max(20·k, 256). */
  minRescore?: number;
}

interface VecShard {
  docId: DocId;
  rows: VectorRow[];
  /** n × words sign bits. */
  codes: Uint32Array;
  /** n × dim int8 components. */
  q: Int8Array;
  /** 1 / ‖q_i‖ (0 for zero vectors). */
  invNorms: Float32Array;
}

export const vectorSegmentName = (docId: DocId) => `vec:${docId}`;

const MAGIC = 0x3156424b; // 'KBV1' little-endian

export interface VectorShardHeader extends VectorModelInfo {
  v: 1;
  docId: DocId;
  n: number;
  ids: string[];
  starts: number[];
  ends: number[];
}

export function popcount32(x: number): number {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
}

/** Sign bits of a vector, packed little-endian into 32-bit words. */
export function binaryCode(v: ArrayLike<number>, dim: number, out = new Uint32Array(Math.ceil(dim / 32)), offset = 0): Uint32Array {
  for (let w = 0; w < Math.ceil(dim / 32); w++) {
    let word = 0;
    const base = w * 32;
    const lim = Math.min(32, dim - base);
    for (let b = 0; b < lim; b++) if (v[base + b] > 0) word |= 1 << b;
    out[offset + w] = word >>> 0;
  }
  return out;
}

/** Symmetric int8 quantisation with a per-vector scale (max |x| → 127). Returns 1/‖q‖. */
export function quantizeInt8(v: ArrayLike<number>, dim: number, out: Int8Array, offset = 0): number {
  let max = 0;
  for (let i = 0; i < dim; i++) max = Math.max(max, Math.abs(v[i]));
  if (!(max > 0)) {
    out.fill(0, offset, offset + dim);
    return 0;
  }
  const s = 127 / max;
  let sq = 0;
  for (let i = 0; i < dim; i++) {
    const x = Math.max(-127, Math.min(127, Math.round(v[i] * s)));
    out[offset + i] = x;
    sq += x * x;
  }
  return sq > 0 ? 1 / Math.sqrt(sq) : 0;
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

export class VectorModelMismatchError extends Error {
  constructor(expected: VectorModelInfo, got: VectorModelInfo) {
    super(
      `Vector shard was built with ${got.modelId} (${got.dim}d ${got.dtype}) but this index uses ${expected.modelId} (${expected.dim}d ${expected.dtype}); re-embed the document.`,
    );
    this.name = 'VectorModelMismatchError';
  }
}

export class VectorIndex {
  readonly model: VectorModelInfo;
  readonly words: number;
  private shards = new Map<DocId, VecShard>();
  /** Shards in docId order, so scans (and ties at the candidate cut) are deterministic. */
  private ordered: VecShard[] = [];
  private count = 0;

  constructor(model: VectorModelInfo) {
    if (!Number.isInteger(model.dim) || model.dim <= 0) throw new Error(`Invalid vector dimension ${model.dim}`);
    this.model = { modelId: model.modelId, dim: model.dim, dtype: model.dtype };
    this.words = Math.ceil(model.dim / 32);
  }

  get size(): { docs: number; vectors: number } {
    return { docs: this.shards.size, vectors: this.count };
  }

  has(docId: DocId): boolean {
    return this.shards.has(docId);
  }

  rowsOf(docId: DocId): readonly VectorRow[] | undefined {
    return this.shards.get(docId)?.rows;
  }

  /** Add (or replace) one document's vectors. Vectors need not be normalised. */
  add(docId: DocId, rows: readonly VectorRow[], vectors: readonly ArrayLike<number>[]): void {
    if (rows.length !== vectors.length) throw new Error('rows and vectors differ in length');
    const { dim } = this.model;
    const n = rows.length;
    const codes = new Uint32Array(n * this.words);
    const q = new Int8Array(n * dim);
    const invNorms = new Float32Array(n);
    vectors.forEach((v, i) => {
      if (v.length !== dim) throw new Error(`Vector ${i} has ${v.length} dimensions, expected ${dim}`);
      binaryCode(v, dim, codes, i * this.words);
      invNorms[i] = quantizeInt8(v, dim, q, i * dim);
    });
    this.put({ docId, rows: rows.map((r) => ({ id: r.id, start: r.start, end: r.end })), codes, q, invNorms });
  }

  remove(docId: DocId): boolean {
    const shard = this.shards.get(docId);
    if (!shard) return false;
    this.shards.delete(docId);
    this.ordered = this.ordered.filter((s) => s !== shard);
    this.count -= shard.rows.length;
    return true;
  }

  search(query: ArrayLike<number>, opts: VectorSearchOptions = {}): VectorHit[] {
    const { dim } = this.model;
    if (query.length !== dim) throw new Error(`Query has ${query.length} dimensions, expected ${dim}`);
    const k = Math.max(1, Math.min(1000, opts.k ?? 10));
    const allow = opts.docIds ? new Set(opts.docIds) : null;
    const shards = allow ? this.ordered.filter((s) => allow.has(s.docId)) : this.ordered;
    const total = shards.reduce((a, s) => a + s.rows.length, 0);
    if (!total) return [];

    // 1. Asymmetric binary score of every candidate: q · sign(v), via a
    //    per-byte lookup table (256 entries per 8 dimensions). On real
    //    embeddings this pre-ranks far better than Hamming distance (arctic-xs,
    //    1.6k chunks, recall@10 at 3 %: 0.85 vs 0.74) at ~2x the scan cost.
    const lut = byteLut(query, dim);
    const W = this.words;
    const approx = new Float32Array(total);
    let at = 0;
    for (const s of shards) {
      const codes = s.codes;
      const n = s.rows.length;
      for (let i = 0; i < n; i++, at++) {
        let score = 0;
        const o = i * W;
        for (let w = 0, base = 0; w < W; w++, base += 1024) {
          const c = codes[o + w];
          score += lut[base + (c & 255)] + lut[base + 256 + ((c >>> 8) & 255)] + lut[base + 512 + ((c >>> 16) & 255)] + lut[base + 768 + (c >>> 24)];
        }
        approx[at] = score;
      }
    }

    // 2. Keep the best `want` by that score (quickselect threshold, no full sort).
    const fraction = opts.rescoreFraction ?? 0.05;
    const want = Math.min(total, Math.max(Math.ceil(total * fraction), opts.minRescore ?? Math.max(20 * k, 256)));
    const cut = want >= total ? -Infinity : kthLargest(approx.slice(), want);
    let above = 0;
    for (let i = 0; i < total; i++) if (approx[i] > cut) above++;
    let atCut = want - above; // how many scoring exactly `cut` still fit

    // 3. Rescore candidates with int8 cosine; keep the best k.
    let qNorm = 0;
    for (let i = 0; i < dim; i++) qNorm += query[i] * query[i];
    const qInv = qNorm > 0 ? 1 / Math.sqrt(qNorm) : 0;
    const best: VectorHit[] = [];
    let worst = -Infinity;
    at = 0;
    for (const s of shards) {
      const n = s.rows.length;
      for (let i = 0; i < n; i++, at++) {
        const a = approx[at];
        if (a < cut) continue;
        if (a === cut) {
          if (atCut <= 0) continue;
          atCut--;
        }
        const o = i * dim;
        let dot = 0;
        for (let j = 0; j < dim; j++) dot += query[j] * s.q[o + j];
        const score = dot * qInv * s.invNorms[i];
        if (best.length >= k && score < worst) continue;
        const row = s.rows[i];
        best.push({ docId: s.docId, start: row.start, end: row.end, score, chunkId: row.id });
        if (best.length > 4 * k) {
          best.sort(compareHits);
          best.length = k;
          worst = best[k - 1].score;
        }
      }
    }
    best.sort(compareHits);
    return best.slice(0, k);
  }

  /** Serialise one document's vectors for the `vec:<docId>` segment. */
  exportShard(docId: DocId): ArrayBuffer | undefined {
    const s = this.shards.get(docId);
    if (!s) return undefined;
    const header: VectorShardHeader = {
      v: 1,
      ...this.model,
      docId,
      n: s.rows.length,
      ids: s.rows.map((r) => r.id),
      starts: s.rows.map((r) => r.start),
      ends: s.rows.map((r) => r.end),
    };
    const json = new TextEncoder().encode(JSON.stringify(header));
    const headEnd = align4(8 + json.length);
    const codesBytes = s.codes.byteLength;
    const qEnd = align4(headEnd + codesBytes + s.q.byteLength);
    const buf = new ArrayBuffer(qEnd + s.invNorms.byteLength);
    const view = new DataView(buf);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, json.length, true);
    new Uint8Array(buf, 8, json.length).set(json);
    new Uint32Array(buf, headEnd, s.codes.length).set(s.codes);
    new Int8Array(buf, headEnd + codesBytes, s.q.length).set(s.q);
    new Float32Array(buf, qEnd, s.invNorms.length).set(s.invNorms);
    return buf;
  }

  /** Load a serialised shard. Throws VectorModelMismatchError if it came from another model. */
  addShard(buf: ArrayBuffer): VectorShardHeader {
    const header = readVectorShardHeader(buf);
    if (header.modelId !== this.model.modelId || header.dim !== this.model.dim || header.dtype !== this.model.dtype) {
      throw new VectorModelMismatchError(this.model, header);
    }
    const jsonLen = new DataView(buf).getUint32(4, true);
    const headEnd = align4(8 + jsonLen);
    const { n } = header;
    const codesBytes = n * this.words * 4;
    const qEnd = align4(headEnd + codesBytes + n * header.dim);
    if (buf.byteLength < qEnd + n * 4) throw new Error('Truncated vector shard');
    this.put({
      docId: header.docId,
      rows: header.ids.map((id, i) => ({ id, start: header.starts[i], end: header.ends[i] })),
      codes: new Uint32Array(buf.slice(headEnd, headEnd + codesBytes)),
      q: new Int8Array(buf.slice(headEnd + codesBytes, headEnd + codesBytes + n * header.dim)),
      invNorms: new Float32Array(buf.slice(qEnd, qEnd + n * 4)),
    });
    return header;
  }

  private put(shard: VecShard): void {
    this.remove(shard.docId);
    this.shards.set(shard.docId, shard);
    let i = this.ordered.findIndex((s) => s.docId > shard.docId);
    if (i < 0) i = this.ordered.length;
    this.ordered.splice(i, 0, shard);
    this.count += shard.rows.length;
  }
}

const align4 = (n: number) => (n + 3) & ~3;

/** lut[w*1024 + b*256 + byte] = Σ over the 8 bits of `byte` of ±query[dim]. */
function byteLut(query: ArrayLike<number>, dim: number): Float32Array {
  const words = Math.ceil(dim / 32);
  const lut = new Float32Array(words * 1024);
  for (let g = 0; g < words * 4; g++) {
    const base = g * 256;
    for (let byte = 0; byte < 256; byte++) {
      let sum = 0;
      for (let bit = 0; bit < 8; bit++) {
        const j = g * 8 + bit;
        if (j < dim) sum += byte & (1 << bit) ? query[j] : -query[j];
      }
      lut[base + byte] = sum;
    }
  }
  return lut;
}

/** The k-th largest value (1-based) of `a`; reorders `a`. */
function kthLargest(a: Float32Array, k: number): number {
  let lo = 0;
  let hi = a.length - 1;
  const target = k - 1;
  while (lo < hi) {
    const pivot = a[(lo + hi) >>> 1];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (a[i] > pivot) i++;
      while (a[j] < pivot) j--;
      if (i <= j) {
        const t = a[i];
        a[i] = a[j];
        a[j] = t;
        i++;
        j--;
      }
    }
    if (target <= j) hi = j;
    else if (target >= i) lo = i;
    else break;
  }
  return a[target];
}

/** Parse just the header of a serialised shard (model id, dim, dtype, rows). */
export function readVectorShardHeader(buf: ArrayBuffer): VectorShardHeader {
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 8) throw new Error('Not a vector shard');
  const view = new DataView(buf);
  if (view.getUint32(0, true) !== MAGIC) throw new Error('Not a vector shard');
  const len = view.getUint32(4, true);
  if (8 + len > buf.byteLength) throw new Error('Truncated vector shard');
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, len))) as VectorShardHeader;
  if (header.v !== 1 || header.ids.length !== header.n || header.starts.length !== header.n || header.ends.length !== header.n) {
    throw new Error('Unsupported vector shard header');
  }
  return header;
}
