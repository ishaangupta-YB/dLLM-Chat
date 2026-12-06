// Disk cache around a KB Embedder for evaluation runs (Node only).
//
// Benchmark corpora are embedded once per (model, dtype, kind, text): records
// are appended to `<dir>/<model>-<dtype>.bin` as [sha1(kind \0 text): 20 bytes]
// [dim float32 little-endian] and loaded into memory on start. Vectors are
// bit-identical to what the wrapped embedder returned, so a cached run ranks
// exactly like an uncached one. Calls into the wrapped embedder are serialised
// (onnxruntime sessions are not re-entrant across overlapping runs).
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Embedder } from '@/lib/kb/embed/types';

const KEY_BYTES = 20;

export interface CachedEmbedder extends Embedder {
  stats(): { hits: number; misses: number; size: number };
}

export function cachedEmbedder(inner: Embedder, dir: string): CachedEmbedder {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${inner.modelId.replace(/[^a-z0-9.-]+/gi, '_')}-${inner.dtype ?? 'default'}-${inner.dim}.bin`);
  const recBytes = KEY_BYTES + inner.dim * 4;
  const cache = new Map<string, Float32Array>();
  if (existsSync(file)) {
    const buf = readFileSync(file);
    const whole = buf.length - (buf.length % recBytes); // ignore a torn tail from an interrupted run
    for (let off = 0; off < whole; off += recBytes) {
      const key = buf.subarray(off, off + KEY_BYTES).toString('hex');
      const vec = new Float32Array(inner.dim);
      const view = new DataView(buf.buffer, buf.byteOffset + off + KEY_BYTES, inner.dim * 4);
      for (let i = 0; i < inner.dim; i++) vec[i] = view.getFloat32(i * 4, true);
      cache.set(key, vec);
    }
  }
  let hits = 0;
  let misses = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const keyOf = (kind: string, text: string) => createHash('sha1').update(kind).update('\0').update(text).digest();

  async function embed(texts: string[], kind: 'query' | 'document'): Promise<Float32Array[]> {
    const keys = texts.map((t) => keyOf(kind, t));
    const out: (Float32Array | undefined)[] = keys.map((k) => cache.get(k.toString('hex')));
    const missing = out.flatMap((v, i) => (v ? [] : [i]));
    hits += texts.length - missing.length;
    if (missing.length) {
      misses += missing.length;
      const run = queue.then(() => inner.embed(missing.map((i) => texts[i]), kind));
      queue = run.catch(() => undefined);
      const vecs = await run;
      const rec = Buffer.alloc(recBytes * missing.length);
      missing.forEach((idx, j) => {
        const v = vecs[j];
        out[idx] = v;
        cache.set(keys[idx].toString('hex'), v);
        keys[idx].copy(rec, j * recBytes);
        for (let i = 0; i < inner.dim; i++) rec.writeFloatLE(v[i], j * recBytes + KEY_BYTES + i * 4);
      });
      appendFileSync(file, rec);
    }
    return out as Float32Array[];
  }

  return {
    modelId: inner.modelId,
    dim: inner.dim,
    ...(inner.dtype ? { dtype: inner.dtype } : {}),
    embed,
    stats: () => ({ hits, misses, size: cache.size }),
  };
}
