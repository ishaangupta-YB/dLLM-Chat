// Find where a quoted passage lives in a document's canonical text, so a
// citation always points at real text. Tiers, in order:
//   exact      the quote occurs verbatim
//   normalized it occurs after matching-only normalisation (case, quotes,
//              dashes, ligatures, hyphenation, whitespace)
//   fuzzy      an approximate substring match (edit distance) at or above the
//              threshold, and every number, negation and capitalised name in
//              the quote also appears in the matched text
// Otherwise the quote is not found and the citation must not be shown as verified.
import { normalizeForMatch, normalizeQuote, toSourceRange, type NormalizedText } from './normalize';

export type AlignTier = 'exact' | 'normalized' | 'fuzzy' | 'none';

export interface AlignResult {
  tier: AlignTier;
  /** Offsets in the canonical text (−1 when not found). */
  start: number;
  end: number;
  /** 1 for exact/normalized; 1 − editDistance / quoteLength for fuzzy. */
  score: number;
  /** For fuzzy misses that passed the threshold but failed the critical-token check. */
  reason?: string;
}

export interface AlignOptions {
  /** Prefer occurrences near this offset (e.g. the span the model cited). */
  hint?: number;
  /** Minimum fuzzy similarity. Default 0.92. */
  threshold?: number;
  /** Longest quote we try to align fuzzily (characters, normalised). Default 2000. */
  maxFuzzyLength?: number;
  /** Reuse a normalisation of the text across many quotes. */
  normalized?: NormalizedText;
}

const NONE: AlignResult = { tier: 'none', start: -1, end: -1, score: 0 };

const NEGATIONS = new Set(['not', 'no', 'never', 'none', 'nor', 'without', 'cannot', "can't", "won't", "isn't", "aren't", "wasn't", "weren't", "doesn't", "don't", "didn't", "n't"]);

function allIndexes(haystack: string, needle: string, cap = 200): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let i = haystack.indexOf(needle);
  while (i >= 0 && out.length < cap) {
    out.push(i);
    i = haystack.indexOf(needle, i + 1);
  }
  return out;
}

function nearest(positions: number[], hint: number | undefined): number {
  if (!positions.length) return -1;
  if (hint == null) return positions[0];
  return positions.reduce((best, p) => (Math.abs(p - hint) < Math.abs(best - hint) ? p : best), positions[0]);
}

/** Numbers, negations and mid-sentence capitalised words from the original quote. */
export function criticalTokens(quote: string, opts: { names?: boolean } = {}): string[] {
  const out = new Set<string>();
  for (const m of quote.matchAll(/\d+(?:[.,:/-]\d+)*%?/g)) out.add(m[0]);
  let first = true;
  for (const m of quote.matchAll(/[\p{L}\p{N}'’]+/gu)) {
    const w = m[0];
    const lower = w.toLowerCase().replace(/’/g, "'");
    if (NEGATIONS.has(lower) || lower.endsWith("n't")) out.add(lower);
    // Capitalised and not sentence-initial: likely a name.
    const prev = quote.slice(0, m.index).trimEnd();
    if (opts.names !== false && !first && /^\p{Lu}/u.test(w) && w.length > 1 && !/[.!?:]$/.test(prev)) out.add(lower);
    first = false;
  }
  return [...out].map((t) => normalizeQuote(t)).filter(Boolean);
}

function hasToken(text: string, token: string): boolean {
  if (/^\d/.test(token)) {
    // Numbers must not be part of a longer number: "12" must not match "120".
    const re = new RegExp(`(^|[^\\d.,])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\d]|[.,](?!\\d))`);
    return re.test(text);
  }
  return new RegExp(`(^|[^\\p{L}\\p{N}])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(text);
}

/**
 * Best approximate occurrence of `needle` inside `hay[from, to)` (Sellers'
 * algorithm: free start and end in the haystack). Returns positions in `hay`.
 */
export function fuzzyFind(hay: string, needle: string, from = 0, to = hay.length): { start: number; end: number; distance: number } | null {
  const m = needle.length;
  if (!m || to <= from) return null;
  let prev = new Int32Array(m + 1);
  let cur = new Int32Array(m + 1);
  let prevStart = new Int32Array(m + 1);
  let curStart = new Int32Array(m + 1);
  for (let i = 0; i <= m; i++) {
    prev[i] = i;
    prevStart[i] = from;
  }
  let best: { start: number; end: number; distance: number } | null = null;
  for (let j = from + 1; j <= to; j++) {
    const c = hay.charCodeAt(j - 1);
    cur[0] = 0;
    curStart[0] = j;
    for (let i = 1; i <= m; i++) {
      let v = prev[i - 1] + (needle.charCodeAt(i - 1) === c ? 0 : 1);
      let s = prevStart[i - 1];
      if (prev[i] + 1 < v) {
        v = prev[i] + 1;
        s = prevStart[i];
      }
      if (cur[i - 1] + 1 < v) {
        v = cur[i - 1] + 1;
        s = curStart[i - 1];
      }
      cur[i] = v;
      curStart[i] = s;
    }
    if (!best || cur[m] < best.distance) best = { start: curStart[m], end: j, distance: cur[m] };
    [prev, cur] = [cur, prev];
    [prevStart, curStart] = [curStart, prevStart];
  }
  return best;
}

/** Candidate windows around occurrences of the quote's rarest words. */
function candidateWindows(hay: string, needle: string, normHint: number | undefined): [number, number][] {
  const pad = Math.ceil(needle.length * 0.5) + 32;
  const windows: [number, number][] = [];
  if (normHint != null) windows.push([normHint - pad, normHint + needle.length + pad]);
  const words = [...new Set(needle.split(' ').filter((w) => w.length >= 4))];
  const ranked = words
    .map((w) => ({ w, at: allIndexes(hay, w, 50) }))
    .filter((x) => x.at.length > 0)
    .sort((a, b) => a.at.length - b.at.length)
    .slice(0, 3);
  for (const { w, at } of ranked) {
    const offset = needle.indexOf(w);
    for (const p of at.slice(0, 20)) windows.push([p - offset - pad, p - offset + needle.length + pad]);
  }
  if (!windows.length && hay.length <= needle.length * 8) windows.push([0, hay.length]);
  // Clamp and merge overlapping windows.
  const clamped = windows
    .map(([a, b]) => [Math.max(0, a), Math.min(hay.length, b)] as [number, number])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const w of clamped) {
    const last = merged[merged.length - 1];
    if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
    else merged.push([...w]);
  }
  return merged.slice(0, 24);
}

/** Locate `quote` in `text` (a document's canonical text). */
export function alignQuote(text: string, quote: string, opts: AlignOptions = {}): AlignResult {
  const q = quote.normalize('NFC').trim();
  if (!q || !text) return NONE;

  // 1. Exact.
  const exact = nearest(allIndexes(text, q), opts.hint);
  if (exact >= 0) return { tier: 'exact', start: exact, end: exact + q.length, score: 1 };

  // 2. Normalised.
  const norm = opts.normalized ?? normalizeForMatch(text);
  const nq = normalizeQuote(q);
  if (!nq) return NONE;
  const normHint = opts.hint != null ? nearestNormIndex(norm, opts.hint) : undefined;
  const at = nearest(allIndexes(norm.text, nq), normHint);
  if (at >= 0) {
    const [start, end] = toSourceRange(norm, at, at + nq.length);
    return { tier: 'normalized', start, end, score: 1 };
  }

  // 3. Fuzzy.
  if (nq.length > (opts.maxFuzzyLength ?? 2000) || nq.length < 12) return NONE;
  const threshold = opts.threshold ?? 0.92;
  let best: { start: number; end: number; distance: number } | null = null;
  for (const [a, b] of candidateWindows(norm.text, nq, normHint)) {
    const found = fuzzyFind(norm.text, nq, a, b);
    if (found && (!best || found.distance < best.distance)) best = found;
    if (best?.distance === 0) break;
  }
  if (!best) return NONE;
  const score = 1 - best.distance / nq.length;
  if (score < threshold) return NONE;
  const matched = norm.text.slice(best.start, best.end);
  const [start, end] = toSourceRange(norm, best.start, best.end);
  // Both directions: the quote must not add, drop or change a number or negation.
  const missing = criticalTokens(q).filter((t) => !hasToken(matched, t));
  if (missing.length) return { ...NONE, score, reason: `Quoted ${missing.map((m) => `"${m}"`).join(', ')} not in the source.` };
  const dropped = criticalTokens(text.slice(start, end), { names: false }).filter((t) => !hasToken(nq, t));
  if (dropped.length) return { ...NONE, score, reason: `The source says ${dropped.map((m) => `"${m}"`).join(', ')}, which the quote leaves out.` };
  return { tier: 'fuzzy', start, end, score };
}

/** Index in the normalised text whose source start is closest to `offset`. */
function nearestNormIndex(norm: NormalizedText, offset: number): number {
  let lo = 0;
  let hi = norm.srcStart.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (norm.srcStart[mid] < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
