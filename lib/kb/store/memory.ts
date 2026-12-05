// In-memory KbStore for tests and Node benchmarks. Same policy code as the
// browser store (kb-store.ts); rows are structured-cloned on the way in and
// out so callers cannot mutate stored state by accident.
import type { KbCollection, KbDocRecord } from '../contracts';
import { createMemoryBlobStore, type BlobStore } from './blobs';
import type { CanonRow, SegmentRow } from './db';
import { createKbStore, type KbStoreExt, type KbStoreOptions, type RowBackend } from './kb-store';

const clone = <T>(v: T): T => structuredClone(v);

export function createMemoryRows(): RowBackend {
  const collections = new Map<string, KbCollection>();
  const docs = new Map<string, KbDocRecord>();
  const canon = new Map<string, CanonRow>();
  const segments = new Map<string, SegmentRow>();
  return {
    listCollections: async () => [...collections.values()].map(clone).sort((a, b) => a.createdAt - b.createdAt),
    putCollection: async (c) => void collections.set(c.id, clone(c)),
    deleteCollection: async (id) => void collections.delete(id),
    listDocs: async (collectionId) =>
      [...docs.values()]
        .filter((d) => collectionId == null || d.collectionId === collectionId)
        .map(clone)
        .sort((a, b) => a.createdAt - b.createdAt),
    getDoc: async (id) => (docs.has(id) ? clone(docs.get(id)!) : undefined),
    putDoc: async (d) => void docs.set(d.id, clone(d)),
    deleteDoc: async (id) => void docs.delete(id),
    docsBySha: async (collectionId, sha) => [...docs.values()].filter((d) => d.collectionId === collectionId && d.sha256 === sha).map(clone),
    getCanon: async (id) => (canon.has(id) ? clone(canon.get(id)!) : undefined),
    putCanon: async (row) => void canon.set(row.docId, clone(row)),
    deleteCanon: async (id) => void canon.delete(id),
    getSegment: async (name) => (segments.has(name) ? clone(segments.get(name)!) : undefined),
    putSegment: async (row) => void segments.set(row.name, clone(row)),
    deleteSegment: async (name) => void segments.delete(name),
    segmentsOf: async (docId) => [...segments.values()].filter((s) => s.docId === docId).map(clone),
  };
}

export interface MemoryStoreOptions extends KbStoreOptions {
  blobs?: BlobStore;
}

export function createMemoryStore(opts: MemoryStoreOptions = {}): KbStoreExt {
  return createKbStore(createMemoryRows(), Promise.resolve(opts.blobs ?? createMemoryBlobStore()), opts);
}
