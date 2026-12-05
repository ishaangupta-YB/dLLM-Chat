// KB worker: owns the browser store and answers every read primitive.
// Embeddings come from a nested embed worker (transformers.js), created
// lazily the first time a document loads; until it is warm, semantic search
// answers with BM25. API: LocalKbService (KbService + pin, embedProgress,
// setEmbedProgressListener, whenEmbedded, dispose) over Comlink.
import * as Comlink from 'comlink';
import { connectEmbedWorker } from '@/lib/kb/embed/client';
import { createBrowserStore } from '@/lib/kb/store';
import { createKbService } from './kb-service';

const service = createKbService(createBrowserStore(), {
  embedder: () => connectEmbedWorker(),
});

Comlink.expose(service);
