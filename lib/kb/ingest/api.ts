// KbIngestApi over a store: what the ingest worker exposes (and what tests
// drive in-process). Files are ingested one at a time (bounded memory; OCR is
// single-threaded anyway); cancel() aborts a document's run by id. Writes are
// wrapped in the 'kb-writer' Web Lock when the runtime has Web Locks, so only
// one tab writes the KB at a time.
import type { DocId, IngestProgress, KbDocRecord, KbIngestApi, KbStore } from '../contracts';
import { ingestFile, reingestDoc, RESUMABLE_STATUSES, type IngestOptions } from './pipeline';

export const KB_WRITER_LOCK = 'kb-writer';

interface LockManagerLike {
  request<T>(name: string, cb: () => Promise<T>): Promise<T>;
}

function locks(): LockManagerLike | undefined {
  return (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
}

export function withWriterLock<T>(fn: () => Promise<T>): Promise<T> {
  const lm = locks();
  return lm ? lm.request(KB_WRITER_LOCK, fn) : fn();
}

export type IngestApiOptions = Pick<IngestOptions, 'ocr' | 'parsers' | 'maxBytes' | 'now'>;

export function createIngestApi(store: KbStore, base: IngestApiOptions = {}): KbIngestApi {
  const controllers = new Map<DocId, AbortController>();
  // Cancels requested before a document's run registered its id.
  const cancelled = new Set<DocId>();

  async function run(onProgress: ((p: IngestProgress) => void) | undefined, start: (opts: IngestOptions) => Promise<KbDocRecord>): Promise<KbDocRecord> {
    const ac = new AbortController();
    let id: DocId | undefined;
    try {
      return await withWriterLock(() =>
        start({
          ...base,
          signal: ac.signal,
          onProgress,
          onRecord: (rec) => {
            id = rec.id;
            controllers.set(rec.id, ac);
            if (cancelled.delete(rec.id)) ac.abort();
          },
        }),
      );
    } finally {
      if (id && controllers.get(id) === ac) controllers.delete(id);
    }
  }

  return {
    async ingest(files, collectionId, onProgress) {
      const out: KbDocRecord[] = [];
      for (const file of files) out.push(await run(onProgress, (opts) => ingestFile(store, file, collectionId, opts)));
      return out;
    },
    async resume(onProgress) {
      const pending = (await store.listDocs()).filter((d) => RESUMABLE_STATUSES.has(d.status));
      const out: KbDocRecord[] = [];
      for (const d of pending) out.push(await run(onProgress, (opts) => reingestDoc(store, d.id, opts)));
      return out;
    },
    async cancel(docId) {
      const ac = controllers.get(docId);
      if (ac) ac.abort();
      else {
        const rec = await store.getDoc(docId);
        // Queued for resume but not running: mark it so resume() skips it.
        if (rec && RESUMABLE_STATUSES.has(rec.status)) await store.putDoc({ ...rec, status: 'error', error: 'Cancelled', updatedAt: Date.now() });
        else cancelled.add(docId);
      }
    },
  };
}
