'use client';

// Main-thread façade over the KB workers (contracts: lib/kb/contracts.ts).
//   service  KbService in lib/kb/service/kb.worker.ts (read primitives, spans)
//   ingest   KbIngestApi in lib/kb/ingest/ingest.worker.ts (parse, index, store)
//   store    KbStore (Dexie/OPFS) on the main thread, for the library UI:
//            collections, doc records, original bytes for the viewer
// Workers start lazily on first use and never on the server. Tests can
// replace the whole client by setting `window.__kbTestClient` before the app
// boots (tests/e2e/kb-*.spec.ts).
import * as Comlink from 'comlink';
import type { DocId, IngestProgress, KbDocRecord, KbIngestApi, KbStore } from './contracts';
import type { EmbedProgress, LocalKbService } from './service/kb-service';

export type { EmbedProgress };

export interface KbClient {
  /** KbService plus embedding controls (pin, embedProgress, setEmbedProgressListener). */
  service: LocalKbService;
  ingest: KbIngestApi;
  store: KbStore;
}

declare global {
  interface Window {
    __kbTestClient?: KbClient;
  }
}

let client: KbClient | null = null;

function lazyStore(): KbStore {
  let loaded: Promise<KbStore> | null = null;
  const load = () => {
    loaded ??= import('./store').then((m) => m.createBrowserStore());
    loaded.catch(() => {
      loaded = null;
    });
    return loaded;
  };
  return new Proxy({} as KbStore, {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      return async (...args: unknown[]) => {
        const s = await load();
        const fn = (s as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[prop];
        if (typeof fn !== 'function') throw new TypeError(`KbStore.${String(prop)} is not a function`);
        return fn.apply(s, args);
      };
    },
  });
}

function createClient(): KbClient {
  // Same pattern as the pdf.js worker (lib/attachments/extract.ts): the bundler
  // serves both module workers from this origin (CSP worker-src 'self').
  let service: Comlink.Remote<LocalKbService> | null = null;
  const getService = () =>
    (service ??= Comlink.wrap<LocalKbService>(
      new Worker(new URL('./service/kb.worker.ts', import.meta.url), { type: 'module', name: 'kb-service' }),
    ));
  let ingest: Comlink.Remote<KbIngestApi> | null = null;
  const getIngest = () =>
    (ingest ??= Comlink.wrap<KbIngestApi>(
      new Worker(new URL('./ingest/ingest.worker.ts', import.meta.url), { type: 'module', name: 'kb-ingest' }),
    ));
  // Delegate lazily so merely importing or holding the client starts nothing.
  const lazyRemote = <T extends object>(get: () => Comlink.Remote<T>): T =>
    new Proxy({} as T, {
      get(_t, prop) {
        if (prop === 'then') return undefined;
        return (...args: unknown[]) => (get() as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[prop](...args);
      },
    });
  return { service: lazyRemote<LocalKbService>(getService), ingest: lazyRemote<KbIngestApi>(getIngest), store: lazyStore() };
}

/** The KB client, or null on the server. */
export function getKbClient(): KbClient | null {
  if (typeof window === 'undefined') return null;
  if (window.__kbTestClient) return window.__kbTestClient;
  client ??= createClient();
  return client;
}

const MIME_BY_EXT: Record<string, string> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  html: 'text/html',
  htm: 'text/html',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export function guessMime(file: Pick<File, 'name' | 'type'>): string {
  if (file.type) return file.type;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/**
 * Ingest files into a collection through the ingest worker (bytes are
 * transferred, not copied), then make the service load each new document.
 */
export async function ingestFiles(
  files: File[],
  collectionId: string,
  onProgress?: (p: IngestProgress) => void,
): Promise<KbDocRecord[]> {
  const kb = getKbClient();
  if (!kb) throw new Error('The knowledge base runs in the browser only.');
  const payload = await Promise.all(
    files.map(async (f) => ({ name: f.name, mime: guessMime(f), bytes: await f.arrayBuffer() })),
  );
  const cb = onProgress ? Comlink.proxy(onProgress) : undefined;
  const records = await kb.ingest.ingest(
    Comlink.transfer(payload, payload.map((p) => p.bytes)),
    collectionId,
    cb,
  );
  await refreshDocs(records.filter((r) => r.status === 'ready').map((r) => r.id));
  return records;
}

/** Resume ingestion left unfinished by a reload. */
export async function resumeIngest(onProgress?: (p: IngestProgress) => void): Promise<KbDocRecord[]> {
  const kb = getKbClient();
  if (!kb) return [];
  const records = await kb.ingest.resume(onProgress ? Comlink.proxy(onProgress) : undefined);
  await refreshDocs(records.filter((r) => r.status === 'ready').map((r) => r.id));
  return records;
}

async function refreshDocs(ids: DocId[]) {
  const kb = getKbClient();
  if (!kb) return;
  for (const id of ids) {
    try {
      await kb.service.refresh(id);
    } catch (err) {
      console.warn('[kb] refresh failed', id, err);
    }
  }
}

/** Delete a document everywhere: store (record, canon, bytes, segments) and the service's index. */
export async function deleteDoc(id: DocId): Promise<void> {
  const kb = getKbClient();
  if (!kb) return;
  await kb.ingest.cancel(id).catch(() => undefined);
  await kb.store.deleteDoc(id);
  await kb.service.remove(id).catch(() => undefined);
}

/**
 * Follow the KB worker's embedding progress (semantic search readiness).
 * Returns a stop function. Test clients without the method report nothing.
 */
export function watchEmbedProgress(cb: (p: EmbedProgress) => void): () => void {
  const kb = getKbClient();
  if (!kb || typeof kb.service.setEmbedProgressListener !== 'function') return () => {};
  try {
    void Promise.resolve(kb.service.embedProgress?.()).then((p) => p && cb(p), () => undefined);
    void Promise.resolve(kb.service.setEmbedProgressListener(Comlink.proxy(cb))).catch(() => undefined);
  } catch {
    return () => {};
  }
  return () => {
    void Promise.resolve(kb.service.setEmbedProgressListener(null)).catch(() => undefined);
  };
}
