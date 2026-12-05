// Row backend over the `dllm-kb` Dexie tables.
import type { KbDatabase } from './db';
import type { RowBackend } from './kb-store';

export function createDexieRows(db: KbDatabase): RowBackend {
  return {
    listCollections: () => db.collections.toArray().then((cs) => cs.sort((a, b) => a.createdAt - b.createdAt)),
    putCollection: async (c) => void (await db.collections.put(c)),
    deleteCollection: (id) => db.collections.delete(id),
    listDocs: async (collectionId) => {
      const docs = collectionId == null ? await db.docs.toArray() : await db.docs.where('collectionId').equals(collectionId).toArray();
      return docs.sort((a, b) => a.createdAt - b.createdAt);
    },
    getDoc: (id) => db.docs.get(id),
    putDoc: async (d) => void (await db.docs.put(d)),
    deleteDoc: (id) => db.docs.delete(id),
    docsBySha: (collectionId, sha) => db.docs.where('[collectionId+sha256]').equals([collectionId, sha]).toArray(),
    getCanon: (id) => db.canon.get(id),
    putCanon: async (row) => void (await db.canon.put(row)),
    deleteCanon: (id) => db.canon.delete(id),
    getSegment: (name) => db.segments.get(name),
    putSegment: async (row) => void (await db.segments.put(row)),
    deleteSegment: (name) => db.segments.delete(name),
    segmentsOf: (docId) => db.segments.where('docId').equals(docId).toArray(),
  };
}
