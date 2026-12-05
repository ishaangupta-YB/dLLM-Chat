// Matching-only normalisation with an offset map back to the source text.
// Used to find a model-supplied quote in a document even when quotes, dashes,
// ligatures, line-break hyphenation, whitespace or case differ. The canonical
// text itself is never changed; offsets map back to it exactly.

const LIGATURES: Record<string, string> = {
  'ﬀ': 'ff',
  'ﬁ': 'fi',
  'ﬂ': 'fl',
  'ﬃ': 'ffi',
  'ﬄ': 'ffl',
  'ﬅ': 'st',
  'ﬆ': 'st',
  'Ĳ': 'ij',
  'ĳ': 'ij',
  'Œ': 'oe',
  'œ': 'oe',
};

const SINGLE_QUOTES = /[‘’‚‛′`´]/;
const DOUBLE_QUOTES = /[“”„‟″«»]/;
const DASHES = /[‐‑‒–—―−﹘﹣－]/;
const DROP = /[­​‌‍⁠﻿]/;
const SPACE = /\s/;
const HYPHEN = /[-‐‑]/;
const LETTER = /\p{L}/u;
const LOWER = /\p{Ll}/u;

export interface NormalizedText {
  text: string;
  /** srcStart[i] / srcEnd[i]: source range [start, end) that produced output char i. */
  srcStart: Int32Array;
  srcEnd: Int32Array;
}

function mapChar(ch: string): string {
  if (LIGATURES[ch]) return LIGATURES[ch];
  if (SINGLE_QUOTES.test(ch)) return "'";
  if (DOUBLE_QUOTES.test(ch)) return '"';
  if (DASHES.test(ch)) return '-';
  if (ch === '…') return '...';
  return ch;
}

/**
 * Normalise for matching: NFC per character, lowercase, unify quotes and
 * dashes, expand ligatures, drop soft hyphens and zero-width characters, join
 * words hyphenated across a line break, and collapse whitespace to one space
 * (trimmed at both ends).
 */
export function normalizeForMatch(source: string): NormalizedText {
  const out: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const emit = (s: string, from: number, to: number) => {
    for (const c of s) {
      out.push(c);
      starts.push(from);
      ends.push(to);
    }
  };

  let i = 0;
  let pendingSpace = -1;
  while (i < source.length) {
    const cp = source.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const width = ch.length;

    if (DROP.test(ch)) {
      i += width;
      continue;
    }
    // "exam-\n  ple" → "example" (letter, hyphen, line break, lowercase letter).
    if (HYPHEN.test(ch) && i > 0 && LETTER.test(source[i - 1])) {
      let j = i + 1;
      while (j < source.length && (source[j] === ' ' || source[j] === '\t')) j++;
      if (source[j] === '\n') {
        j++;
        while (j < source.length && SPACE.test(source[j])) j++;
        if (j < source.length && LOWER.test(source[j])) {
          i = j;
          continue;
        }
      }
    }
    if (SPACE.test(ch)) {
      if (pendingSpace < 0) pendingSpace = i;
      i += width;
      continue;
    }
    if (pendingSpace >= 0) {
      if (out.length) emit(' ', pendingSpace, i);
      pendingSpace = -1;
    }
    emit(mapChar(ch.normalize('NFC')).toLowerCase(), i, i + width);
    i += width;
  }
  return { text: out.join(''), srcStart: Int32Array.from(starts), srcEnd: Int32Array.from(ends) };
}

/** Map a range of the normalised text back to the source. */
export function toSourceRange(norm: NormalizedText, start: number, end: number): [number, number] {
  if (end <= start) return [norm.srcStart[start] ?? 0, norm.srcStart[start] ?? 0];
  return [norm.srcStart[start], norm.srcEnd[end - 1]];
}

/** Normalise a short string with the same rules (no map). */
export function normalizeQuote(quote: string): string {
  return normalizeForMatch(quote).text;
}
