// Deterministic, dependency-free embedder: hashed bag of word unigrams and
// bigrams (signed feature hashing), L2-normalised. Lexical, not semantic, but
// stable across runs and platforms, so tests and benchmarks can exercise the
// vector path without downloading a model.
import { tokenize } from '../index/tokenize';
import type { Embedder, EmbedKind } from './types';

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function hashEmbed(text: string, dim: number): Float32Array {
  const v = new Float32Array(dim);
  const toks = tokenize(text);
  const add = (feature: string, w: number) => {
    const h = fnv1a(feature);
    v[h % dim] += h & 0x80000000 ? -w : w;
  };
  toks.forEach((t, i) => {
    add(t, 1);
    if (i + 1 < toks.length) add(`${t} ${toks[i + 1]}`, 0.5);
  });
  let n = 0;
  for (let i = 0; i < dim; i++) n += v[i] * v[i];
  if (n > 0) {
    const inv = 1 / Math.sqrt(n);
    for (let i = 0; i < dim; i++) v[i] *= inv;
  }
  return v;
}

export function createHashEmbedder(opts: { dim?: number; modelId?: string; delayMs?: number } = {}): Embedder & { calls: { texts: number; kind: EmbedKind }[] } {
  const dim = opts.dim ?? 256;
  const calls: { texts: number; kind: EmbedKind }[] = [];
  return {
    modelId: opts.modelId ?? `hash-v1-${dim}`,
    dim,
    dtype: 'fp32',
    calls,
    async embed(texts, kind) {
      calls.push({ texts: texts.length, kind });
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      return texts.map((t) => hashEmbed(t, dim));
    },
  };
}
