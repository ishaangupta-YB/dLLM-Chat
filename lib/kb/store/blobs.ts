// Byte storage for large payloads (original files, big canon JSON, index
// segments). Three backends with one interface: OPFS (opfs.ts, preferred),
// an IndexedDB table (fallback when OPFS is missing or broken, e.g. some
// private-browsing modes) and memory (tests).
//
// Keys are '/'-separated paths ("orig/<docId>", "seg/<name>/<nonce>").
import type { KbDatabase } from './db';

export type BlobData = Blob | ArrayBuffer | Uint8Array | string;

export interface BlobStore {
  readonly kind: 'opfs' | 'idb' | 'memory';
  put(key: string, data: BlobData, type?: string): Promise<void>;
  get(key: string): Promise<Blob | undefined>;
  delete(key: string): Promise<void>;
  /** Delete every key equal to `prefix` or under `prefix/`. */
  deletePrefix(prefix: string): Promise<void>;
}

export async function toArrayBuffer(data: BlobData): Promise<ArrayBuffer> {
  if (typeof data === 'string') return new TextEncoder().encode(data).buffer as ArrayBuffer;
  if (data instanceof ArrayBuffer) return data.slice(0);
  if (data instanceof Uint8Array) return data.slice().buffer as ArrayBuffer;
  return data.arrayBuffer();
}

export function toBlob(data: BlobData, type = ''): Blob {
  if (typeof data === 'string') return new Blob([data], { type: type || 'text/plain;charset=utf-8' });
  if (data instanceof Blob) return data;
  return new Blob([data instanceof Uint8Array ? data.slice() : data.slice(0)], { type });
}

const under = (key: string, prefix: string) => key === prefix || key.startsWith(`${prefix}/`);

/** IndexedDB-backed blobs (the `blobs` table). Bytes are stored as ArrayBuffers. */
export function createIdbBlobStore(db: KbDatabase): BlobStore {
  return {
    kind: 'idb',
    async put(key, data, type) {
      const blob = toBlob(data, type);
      await db.blobs.put({ key, data: await blob.arrayBuffer(), type: blob.type, updatedAt: Date.now() });
    },
    async get(key) {
      const row = await db.blobs.get(key);
      return row ? new Blob([row.data], { type: row.type }) : undefined;
    },
    async delete(key) {
      await db.blobs.delete(key);
    },
    async deletePrefix(prefix) {
      await db.blobs.where('key').equals(prefix).or('key').startsWith(`${prefix}/`).delete();
    },
  };
}

export function createMemoryBlobStore(): BlobStore & { keys(): string[] } {
  const map = new Map<string, Blob>();
  return {
    kind: 'memory',
    async put(key, data, type) {
      // Copy so later mutation of the caller's buffer cannot change stored bytes.
      map.set(key, new Blob([await toArrayBuffer(data)], { type: data instanceof Blob ? data.type : (type ?? '') }));
    },
    async get(key) {
      return map.get(key);
    },
    async delete(key) {
      map.delete(key);
    },
    async deletePrefix(prefix) {
      for (const key of [...map.keys()]) if (under(key, prefix)) map.delete(key);
    },
    keys: () => [...map.keys()],
  };
}
