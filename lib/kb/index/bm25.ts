// Okapi BM25 over chunks, with one shard per document so adding or removing a
// document never rewrites the others. Each shard stores its postings in CSR
// form (sorted term ids, offsets, rows, tfs: four typed arrays per shard, not
// two per term), looked up by binary search; scores are accumulated per shard
// and merged with a bounded heap. Ties are broken by docId then offset, so
// results are deterministic.
import type { DocId, Hit } from '../types';
import { tokenize } from './tokenize';

export interface IndexedChunk {
  id: string;
  start: number;
  end: number;
  /** The chunk's text (canonical slice). */
  text: string;
  /** Optional heading trail; its words count once toward the chunk. */
  headingPath?: readonly string[];
}

interface Shard {
  docId: DocId;
  chunkIds: string[];
  starts: Int32Array;
  ends: Int32Array;
  lengths: Uint32Array;
  totalLength: number;
  /** Global term ids present in the shard, ascending. */
  termIds: Uint32Array;
  /** Postings of termIds[i] are rows/tfs[offsets[i] .. offsets[i+1]). */
  offsets: Uint32Array;
  rows: Uint32Array;
  tfs: Uint16Array;
}

type Entry = [termId: number, rows: ArrayLike<number>, tfs: ArrayLike<number>];

/** Pack per-term postings into CSR arrays, sorted by term id. */
function packPostings(entries: Entry[]): Pick<Shard, 'termIds' | 'offsets' | 'rows' | 'tfs'> {
  entries.sort((a, b) => a[0] - b[0]);
  let total = 0;
  for (const e of entries) total += e[1].length;
  const termIds = new Uint32Array(entries.length);
  const offsets = new Uint32Array(entries.length + 1);
  const rows = new Uint32Array(total);
  const tfs = new Uint16Array(total);
  let at = 0;
  entries.forEach(([id, r, f], i) => {
    termIds[i] = id;
    offsets[i] = at;
    rows.set(r, at);
    tfs.set(f, at);
    at += r.length;
  });
  offsets[entries.length] = at;
  return { termIds, offsets, rows, tfs };
}

/** Index of `termId` in a sorted Uint32Array, or -1. */
function findTerm(ids: Uint32Array, termId: number): number {
  let lo = 0;
  let hi = ids.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = ids[mid];
    if (v === termId) return mid;
    if (v < termId) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

export interface Bm25Hit extends Hit {
  chunkId: string;
  /** Query terms found in the chunk (index form). */
  matched: string[];
}

export interface Bm25SearchOptions {
  k?: number;
  /** Restrict to these documents. */
  docIds?: ReadonlySet<DocId> | readonly DocId[];
}

export interface Bm25Params {
  k1: number;
  b: number;
}

export interface Bm25Snapshot {
  v: 1;
  params: Bm25Params;
  terms: string[];
  shards: {
    docId: DocId;
    chunkIds: string[];
    starts: number[];
    ends: number[];
    lengths: number[];
    postings: [termId: number, rows: number[], tfs: number[]][];
  }[];
}

/**
 * One document's shard, self-contained (own term table), so it can be stored
 * as the `bm25:<docId>` segment and merged into any index with addShard().
 */
export interface Bm25ShardSnapshot {
  v: 1;
  kind: 'bm25-shard';
  docId: DocId;
  /** Canonical text length the shard was built from (staleness check). */
  canonLength?: number;
  /** Chunker version the shard was built with (staleness check). */
  chunker?: number;
  terms: string[];
  chunkIds: string[];
  /** number[] in JSON form; typed arrays when decoded from the binary segment. */
  starts: ArrayLike<number>;
  ends: ArrayLike<number>;
  lengths: ArrayLike<number>;
  /** [index into `terms`, rows, term frequencies]. */
  postings: [termIndex: number, rows: ArrayLike<number>, tfs: ArrayLike<number>][];
}

const MAX_TF = 0xffff;

export class Bm25Index {
  readonly params: Bm25Params;
  private termIds = new Map<string, number>();
  private terms: string[] = [];
  private df: number[] = [];
  private shards = new Map<DocId, Shard>();
  private chunkCount = 0;
  private totalLength = 0;

  constructor(params: Partial<Bm25Params> = {}) {
    this.params = { k1: params.k1 ?? 1.2, b: params.b ?? 0.75 };
  }

  get size(): { docs: number; chunks: number; terms: number; avgLength: number } {
    return {
      docs: this.shards.size,
      chunks: this.chunkCount,
      terms: this.terms.length,
      avgLength: this.chunkCount ? this.totalLength / this.chunkCount : 0,
    };
  }

  has(docId: DocId): boolean {
    return this.shards.has(docId);
  }

  docIds(): DocId[] {
    return [...this.shards.keys()];
  }

  /** Index (or re-index) one document's chunks. */
  add(docId: DocId, chunks: readonly IndexedChunk[]): void {
    if (this.shards.has(docId)) this.remove(docId);
    const n = chunks.length;
    const starts = new Int32Array(n);
    const ends = new Int32Array(n);
    const lengths = new Uint32Array(n);
    const lists = new Map<number, { rows: number[]; tfs: number[] }>();

    chunks.forEach((chunk, row) => {
      starts[row] = chunk.start;
      ends[row] = chunk.end;
      const tokens = tokenize(chunk.text);
      if (chunk.headingPath?.length) {
        const own = new Set(tokens);
        for (const t of tokenize(chunk.headingPath.join(' '))) if (!own.has(t)) tokens.push(t);
      }
      lengths[row] = tokens.length;
      const tf = new Map<number, number>();
      for (const t of tokens) {
        const id = this.termId(t);
        tf.set(id, (tf.get(id) ?? 0) + 1);
      }
      for (const [id, count] of tf) {
        let list = lists.get(id);
        if (!list) lists.set(id, (list = { rows: [], tfs: [] }));
        list.rows.push(row);
        list.tfs.push(Math.min(count, MAX_TF));
      }
    });

    this.put(docId, chunks.map((c) => c.id), starts, ends, lengths, [...lists].map(([id, l]) => [id, l.rows, l.tfs] as Entry));
  }

  remove(docId: DocId): boolean {
    const shard = this.shards.get(docId);
    if (!shard) return false;
    const { termIds, offsets } = shard;
    for (let i = 0; i < termIds.length; i++) this.df[termIds[i]] -= offsets[i + 1] - offsets[i];
    this.chunkCount -= shard.chunkIds.length;
    this.totalLength -= shard.totalLength;
    this.shards.delete(docId);
    return true;
  }

  /** Lucene-style IDF: always positive, so very common terms still rank weakly. */
  idf(termId: number): number {
    const df = this.df[termId] ?? 0;
    return Math.log(1 + (this.chunkCount - df + 0.5) / (df + 0.5));
  }

  search(query: string, opts: Bm25SearchOptions = {}): Bm25Hit[] {
    const k = Math.max(1, Math.min(1000, opts.k ?? 10));
    const allow = opts.docIds ? new Set(opts.docIds) : null;
    const qTerms = [...new Set(tokenize(query))]
      .map((t) => ({ t, id: this.termIds.get(t) }))
      .filter((q): q is { t: string; id: number } => q.id != null && this.df[q.id] > 0);
    if (!qTerms.length || !this.chunkCount) return [];

    const { k1, b } = this.params;
    const avg = this.totalLength / this.chunkCount || 1;
    const idfs = qTerms.map((q) => this.idf(q.id));
    const heap = new TopK<Bm25Hit>(k, compareHits);

    for (const shard of this.shards.values()) {
      if (allow && !allow.has(shard.docId)) continue;
      let scores: Float64Array | null = null;
      let masks: Uint32Array | null = null;
      qTerms.forEach((q, qi) => {
        const at = findTerm(shard.termIds, q.id);
        if (at < 0) return;
        scores ??= new Float64Array(shard.chunkIds.length);
        masks ??= new Uint32Array(shard.chunkIds.length);
        const idf = idfs[qi];
        const bit = qi < 32 ? 1 << qi : 0;
        const { rows, tfs, lengths } = shard;
        for (let i = shard.offsets[at], end = shard.offsets[at + 1]; i < end; i++) {
          const row = rows[i];
          const tf = tfs[i];
          const norm = k1 * (1 - b + (b * lengths[row]) / avg);
          scores[row] += (idf * tf * (k1 + 1)) / (tf + norm);
          masks[row] |= bit;
        }
      });
      if (!scores || !masks) continue;
      const s: Float64Array = scores;
      const m: Uint32Array = masks;
      for (let row = 0; row < s.length; row++) {
        const score = s[row];
        if (score <= 0) continue;
        const candidate = { docId: shard.docId, start: shard.starts[row], end: shard.ends[row], score };
        if (!heap.wouldAccept(candidate as Bm25Hit)) continue;
        heap.push({
          ...candidate,
          chunkId: shard.chunkIds[row],
          matched: qTerms.filter((_, qi) => qi < 32 && m[row] & (1 << qi)).map((q) => q.t),
        });
      }
    }
    return heap.sorted();
  }

  /** Chunk rows of one document, in index order. */
  chunksOf(docId: DocId): { id: string; start: number; end: number }[] {
    const shard = this.shards.get(docId);
    if (!shard) return [];
    return shard.chunkIds.map((id, i) => ({ id, start: shard.starts[i], end: shard.ends[i] }));
  }

  /** Export one document's shard with a local term table (store segment `bm25:<docId>`). */
  exportShard(docId: DocId, meta: { canonLength?: number; chunker?: number } = {}): Bm25ShardSnapshot | undefined {
    const shard = this.shards.get(docId);
    if (!shard) return undefined;
    const terms: string[] = [];
    const postings: Bm25ShardSnapshot['postings'] = [];
    shard.termIds.forEach((id, i) => {
      const from = shard.offsets[i];
      const to = shard.offsets[i + 1];
      postings.push([terms.length, Array.from(shard.rows.subarray(from, to)), Array.from(shard.tfs.subarray(from, to))]);
      terms.push(this.terms[id]);
    });
    return {
      v: 1,
      kind: 'bm25-shard',
      docId,
      ...meta,
      terms,
      chunkIds: [...shard.chunkIds],
      starts: Array.from(shard.starts),
      ends: Array.from(shard.ends),
      lengths: Array.from(shard.lengths),
      postings,
    };
  }

  /** Merge a shard exported by exportShard() (replaces that document if present). */
  addShard(snap: Bm25ShardSnapshot): void {
    if (snap?.v !== 1 || snap.kind !== 'bm25-shard') throw new Error('Unsupported BM25 shard snapshot');
    const n = snap.chunkIds.length;
    if (snap.starts.length !== n || snap.ends.length !== n || snap.lengths.length !== n) throw new Error('Malformed BM25 shard snapshot');
    const entries: Entry[] = snap.postings.map(([ti, rows, tfs]) => {
      const term = snap.terms[ti];
      if (term == null || rows.length !== tfs.length) throw new Error('Malformed BM25 shard snapshot');
      return [this.termId(term), rows, tfs];
    });
    if (this.shards.has(snap.docId)) this.remove(snap.docId);
    this.put(snap.docId, [...snap.chunkIds], Int32Array.from(snap.starts), Int32Array.from(snap.ends), Uint32Array.from(snap.lengths), entries);
  }

  toJSON(): Bm25Snapshot {
    return {
      v: 1,
      params: this.params,
      terms: this.terms,
      shards: [...this.shards.values()].map((s) => ({
        docId: s.docId,
        chunkIds: s.chunkIds,
        starts: Array.from(s.starts),
        ends: Array.from(s.ends),
        lengths: Array.from(s.lengths),
        postings: Array.from(s.termIds, (id, i): [number, number[], number[]] => [
          id,
          Array.from(s.rows.subarray(s.offsets[i], s.offsets[i + 1])),
          Array.from(s.tfs.subarray(s.offsets[i], s.offsets[i + 1])),
        ]),
      })),
    };
  }

  static fromJSON(snap: Bm25Snapshot): Bm25Index {
    if (snap?.v !== 1) throw new Error('Unsupported BM25 snapshot version');
    const index = new Bm25Index(snap.params);
    snap.terms.forEach((t) => index.termId(t));
    for (const s of snap.shards) {
      index.put(s.docId, s.chunkIds, Int32Array.from(s.starts), Int32Array.from(s.ends), Uint32Array.from(s.lengths), s.postings.map(([id, rows, tfs]) => [id, rows, tfs] as Entry));
    }
    return index;
  }

  private put(docId: DocId, chunkIds: string[], starts: Int32Array, ends: Int32Array, lengths: Uint32Array, entries: Entry[]): void {
    const packed = packPostings(entries);
    for (let i = 0; i < packed.termIds.length; i++) this.df[packed.termIds[i]] += packed.offsets[i + 1] - packed.offsets[i];
    let totalLength = 0;
    for (let i = 0; i < lengths.length; i++) totalLength += lengths[i];
    this.shards.set(docId, { docId, chunkIds, starts, ends, lengths, totalLength, ...packed });
    this.chunkCount += chunkIds.length;
    this.totalLength += totalLength;
  }

  private termId(term: string): number {
    let id = this.termIds.get(term);
    if (id == null) {
      id = this.terms.length;
      this.terms.push(term);
      this.termIds.set(term, id);
      this.df.push(0);
    }
    return id;
  }
}

/** Higher score first; ties by docId, then start. Negative means `a` ranks before `b`. */
export function compareHits(a: Hit, b: Hit): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.docId !== b.docId) return a.docId < b.docId ? -1 : 1;
  return a.start - b.start;
}

/** Bounded heap keeping the best `k` items under `cmp` (cmp < 0 means better). */
export class TopK<T> {
  private items: T[] = [];
  constructor(
    private readonly k: number,
    private readonly cmp: (a: T, b: T) => number,
  ) {}

  /** The worst kept item sits at the root (a max-heap on "badness"). */
  private worse(i: number, j: number): boolean {
    return this.cmp(this.items[i], this.items[j]) > 0;
  }

  /** Whether `item` would be kept; only the fields `cmp` reads need to be set. */
  wouldAccept(item: T): boolean {
    return this.items.length < this.k || this.cmp(item, this.items[0]) < 0;
  }

  push(item: T): void {
    const a = this.items;
    if (a.length < this.k) {
      a.push(item);
      let i = a.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!this.worse(i, p)) break;
        [a[i], a[p]] = [a[p], a[i]];
        i = p;
      }
      return;
    }
    if (this.cmp(item, a[0]) >= 0) return;
    a[0] = item;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < a.length && this.worse(l, m)) m = l;
      if (r < a.length && this.worse(r, m)) m = r;
      if (m === i) break;
      [a[i], a[m]] = [a[m], a[i]];
      i = m;
    }
  }

  sorted(): T[] {
    return [...this.items].sort(this.cmp);
  }
}
