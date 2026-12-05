// Exact-offset pattern search over canonical texts. Patterns come from the
// model, so they are validated first: no backreferences, no nested
// quantifiers (the usual catastrophic-backtracking shapes), bounded length.
// This is a first line of defence; the KB worker's terminate() is the hard stop.
import type { DocId, Hit } from '../types';

export interface GrepOptions {
  /** Treat the pattern as plain text. Default false. */
  literal?: boolean;
  /** Case-insensitive. Default true. */
  ignoreCase?: boolean;
  /** Characters of context on each side. Default 80. */
  window?: number;
  /** Maximum hits overall. Default 50. */
  limit?: number;
  /** Maximum hits per document. Default 20. */
  perDocLimit?: number;
  /** Stop scanning after this many ms (checked between matches and documents). */
  timeBudgetMs?: number;
  /** Clock for tests. */
  now?: () => number;
}

export interface GrepHit extends Hit {
  match: string;
  before: string;
  after: string;
}

export interface GrepResult {
  hits: GrepHit[];
  /** True when a limit or the time budget stopped the scan early. */
  truncated: boolean;
  scannedDocs: number;
}

export const MAX_PATTERN_LENGTH = 256;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Returns an error message for patterns we refuse to run, or null. */
export function unsafePatternReason(pattern: string): string | null {
  if (!pattern) return 'Pattern is empty.';
  if (pattern.length > MAX_PATTERN_LENGTH) return `Pattern is longer than ${MAX_PATTERN_LENGTH} characters.`;
  if (/\\[1-9]|\\k</.test(pattern)) return 'Backreferences are not supported.';
  // A group that contains a quantifier and is itself quantified: (a+)+, (\w*x)*, (a|b+){2,}.
  if (/\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,?\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,?\d*\})/.test(pattern)) {
    return 'Nested quantifiers are not supported; simplify the pattern.';
  }
  return null;
}

export function compileGrep(pattern: string, opts: Pick<GrepOptions, 'literal' | 'ignoreCase'> = {}): RegExp | { error: string } {
  const source = opts.literal ? escapeRegExp(pattern) : pattern;
  if (!opts.literal) {
    const reason = unsafePatternReason(pattern);
    if (reason) return { error: reason };
  } else if (!pattern) {
    return { error: 'Pattern is empty.' };
  }
  try {
    return new RegExp(source, `gu${opts.ignoreCase === false ? '' : 'i'}`);
  } catch (e) {
    return { error: `Invalid pattern: ${(e as Error).message}` };
  }
}

export function grep(
  docs: Iterable<{ docId: DocId; text: string }>,
  pattern: string,
  opts: GrepOptions = {},
): GrepResult | { error: string } {
  const re = compileGrep(pattern, opts);
  if (!(re instanceof RegExp)) return re;
  const window = Math.max(0, Math.min(1000, opts.window ?? 80));
  const limit = Math.max(1, opts.limit ?? 50);
  const perDoc = Math.max(1, opts.perDocLimit ?? 20);
  const now = opts.now ?? Date.now;
  const deadline = opts.timeBudgetMs != null ? now() + opts.timeBudgetMs : Infinity;
  const hits: GrepHit[] = [];
  let truncated = false;
  let scannedDocs = 0;

  outer: for (const { docId, text } of docs) {
    if (now() > deadline) {
      truncated = true;
      break;
    }
    scannedDocs++;
    re.lastIndex = 0;
    let inDoc = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const start = m.index;
      const end = start + m[0].length;
      hits.push({
        docId,
        start,
        end,
        score: 1,
        match: m[0],
        before: text.slice(Math.max(0, start - window), start),
        after: text.slice(end, end + window),
      });
      if (hits.length >= limit) {
        truncated = true;
        break outer;
      }
      if (++inDoc >= perDoc) {
        truncated = true;
        break;
      }
      if ((hits.length & 63) === 0 && now() > deadline) {
        truncated = true;
        break outer;
      }
    }
  }
  return { hits, truncated, scannedDocs };
}
