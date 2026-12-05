// KB storage entry point (WS-B). Metadata in IndexedDB (`dllm-kb`, Dexie 4),
// bytes in OPFS with an IndexedDB fallback. See db.ts for every table.
import type { KbStore } from '../contracts';
import { createIdbBlobStore, createMemoryBlobStore, type BlobStore } from './blobs';
import { openKbDb, type KbDatabase } from './db';
import { createDexieRows } from './dexie-store';
import { createKbStore, type KbStoreExt, type KbStoreOptions } from './kb-store';
import { createOpfsBlobStore, openOpfsRoot, type OpfsDirHandle } from './opfs';

export { createMemoryStore } from './memory';
export { openKbDb, closeKbDb, KB_DB_NAME, KbDatabase } from './db';
export type {
  CanonRow,
  SegmentRow,
  StoredBlock,
  BlobRow,
  RunRecord,
  RunEventRecord,
  ToolResultRecord,
  EgressRecord,
  ChatMemoryRecord,
  KbMemoryRecord,
  PendingApprovalRecord,
} from './db';
export type { KbStoreExt, KbStoreOptions } from './kb-store';
export { segmentDocId } from './kb-store';
export type { BlobStore } from './blobs';
export { requestPersistence, isPersisted, storageEstimate, hasRoomFor, type StorageEstimate } from './persist';

export interface BrowserStoreOptions extends KbStoreOptions {
  /** Database name (tests use a unique one). Default `dllm-kb`. */
  dbName?: string;
  /** Blob backend: 'auto' tries OPFS then falls back to IndexedDB. Default 'auto'. */
  blobs?: 'auto' | 'opfs' | 'idb' | 'memory';
  /** OPFS root to use instead of navigator.storage (tests). */
  opfsRoot?: OpfsDirHandle;
  /** Use an existing database handle. */
  db?: KbDatabase;
}

async function pickBlobs(db: KbDatabase, opts: BrowserStoreOptions): Promise<BlobStore> {
  const mode = opts.blobs ?? 'auto';
  if (mode === 'memory') return createMemoryBlobStore();
  if (mode === 'idb') return createIdbBlobStore(db);
  const root = opts.opfsRoot ?? (await openOpfsRoot());
  if (root) return createOpfsBlobStore(root);
  if (mode === 'opfs') throw new Error('OPFS is not available in this browser');
  return createIdbBlobStore(db);
}

/**
 * The persistent store used in the browser (ingest and KB workers). Safe to
 * call more than once: every instance shares the same database handle.
 */
export function createBrowserStore(opts: BrowserStoreOptions = {}): KbStoreExt {
  const db = opts.db ?? openKbDb({ name: opts.dbName });
  const blobs = pickBlobs(db, opts);
  // Surface a broken OPFS choice on first use, not as an unhandled rejection.
  blobs.catch(() => {});
  return createKbStore(createDexieRows(db), blobs, opts);
}

export type { KbStore };
