// Citation registry: cite() issues tokens [cN] for verified spans; submit()
// may only use issued tokens; the final answer renumbers them [1], [2], ...
// in order of first appearance. Dedup by (docId, start, end). quoteHash is
// FNV-1a of the quote, used to detect stale citations after re-ingestion.
import type { KbCitation, Locator } from '../contracts';
import type { AlignTier } from './align';
import { fnv1a } from '../rlm/hash';

export const quoteHash = (quote: string): string => fnv1a(quote);

export interface IssuedCitation {
  token: string;
  docId: string;
  docName: string;
  start: number;
  end: number;
  quote: string;
  quoteHash: string;
  locator: Locator;
  tier: AlignTier;
  /** Agent that issued it (root '0', children '0.1', ...). */
  agent: string;
  turn: number;
}

/** Matches [c3], [c3, c5], [c3][c4]. */
export const TOKEN_RE = /\[(c\d+(?:\s*,\s*c\d+)*)\]/g;

export function tokensIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(TOKEN_RE)) for (const t of m[1].split(',')) out.push(t.trim());
  return out;
}

export class CitationRegistry {
  private byToken = new Map<string, IssuedCitation>();
  private byKey = new Map<string, string>();

  issue(c: Omit<IssuedCitation, 'token' | 'quoteHash'>): IssuedCitation {
    const key = `${c.docId}:${c.start}:${c.end}`;
    const known = this.byKey.get(key);
    if (known) return this.byToken.get(known)!;
    const token = `c${this.byToken.size + 1}`;
    const issued: IssuedCitation = { ...c, token, quoteHash: quoteHash(c.quote) };
    this.byToken.set(token, issued);
    this.byKey.set(key, token);
    return issued;
  }

  get(token: string): IssuedCitation | undefined {
    return this.byToken.get(token.replace(/^\[|\]$/g, ''));
  }

  has(token: string): boolean {
    return this.get(token) !== undefined;
  }

  get size(): number {
    return this.byToken.size;
  }

  all(): IssuedCitation[] {
    return [...this.byToken.values()];
  }

  /** Tokens used in `text` that were never issued. */
  unknownTokens(text: string, extra: readonly string[] = []): string[] {
    return [...new Set([...tokensIn(text), ...extra.map((t) => t.replace(/^\[|\]$/g, ''))])].filter((t) => !this.has(t));
  }

  /**
   * Renumber tokens by first appearance: returns the display text with [n]
   * markers and the ordered citations (verdict filled in by verify.ts).
   */
  renumber(text: string, verdictOf: (token: string) => KbCitation['verdict'] = () => 'unverified', tierOf?: (token: string) => AlignTier): { text: string; citations: KbCitation[] } {
    const order = new Map<string, number>();
    const citations: KbCitation[] = [];
    for (const token of tokensIn(text)) {
      if (order.has(token) || !this.has(token)) continue;
      const c = this.get(token)!;
      const n = order.size + 1;
      order.set(token, n);
      citations.push({
        n,
        docId: c.docId,
        docName: c.docName,
        start: c.start,
        end: c.end,
        quote: c.quote,
        quoteHash: c.quoteHash,
        locator: c.locator,
        tier: tierOf?.(token) ?? c.tier,
        verdict: verdictOf(token),
        ...(c.locator.bboxes ? { bboxes: c.locator.bboxes } : {}),
      });
    }
    // Display markers are bare "[n]", so a "[2]" the answer already had in its
    // prose (a step number, a reference) would read as citation 2. Escape it
    // first; markdown still shows "[2]". Code spans and fences are left alone.
    const prose = text
      .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
      .map((piece, i) => (i % 2 === 1 ? piece : piece.replace(/(?<!\\)\[(\d+(?:\s*,\s*\d+)*)\](?![(:])/g, '\\[$1\\]')))
      .join('');
    const out = prose.replace(TOKEN_RE, (_m, list: string) => {
      const nums = [...new Set(list.split(',').map((t) => order.get(t.trim())).filter((n): n is number => n != null))];
      return nums.map((n) => `[${n}]`).join('');
    });
    return { text: out, citations };
  }
}
