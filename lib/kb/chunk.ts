// Chunking for search: pack whole blocks under the same section until about
// `targetWords`, and window very long blocks at sentence or word boundaries.
// Every chunk is a span into the canonical text, so hits are citable as-is.
import type { CanonDoc, Chunk } from './types';

/** Bumped when chunk boundaries change; stored BM25 shards built with another version are rebuilt. */
export const CHUNKER_VERSION = 1;

export interface ChunkOptions {
  /** Aim for this many words per chunk. */
  targetWords?: number;
  /** Never exceed this many words (long blocks are windowed). */
  maxWords?: number;
}

const WORD = /\S+/g;

function countWords(text: string): number {
  return text.match(WORD)?.length ?? 0;
}

const sameSection = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function chunkDoc(doc: CanonDoc, opts: ChunkOptions = {}): Chunk[] {
  const target = Math.max(20, opts.targetWords ?? 200);
  const max = Math.max(target, opts.maxWords ?? Math.round(target * 1.6));
  const chunks: Chunk[] = [];
  const push = (start: number, end: number, blockFrom: number, blockTo: number, headingPath: string[]) => {
    // Trim whitespace at the edges so spans start and end on text.
    while (start < end && /\s/.test(doc.text[start])) start++;
    while (end > start && /\s/.test(doc.text[end - 1])) end--;
    if (end > start) chunks.push({ id: `${doc.docId}:c${chunks.length}`, docId: doc.docId, start, end, blockFrom, blockTo, headingPath });
  };

  let group: { from: number; to: number; words: number } | null = null;
  const flush = () => {
    if (!group) return;
    const from = doc.blocks[group.from];
    const to = doc.blocks[group.to];
    push(from.start, to.end, group.from, group.to, from.headingPath);
    group = null;
  };

  for (const block of doc.blocks) {
    const words = countWords(block.text);
    if (words > max) {
      flush();
      for (const [s, e] of windowBlock(block.text, target, max)) {
        push(block.start + s, block.start + e, block.index, block.index, block.headingPath);
      }
      continue;
    }
    const prev = group ? doc.blocks[group.to] : null;
    const newSection = prev != null && (!sameSection(prev.headingPath, block.headingPath) || block.kind === 'heading');
    const newPage = prev != null && prev.page != null && block.page != null && prev.page !== block.page && group!.words >= target / 2;
    if (group && (newSection || newPage || group.words + words > max || group.words >= target)) flush();
    if (!group) group = { from: block.index, to: block.index, words };
    else {
      group.to = block.index;
      group.words += words;
    }
  }
  flush();
  return chunks;
}

/**
 * Split one long text into windows of about `target` words (never more than
 * `max`), ending at a sentence boundary when one is near. Returns [start, end) pairs.
 */
export function windowBlock(text: string, target: number, max: number): [number, number][] {
  const words: [number, number][] = [];
  for (const m of text.matchAll(WORD)) words.push([m.index!, m.index! + m[0].length]);
  const out: [number, number][] = [];
  let i = 0;
  while (i < words.length) {
    let j = Math.min(words.length, i + target);
    // Look a little further (up to max) for a sentence end, otherwise a little back.
    const limit = Math.min(words.length, i + max);
    let cut = -1;
    for (let k = j; k <= limit; k++) {
      if (k - 1 >= i && /[.!?。！？]["')\]]?$/.test(text.slice(words[k - 1][0], words[k - 1][1]))) {
        cut = k;
        break;
      }
    }
    if (cut < 0) {
      for (let k = j - 1; k > i + Math.floor(target / 2); k--) {
        if (/[.!?。！？]["')\]]?$/.test(text.slice(words[k - 1][0], words[k - 1][1]))) {
          cut = k;
          break;
        }
      }
    }
    j = cut > i ? cut : j;
    out.push([words[i][0], words[j - 1][1]]);
    i = j;
  }
  return out;
}
