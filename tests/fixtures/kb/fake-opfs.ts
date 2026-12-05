// In-memory stand-in for an OPFS FileSystemDirectoryHandle, enough for
// lib/kb/store/opfs.ts. `writable: false` models Safari < 26 (sync access
// handles only).
import type { OpfsDirHandle, OpfsFileHandle, OpfsSyncHandle, OpfsWritable } from '@/lib/kb/store/opfs';

function notFound(name: string): Error {
  const err = new Error(`${name} not found`);
  err.name = 'NotFoundError';
  return err;
}

class FakeFile implements OpfsFileHandle {
  readonly kind = 'file' as const;
  data = new Uint8Array(0);
  constructor(private readonly opts: { writable: boolean }) {}
  async getFile() {
    return new Blob([this.data.slice()]);
  }
  get createWritable(): OpfsFileHandle['createWritable'] {
    if (!this.opts.writable) return undefined;
    return async () => {
      const parts: Uint8Array[] = [];
      const w: OpfsWritable = {
        write: async (d) => {
          const buf = typeof d === 'string' ? new TextEncoder().encode(d) : new Uint8Array(d instanceof Blob ? await d.arrayBuffer() : d);
          parts.push(buf);
        },
        close: async () => {
          const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
          let at = 0;
          for (const p of parts) {
            out.set(p, at);
            at += p.length;
          }
          this.data = out;
        },
      };
      return w;
    };
  }
  async createSyncAccessHandle(): Promise<OpfsSyncHandle> {
    let buf = this.data.slice();
    return {
      truncate: (n) => {
        buf = buf.slice(0, n);
      },
      write: (src, opts) => {
        const bytes = src instanceof ArrayBuffer ? new Uint8Array(src) : new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
        const at = opts?.at ?? 0;
        if (at + bytes.length > buf.length) {
          const grown = new Uint8Array(at + bytes.length);
          grown.set(buf);
          buf = grown;
        }
        buf.set(bytes, at);
        return bytes.length;
      },
      flush: () => {
        this.data = buf.slice();
      },
      close: () => {},
    };
  }
}

export class FakeDir implements OpfsDirHandle {
  readonly kind = 'directory' as const;
  entries = new Map<string, FakeDir | FakeFile>();
  constructor(private readonly opts: { writable: boolean } = { writable: true }) {}
  async getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<OpfsDirHandle> {
    const e = this.entries.get(name);
    if (e instanceof FakeDir) return e;
    if (e) throw Object.assign(new Error('not a directory'), { name: 'TypeMismatchError' });
    if (!o?.create) throw notFound(name);
    const d = new FakeDir(this.opts);
    this.entries.set(name, d);
    return d;
  }
  async getFileHandle(name: string, o?: { create?: boolean }): Promise<OpfsFileHandle> {
    const e = this.entries.get(name);
    if (e instanceof FakeFile) return e;
    if (e) throw Object.assign(new Error('not a file'), { name: 'TypeMismatchError' });
    if (!o?.create) throw notFound(name);
    const f = new FakeFile(this.opts);
    this.entries.set(name, f);
    return f;
  }
  async removeEntry(name: string, o?: { recursive?: boolean }): Promise<void> {
    const e = this.entries.get(name);
    if (!e) throw notFound(name);
    if (e instanceof FakeDir && e.entries.size && !o?.recursive) throw Object.assign(new Error('not empty'), { name: 'InvalidModificationError' });
    this.entries.delete(name);
  }
  /** All file paths under this directory (decoded), for assertions. */
  paths(prefix = ''): string[] {
    const out: string[] = [];
    for (const [name, e] of this.entries) {
      const p = prefix + decodeURIComponent(name);
      if (e instanceof FakeDir) out.push(...e.paths(`${p}/`));
      else out.push(p);
    }
    return out.sort();
  }
}
