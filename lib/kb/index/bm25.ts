// Okapi BM25 over chunks, with one shard per document so adding or removing a
// document never rewrites the others. Postings are typed arrays; scores are
// accumulated per shard and merged with a bounded heap. Ties are broken by
// docId then offset, so results are deterministic.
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

interface Postings {
  rows: Uint32Array;
  tfs: Uint16Array;
}

interface Shard {
  docId: DocId;
  chunkIds: string[];
  starts: Int32Array;
  ends: Int32Array;
  lengths: Uint32Array;
  totalLength: number;
  postings: Map<number, Postings>;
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
    let totalLength = 0;

    chunks.forEach((chunk, row) => {
      starts[row] = chunk.start;
      ends[row] = chunk.end;
      const tokens = tokenize(chunk.text);
      if (chunk.headingPath?.length) {
        const own = new Set(tokens);
        for (const t of tokenize(chunk.headingPath.join(' '))) if (!own.has(t)) tokens.push(t);
      }
      lengths[row] = tokens.length;
      totalLength += tokens.length;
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
        this.df[id] += 1;
      }
    });

    const postings = new Map<number, Postings>();
    for (const [id, list] of lists) postings.set(id, { rows: Uint32Array.from(list.rows), tfs: Uint16Array.from(list.tfs) });
    this.shards.set(docId, { docId, chunkIds: chunks.map((c) => c.id), starts, ends, lengths, totalLength, postings });
    this.chunkCount += n;
    this.totalLength += totalLength;
  }

  remove(docId: DocId): boolean {
    const shard = this.shards.get(docId);
    if (!shard) return false;
    for (const [id, p] of shard.postings) this.df[id] -= p.rows.length;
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
      const scores = new Float64Array(shard.chunkIds.length);
      const masks = new Uint32Array(shard.chunkIds.length);
      let any = false;
      qTerms.forEach((q, qi) => {
        const p = shard.postings.get(q.id);
        if (!p) return;
        any = true;
        const idf = idfs[qi];
        const bit = qi < 32 ? 1 << qi : 0;
        for (let i = 0; i < p.rows.length; i++) {
          const row = p.rows[i];
          const tf = p.tfs[i];
          const norm = k1 * (1 - b + (b * shard.lengths[row]) / avg);
          scores[row] += (idf * tf * (k1 + 1)) / (tf + norm);
          masks[row] |= bit;
        }
      });
      if (!any) continue;
      for (let row = 0; row < scores.length; row++) {
        const score = scores[row];
        if (score <= 0) continue;
        const candidate = { docId: shard.docId, start: shard.starts[row], end: shard.ends[row], score };
        if (!heap.wouldAccept(candidate as Bm25Hit)) continue;
        heap.push({
          ...candidate,
          chunkId: shard.chunkIds[row],
          matched: qTerms.filter((_, qi) => qi < 32 && masks[row] & (1 << qi)).map((q) => q.t),
        });
      }
    }
    return heap.sorted();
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
        postings: [...s.postings].map(([id, p]) => [id, Array.from(p.rows), Array.from(p.tfs)]),
      })),
    };
  }

  static fromJSON(snap: Bm25Snapshot): Bm25Index {
    if (snap?.v !== 1) throw new Error('Unsupported BM25 snapshot version');
    const index = new Bm25Index(snap.params);
    snap.terms.forEach((t) => index.termId(t));
    for (const s of snap.shards) {
      const postings = new Map<number, Postings>();
      for (const [id, rows, tfs] of s.postings) {
        postings.set(id, { rows: Uint32Array.from(rows), tfs: Uint16Array.from(tfs) });
        index.df[id] += rows.length;
      }
      const lengths = Uint32Array.from(s.lengths);
      const totalLength = lengths.reduce((a, n) => a + n, 0);
      index.shards.set(s.docId, {
        docId: s.docId,
        chunkIds: s.chunkIds,
        starts: Int32Array.from(s.starts),
        ends: Int32Array.from(s.ends),
        lengths,
        totalLength,
        postings,
      });
      index.chunkCount += s.chunkIds.length;
      index.totalLength += totalLength;
    }
    return index;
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
