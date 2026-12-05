// Reciprocal rank fusion: merge ranked lists (BM25, vectors, grep) without
// comparing their scores. score(d) = Σ 1 / (k + rank_i(d)), rank starting at 1.
import type { Hit } from '../types';
import { compareHits } from './bm25';

export const RRF_K = 60;

const spanKey = (h: Hit) => `${h.docId}\u0000${h.start}\u0000${h.end}`;

/** Fuse ranked lists of hits that share span identity. Returns the top `limit`, best first. */
export function reciprocalRankFusion<T extends Hit>(lists: readonly (readonly T[])[], opts: { k?: number; limit?: number } = {}): T[] {
  const k = opts.k ?? RRF_K;
  const fused = new Map<string, T>();
  for (const list of lists) {
    list.forEach((hit, i) => {
      const key = spanKey(hit);
      const add = 1 / (k + i + 1);
      const prev = fused.get(key);
      fused.set(key, prev ? { ...prev, score: prev.score + add } : { ...hit, score: add });
    });
  }
  const out = [...fused.values()].sort(compareHits);
  return opts.limit != null ? out.slice(0, opts.limit) : out;
}
