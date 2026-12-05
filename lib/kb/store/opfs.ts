// OPFS (Origin Private File System) blob store. Keys map to nested
// directories under one root (`dllm-kb/`). Writes use createWritable() when
// the browser has it, otherwise a sync access handle (dedicated workers only;
// Safari before 26 has no createWritable). Detection probes a real write, so
// a browser that exposes the API but refuses it (private mode) falls back to
// IndexedDB.
import type { BlobData, BlobStore } from './blobs';
import { toArrayBuffer } from './blobs';

// Minimal structural types: lib.dom lacks some members (sync handles) and
// tests pass an in-memory fake.
export interface OpfsWritable {
  write(data: ArrayBuffer | Blob | string): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}
export interface OpfsSyncHandle {
  truncate(size: number): void;
  write(buffer: ArrayBufferView | ArrayBuffer, opts?: { at?: number }): number;
  flush(): void;
  close(): void;
}
export interface OpfsFileHandle {
  readonly kind: 'file';
  getFile(): Promise<File | Blob>;
  createWritable?(opts?: { keepExistingData?: boolean }): Promise<OpfsWritable>;
  createSyncAccessHandle?(): Promise<OpfsSyncHandle>;
}
export interface OpfsDirHandle {
  readonly kind: 'directory';
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<OpfsDirHandle>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<OpfsFileHandle>;
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>;
}

export const OPFS_ROOT_DIR = 'dllm-kb';

/** Encode one key segment as a safe file name (OPFS forbids '/', '\\' and some names). */
function segmentName(s: string): string {
  return encodeURIComponent(s).replace(/\./g, '%2E').replace(/\*/g, '%2A') || '%00';
}

function splitKey(key: string): string[] {
  const parts = key.split('/').filter(Boolean);
  if (!parts.length) throw new Error('Empty blob key');
  return parts.map(segmentName);
}

const isNotFound = (err: unknown) => (err as { name?: string })?.name === 'NotFoundError' || (err as { name?: string })?.name === 'TypeMismatchError';

export function createOpfsBlobStore(root: OpfsDirHandle): BlobStore {
  async function dirFor(parts: string[], create: boolean): Promise<OpfsDirHandle | undefined> {
    let dir = root;
    for (const p of parts) {
      try {
        dir = await dir.getDirectoryHandle(p, { create });
      } catch (err) {
        if (!create && isNotFound(err)) return undefined;
        throw err;
      }
    }
    return dir;
  }

  async function writeFile(handle: OpfsFileHandle, data: BlobData): Promise<void> {
    if (handle.createWritable) {
      const w = await handle.createWritable({ keepExistingData: false });
      try {
        await w.write(typeof data === 'string' || data instanceof Blob ? data : await toArrayBuffer(data));
        await w.close();
      } catch (err) {
        await w.abort?.().catch(() => {});
        throw err;
      }
      return;
    }
    if (handle.createSyncAccessHandle) {
      const h = await handle.createSyncAccessHandle();
      try {
        const buf = new Uint8Array(await toArrayBuffer(data));
        h.truncate(0);
        let at = 0;
        while (at < buf.length) at += h.write(buf.subarray(at), { at });
        h.flush();
      } finally {
        h.close();
      }
      return;
    }
    throw new Error('OPFS file writes are not supported here');
  }

  return {
    kind: 'opfs',
    async put(key, data) {
      const parts = splitKey(key);
      const dir = (await dirFor(parts.slice(0, -1), true))!;
      await writeFile(await dir.getFileHandle(parts[parts.length - 1], { create: true }), data);
    },
    async get(key) {
      const parts = splitKey(key);
      const dir = await dirFor(parts.slice(0, -1), false);
      if (!dir) return undefined;
      try {
        const file = await (await dir.getFileHandle(parts[parts.length - 1])).getFile();
        return file;
      } catch (err) {
        if (isNotFound(err)) return undefined;
        throw err;
      }
    },
    async delete(key) {
      const parts = splitKey(key);
      const dir = await dirFor(parts.slice(0, -1), false);
      if (!dir) return;
      await dir.removeEntry(parts[parts.length - 1]).catch((err) => {
        if (!isNotFound(err)) throw err;
      });
    },
    async deletePrefix(prefix) {
      const parts = splitKey(prefix);
      const dir = await dirFor(parts.slice(0, -1), false);
      if (!dir) return;
      await dir.removeEntry(parts[parts.length - 1], { recursive: true }).catch((err) => {
        if (!isNotFound(err)) throw err;
      });
    },
  };
}

/**
 * The OPFS root for the KB, or null when OPFS is unavailable or unusable
 * (no navigator.storage.getDirectory, a SecurityError, or a failed probe write).
 */
export async function openOpfsRoot(): Promise<OpfsDirHandle | null> {
  try {
    const storage = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<unknown> } } }).navigator?.storage;
    if (typeof storage?.getDirectory !== 'function') return null;
    const top = (await storage.getDirectory()) as OpfsDirHandle;
    const root = await top.getDirectoryHandle(OPFS_ROOT_DIR, { create: true });
    // Probe: some browsers expose OPFS but cannot write (private mode, no sync handles on the main thread).
    const probe = createOpfsBlobStore(root);
    await probe.put('.probe', 'ok');
    const back = await probe.get('.probe');
    if ((await back?.text()) !== 'ok') return null;
    await probe.delete('.probe');
    return root;
  } catch {
    return null;
  }
}
