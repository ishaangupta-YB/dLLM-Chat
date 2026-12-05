// KbStore over two pieces: a row backend (Dexie tables, or Maps for tests)
// and a BlobStore (OPFS, IndexedDB or memory). All the policy lives here so
// the browser and memory stores behave identically:
//   - originals always go to the blob store (`orig/<docId>`);
//   - canon JSON over `canonInlineMax` chars and segments over
//     `segmentInlineMax` bytes go to the blob store under a fresh key;
//   - manifest swap: write the new blob, then update the row, then delete the
//     previous blob, so a crash leaves either the old or the new version
//     readable (orphans are removed with the document's key prefix);
//   - stored blocks drop their text (it is the canon slice [start, end)).
import type { KbCollection, KbDocRecord, KbStore } from '../contracts';
import type { CanonDoc, DocId } from '../types';
import type { BlobStore } from './blobs';
import type { CanonRow, SegmentRow, StoredBlock } from './db';

export interface RowBackend {
  listCollections(): Promise<KbCollection[]>;
  putCollection(c: KbCollection): Promise<void>;
  deleteCollection(id: string): Promise<void>;
  listDocs(collectionId?: string): Promise<KbDocRecord[]>;
  getDoc(id: DocId): Promise<KbDocRecord | undefined>;
  putDoc(d: KbDocRecord): Promise<void>;
  deleteDoc(id: DocId): Promise<void>;
  docsBySha(collectionId: string, sha256: string): Promise<KbDocRecord[]>;
  getCanon(id: DocId): Promise<CanonRow | undefined>;
  putCanon(row: CanonRow): Promise<void>;
  deleteCanon(id: DocId): Promise<void>;
  getSegment(name: string): Promise<SegmentRow | undefined>;
  putSegment(row: SegmentRow): Promise<void>;
  deleteSegment(name: string): Promise<void>;
  segmentsOf(docId: DocId): Promise<SegmentRow[]>;
}

export interface KbStoreOptions {
  /** Canon JSON larger than this many chars goes to the blob store. Default 1,000,000. */
  canonInlineMax?: number;
  /** Segments larger than this many bytes (UTF-16 chars × 2 for strings) go to the blob store. Default 256 KiB. */
  segmentInlineMax?: number;
}

/** Extra, non-contract methods both stores expose (for tests and the UI). */
export interface KbStoreExt extends KbStore {
  /** Which blob backend is in use. */
  blobKind(): Promise<BlobStore['kind']>;
}

/** `<kind>:<docId>[:<suffix>]` → docId; undefined for names without a doc part. */
export function segmentDocId(name: string): DocId | undefined {
  const parts = name.split(':');
  return parts.length >= 2 && parts[1] ? parts[1] : undefined;
}

function nonce(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Date.now().toString(36) + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const stripBlocks = (doc: CanonDoc): StoredBlock[] =>
  doc.blocks.map((b) => {
    const { text: _t, docId: _d, ...rest } = b;
    void _t;
    void _d;
    return rest;
  });

const hydrate = (docId: DocId, text: string, blocks: StoredBlock[]): CanonDoc => ({
  docId,
  text,
  blocks: blocks.map((b) => ({ ...b, docId, text: text.slice(b.start, b.end) })),
});

export function createKbStore(rows: RowBackend, blobsReady: Promise<BlobStore>, opts: KbStoreOptions = {}): KbStoreExt {
  const canonMax = opts.canonInlineMax ?? 1_000_000;
  const segMax = opts.segmentInlineMax ?? 256 * 1024;

  const store: KbStoreExt = {
    async blobKind() {
      return (await blobsReady).kind;
    },

    listCollections: () => rows.listCollections(),
    putCollection: (c) => rows.putCollection(c),
    async deleteCollection(id) {
      for (const d of await rows.listDocs(id)) await store.deleteDoc(d.id);
      await rows.deleteCollection(id);
    },

    listDocs: (collectionId) => rows.listDocs(collectionId),
    getDoc: (id) => rows.getDoc(id),
    putDoc: (d) => rows.putDoc(d),
    async deleteDoc(id) {
      const blobs = await blobsReady;
      // Rows first, so a half-finished delete never leaves a record pointing at missing bytes.
      await rows.deleteDoc(id);
      await rows.deleteCanon(id);
      for (const s of await rows.segmentsOf(id)) await rows.deleteSegment(s.name);
      await blobs.deletePrefix(`orig/${id}`);
      await blobs.deletePrefix(`canon/${id}`);
      await blobs.deletePrefix(`seg/${id}`);
    },
    async findBySha(collectionId, sha256) {
      const found = await rows.docsBySha(collectionId, sha256);
      // Prefer a finished record when duplicates exist.
      return found.find((d) => d.status === 'ready') ?? found[0];
    },

    async putOriginal(id, bytes) {
      await (await blobsReady).put(`orig/${id}`, bytes, bytes.type);
    },
    async getOriginal(id) {
      return (await blobsReady).get(`orig/${id}`);
    },

    async putCanon(doc) {
      const blocks = stripBlocks(doc);
      const prev = await rows.getCanon(doc.docId);
      const json = JSON.stringify({ text: doc.text, blocks });
      const row: CanonRow = { docId: doc.docId, chars: doc.text.length, updatedAt: Date.now() };
      if (json.length > canonMax) {
        row.blobKey = `canon/${doc.docId}/${nonce()}.json`;
        await (await blobsReady).put(row.blobKey, json, 'application/json');
      } else {
        row.text = doc.text;
        row.blocks = blocks;
      }
      await rows.putCanon(row);
      if (prev?.blobKey && prev.blobKey !== row.blobKey) await (await blobsReady).delete(prev.blobKey);
    },
    async getCanon(id) {
      const row = await rows.getCanon(id);
      if (!row) return undefined;
      if (row.blobKey) {
        const blob = await (await blobsReady).get(row.blobKey);
        if (!blob) return undefined;
        const { text, blocks } = JSON.parse(await blob.text()) as { text: string; blocks: StoredBlock[] };
        return hydrate(id, text, blocks);
      }
      return hydrate(id, row.text ?? '', row.blocks ?? []);
    },

    async putSegment(name, data) {
      const type = typeof data === 'string' ? 'string' : 'binary';
      const bytes = typeof data === 'string' ? data.length * 2 : data.byteLength;
      const docId = segmentDocId(name);
      const prev = await rows.getSegment(name);
      const row: SegmentRow = { name, type, bytes, updatedAt: Date.now() };
      if (docId) row.docId = docId;
      if (bytes > segMax) {
        row.blobKey = `seg/${docId ?? '_'}/${encodeURIComponent(name)}/${nonce()}`;
        await (await blobsReady).put(row.blobKey, data, type === 'string' ? 'text/plain;charset=utf-8' : 'application/octet-stream');
      } else {
        row.inline = typeof data === 'string' ? data : data.slice(0);
      }
      await rows.putSegment(row);
      if (prev?.blobKey && prev.blobKey !== row.blobKey) await (await blobsReady).delete(prev.blobKey);
    },
    async getSegment(name) {
      const row = await rows.getSegment(name);
      if (!row) return undefined;
      if (row.blobKey) {
        const blob = await (await blobsReady).get(row.blobKey);
        if (!blob) return undefined;
        return row.type === 'string' ? blob.text() : blob.arrayBuffer();
      }
      const v = row.inline;
      return typeof v === 'string' || v === undefined ? v : v.slice(0);
    },
    async deleteSegment(name) {
      const row = await rows.getSegment(name);
      await rows.deleteSegment(name);
      if (row?.blobKey) await (await blobsReady).delete(row.blobKey);
    },
  };
  return store;
}
