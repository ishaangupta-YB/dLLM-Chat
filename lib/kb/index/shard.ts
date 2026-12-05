// Per-document BM25 shards as stored segments (`bm25:<docId>`). Ingestion
// builds one with buildBm25Shard() and saves encodeBm25Shard(); the KB service
// decodes it, checks it still matches the canon, and rebuilds it otherwise.
import { CHUNKER_VERSION, chunkDoc, type ChunkOptions } from '../chunk';
import type { CanonDoc, DocId } from '../types';
import { Bm25Index, type Bm25ShardSnapshot, type Bm25Snapshot } from './bm25';

export const bm25SegmentName = (docId: DocId) => `bm25:${docId}`;

/** Chunk a canonical document and index it as a standalone shard. */
export function buildBm25Shard(doc: CanonDoc, opts: ChunkOptions = {}): Bm25ShardSnapshot {
  const index = new Bm25Index();
  index.add(
    doc.docId,
    chunkDoc(doc, opts).map((c) => ({ id: c.id, start: c.start, end: c.end, text: doc.text.slice(c.start, c.end), headingPath: c.headingPath })),
  );
  return index.exportShard(doc.docId, { canonLength: doc.text.length, chunker: CHUNKER_VERSION })!;
}

const MAGIC = 0x3142424b; // 'KBB1' little-endian

/**
 * Binary segment: magic, header length, JSON header (docId, meta, terms,
 * chunkIds), then typed arrays (starts, ends, lengths, posting term ids,
 * posting offsets, rows, tfs). Loads ~10x faster than JSON at 10M tokens.
 */
export function encodeBm25Shard(shard: Bm25ShardSnapshot): ArrayBuffer {
  const n = shard.chunkIds.length;
  const P = shard.postings.length;
  let T = 0;
  for (const [, rows] of shard.postings) T += rows.length;
  const header = { v: 1, kind: 'bm25-shard', docId: shard.docId, canonLength: shard.canonLength, chunker: shard.chunker, terms: shard.terms, chunkIds: shard.chunkIds, n, P, T };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const off = { head: align4(8 + json.length) };
  const startsAt = off.head;
  const endsAt = startsAt + 4 * n;
  const lengthsAt = endsAt + 4 * n;
  const termsAt = lengthsAt + 4 * n;
  const offsetsAt = termsAt + 4 * P;
  const rowsAt = offsetsAt + 4 * (P + 1);
  const tfsAt = rowsAt + 4 * T;
  const buf = new ArrayBuffer(align4(tfsAt + 2 * T));
  const view = new DataView(buf);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, json.length, true);
  new Uint8Array(buf, 8, json.length).set(json);
  new Int32Array(buf, startsAt, n).set(shard.starts);
  new Int32Array(buf, endsAt, n).set(shard.ends);
  new Uint32Array(buf, lengthsAt, n).set(shard.lengths);
  const termIds = new Uint32Array(buf, termsAt, P);
  const offsets = new Uint32Array(buf, offsetsAt, P + 1);
  const rows = new Uint32Array(buf, rowsAt, T);
  const tfs = new Uint16Array(buf, tfsAt, T);
  let at = 0;
  shard.postings.forEach(([ti, r, f], i) => {
    termIds[i] = ti;
    offsets[i] = at;
    rows.set(r, at);
    tfs.set(f, at);
    at += r.length;
  });
  offsets[P] = at;
  return buf;
}

const align4 = (x: number) => (x + 3) & ~3;

function decodeBinary(buf: ArrayBuffer): Bm25ShardSnapshot | undefined {
  if (buf.byteLength < 8) return undefined;
  const view = new DataView(buf);
  if (view.getUint32(0, true) !== MAGIC) return undefined;
  const len = view.getUint32(4, true);
  if (8 + len > buf.byteLength) return undefined;
  const h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, len))) as Omit<Bm25ShardSnapshot, 'starts' | 'ends' | 'lengths' | 'postings'> & { n: number; P: number; T: number };
  const { n, P, T } = h;
  const startsAt = align4(8 + len);
  const endsAt = startsAt + 4 * n;
  const lengthsAt = endsAt + 4 * n;
  const termsAt = lengthsAt + 4 * n;
  const offsetsAt = termsAt + 4 * P;
  const rowsAt = offsetsAt + 4 * (P + 1);
  const tfsAt = rowsAt + 4 * T;
  if (tfsAt + 2 * T > buf.byteLength) return undefined;
  const termIds = new Uint32Array(buf, termsAt, P);
  const offsets = new Uint32Array(buf, offsetsAt, P + 1);
  const rows = new Uint32Array(buf, rowsAt, T);
  const tfs = new Uint16Array(buf, tfsAt, T);
  const postings: Bm25ShardSnapshot['postings'] = [];
  for (let i = 0; i < P; i++) postings.push([termIds[i], rows.subarray(offsets[i], offsets[i + 1]), tfs.subarray(offsets[i], offsets[i + 1])]);
  return {
    v: 1,
    kind: 'bm25-shard',
    docId: h.docId,
    canonLength: h.canonLength,
    chunker: h.chunker,
    terms: h.terms,
    chunkIds: h.chunkIds,
    starts: new Int32Array(buf, startsAt, n),
    ends: new Int32Array(buf, endsAt, n),
    lengths: new Uint32Array(buf, lengthsAt, n),
    postings,
  };
}

/**
 * Decode a stored segment: the binary form from encodeBm25Shard(), or JSON of
 * a shard snapshot or of a whole-index Bm25Snapshot (the shard for `docId` is
 * extracted). Returns undefined when the data is missing or unreadable.
 */
export function decodeBm25Shard(data: string | ArrayBuffer | ArrayBufferView | undefined, docId: DocId): Bm25ShardSnapshot | undefined {
  if (data == null) return undefined;
  let parsed: unknown;
  try {
    if (typeof data !== 'string') {
      const buf = data instanceof ArrayBuffer ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer;
      const bin = decodeBinary(buf);
      if (bin) return bin.docId === docId ? bin : undefined;
      data = new TextDecoder().decode(buf);
    }
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  const obj = parsed as Partial<Bm25ShardSnapshot> & Partial<Bm25Snapshot>;
  if (obj?.v !== 1) return undefined;
  if (obj.kind === 'bm25-shard') return obj.docId === docId ? (obj as Bm25ShardSnapshot) : undefined;
  if (Array.isArray(obj.shards) && Array.isArray(obj.terms)) {
    try {
      return Bm25Index.fromJSON(obj as Bm25Snapshot).exportShard(docId);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** A shard is usable when its chunk spans are well-formed and fit the canon it claims to index. */
export function isShardFresh(shard: Bm25ShardSnapshot, doc: CanonDoc): boolean {
  if (shard.docId !== doc.docId) return false;
  if (shard.canonLength != null && shard.canonLength !== doc.text.length) return false;
  if (shard.chunker != null && shard.chunker !== CHUNKER_VERSION) return false;
  const n = shard.chunkIds.length;
  if (shard.starts.length !== n || shard.ends.length !== n) return false;
  if (!n) return doc.text.length === 0;
  for (let i = 0; i < n; i++) {
    const s = shard.starts[i];
    const e = shard.ends[i];
    if (!(Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > s && e <= doc.text.length)) return false;
  }
  return true;
}
