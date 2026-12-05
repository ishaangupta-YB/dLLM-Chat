// Embed worker: hosts transformers.js so inference never blocks KB queries.
// Created by connectEmbedWorker() (lib/kb/embed/client.ts), usually from
// inside the KB worker. API (Comlink): init → info | null, embed, progress.
import * as Comlink from 'comlink';
import { initEmbedder, type EmbedInitOptions } from './init';
import type { TransformersEmbedder } from './transformers-embedder';
import type { EmbedderInfo, EmbedKind, EmbedLoadProgress } from './types';

export interface EmbedWorkerApi {
  /** Detect capabilities, pick a model, load and warm it up. null = embeddings off on this device. */
  init(opts?: EmbedInitOptions): Promise<EmbedderInfo | null>;
  embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]>;
  /** Pass a Comlink.proxy(callback), or null to stop. */
  setProgressListener(cb: ((p: EmbedLoadProgress) => void) | null): void;
  dispose(): Promise<void>;
}

let ready: Promise<{ embedder: TransformersEmbedder; info: EmbedderInfo } | null> | null = null;
let listener: ((p: EmbedLoadProgress) => void) | null = null;

const api: EmbedWorkerApi = {
  async init(opts) {
    if (!ready) {
      ready = initEmbedder(opts, (p) => listener?.(p));
      ready.catch(() => (ready = null));
    }
    return (await ready)?.info ?? null;
  },
  async embed(texts, kind) {
    const r = ready && (await ready);
    if (!r) throw new Error('Embedder is not initialised');
    const out = await r.embedder.embed(texts, kind);
    return Comlink.transfer(
      out,
      out.map((v) => v.buffer as ArrayBuffer),
    );
  },
  setProgressListener(cb) {
    listener = cb;
  },
  async dispose() {
    const r = ready && (await ready);
    ready = null;
    await r?.embedder.dispose();
  },
};

Comlink.expose(api);
