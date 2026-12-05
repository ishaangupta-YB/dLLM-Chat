// Ingest worker: exposes KbIngestApi over Comlink. Created by the main-thread
// client (WS-E, lib/kb/client.ts) with
//   new Worker(new URL('./ingest/ingest.worker.ts', import.meta.url), { type: 'module', name: 'kb-ingest' })
// and wrapped with Comlink.wrap<KbIngestApi>(worker). Pass progress
// callbacks through Comlink.proxy(fn). Parsing, OCR (LiteParse WASM, loaded
// lazily) and storage all run here, off the main thread; pdf.js runs in a
// nested module worker (lib/attachments/pdf.worker.ts).
import * as Comlink from 'comlink';
import type { KbIngestApi } from '../contracts';
import { createBrowserStore, requestPersistence } from '../store';
import { createIngestApi } from './api';

const store = createBrowserStore();
const api = createIngestApi(store);

const exposed: KbIngestApi = {
  async ingest(files, collectionId, onProgress) {
    // Ask for durable storage once the user adds documents (Safari evicts otherwise).
    void requestPersistence();
    return api.ingest(files, collectionId, onProgress);
  },
  resume: (onProgress) => api.resume(onProgress),
  cancel: (docId) => api.cancel(docId),
};

Comlink.expose(exposed);
