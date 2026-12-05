// Connect to an embedder from the KB worker (or any worker/window): a nested
// embed worker when Worker exists, otherwise transformers.js in-process.
// Resolves once the model is loaded and warm, or undefined when embeddings
// are off for this device or failed to load (the KB then stays BM25-only).
import * as Comlink from 'comlink';
import type { EmbedWorkerApi } from './embed.worker';
import { initEmbedder, type EmbedInitOptions } from './init';
import type { Embedder, EmbedderInfo, EmbedLoadProgress } from './types';

export interface ConnectedEmbedder extends Embedder {
  info: EmbedderInfo;
  terminate(): void;
}

export async function connectEmbedWorker(
  opts: EmbedInitOptions = {},
  onProgress?: (p: EmbedLoadProgress) => void,
): Promise<ConnectedEmbedder | undefined> {
  try {
    if (typeof Worker !== 'undefined') {
      const worker = new Worker(new URL('./embed.worker.ts', import.meta.url), { type: 'module', name: 'kb-embed' });
      const api = Comlink.wrap<EmbedWorkerApi>(worker);
      if (onProgress) await api.setProgressListener(Comlink.proxy(onProgress));
      const info = await api.init(opts);
      if (!info) {
        worker.terminate();
        return undefined;
      }
      return {
        modelId: info.modelId,
        dim: info.dim,
        dtype: info.dtype,
        info,
        embed: (texts, kind) => api.embed(texts, kind),
        terminate: () => worker.terminate(),
      };
    }
    const local = await initEmbedder(opts, onProgress);
    if (!local) return undefined;
    const { embedder, info } = local;
    return {
      modelId: info.modelId,
      dim: info.dim,
      dtype: info.dtype,
      info,
      embed: (texts, kind) => embedder.embed(texts, kind),
      terminate: () => void embedder.dispose(),
    };
  } catch (e) {
    console.warn('[kb] embeddings unavailable:', (e as Error).message);
    onProgress?.({ modelId: '', status: 'error', message: (e as Error).message });
    return undefined;
  }
}
