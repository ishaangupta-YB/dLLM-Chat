// Answer verification (report §2 VERIFY, Phase 5):
//   1. every citation token is re-checked against the current canonical text
//      (stale or vanished quotes are re-aligned with alignQuote tiers, or dropped)
//   2. text the answer puts in quotation marks must be found in a cited passage
//   3. G9 claim verification, batched, on claim sentences with valid citations
//   4. abstain if fewer than 70% of claim sentences are supported or the key
//      (first) claim sentence is unsupported; one repair turn is offered first
// When G9 cannot run, claims are "unverified" (a badge), never silently passed.
import type { KbCitation, KbService, Verdict } from '../contracts';
import { g9Verify, type GateContext } from '../decide/gates';
import { splitSentences } from '../rlm/text';
import { alignQuote, type AlignTier } from './align';
import { tokensIn, TOKEN_RE, type CitationRegistry } from './registry';
import { normalizeQuote } from './normalize';

export const SUPPORT_THRESHOLD = 0.7;

/** "The documents do not say …": a statement about the search, which needs no citation. */
export const NOT_FOUND_RE = /\b(not (?:found|stated|mentioned|specified|covered|contain(?:ed)?|include[sd]?|say|mention|state|specify|cover)|no (?:information|mention|evidence|details?)|could ?n[o']t find|cannot find|unable to find|do(?:es)? ?n[o']t (?:say|mention|state|contain|include|cover|specify))\b/i;

export interface ClaimCheck {
  text: string;
  start: number;
  end: number;
  tokens: string[];
  /** false for connectives and headings, which need no support. */
  claim: boolean;
  verdict: Verdict;
  problems: string[];
}

export interface VerifyResult {
  /** Display text: [cN] renumbered to [1], [2], … ; invalid tokens removed. */
  text: string;
  citations: KbCitation[];
  claims: ClaimCheck[];
  /** Supported (or partial/unverified) claim sentences / claim sentences. */
  supportedRatio: number;
  abstain: boolean;
  /** G9 did not run (local mode, timeout, error, budget). */
  unverified: boolean;
  /** Feedback for a repair turn, or null when nothing needs fixing. */
  feedback: string | null;
  problems: string[];
  /** Tokens dropped because their quote is no longer in the document. */
  invalidTokens: string[];
}

const RANK: Verdict[] = ['supported', 'partial', 'unverified', 'unsupported', 'contradicted'];
const better = (a: Verdict, b: Verdict) => (RANK.indexOf(a) <= RANK.indexOf(b) ? a : b);

/** Sentences that make a factual claim (connectives, headings and pleasantries do not). */
export function isClaim(sentence: string): boolean {
  const s = sentence.replace(TOKEN_RE, '').replace(/^[-*>#\d.)\s]+/, '').trim();
  if (!s) return false;
  if (NOT_FOUND_RE.test(s) && !tokensIn(sentence).length) return false;
  if (/:$/.test(s) && s.split(/\s+/).length <= 8) return false;
  if (/^(based on|according to|here (?:is|are)|in summary|to summari[sz]e|overall|from the documents|i found|let me know|hope this helps)\b[^.]*[:.,]?$/i.test(s) && s.split(/\s+/).length <= 8) return false;
  const words = s.split(/\s+/).filter((w) => /\p{L}|\d/u.test(w));
  return words.length >= 4 || /\d/.test(s);
}

export interface VerifyDeps {
  service: KbService;
  registry: CitationRegistry;
  gates: GateContext;
}

/** Context chars on each side of a cited quote shown to the verifier. */
export const VERIFY_CONTEXT_CHARS = 300;

/**
 * What G9 judges a claim against: the cited words marked [[...]] inside their
 * surrounding text, under the document name and heading trail. A bare quote
 * ("| Payload | 1,450 kg |") cannot entail "the Atlas-7's payload is 1,450 kg";
 * the passage around it and the document title can. The citation itself stays
 * the exact quote; only the verifier's view is wider.
 */
export function passageInContext(
  c: { docName: string; start: number; end: number; quote: string; locator?: { headingPath?: string[] } },
  canon: string | undefined,
  context = VERIFY_CONTEXT_CHARS,
): string {
  const head = `Document: ${c.docName}${c.locator?.headingPath?.length ? ` › ${c.locator.headingPath.join(' › ')}` : ''}`;
  if (canon == null || canon.slice(c.start, c.end) !== c.quote) return `${head}\n[[${c.quote}]]`;
  let from = Math.max(0, c.start - context);
  let to = Math.min(canon.length, c.end + context);
  // Start and end on whole lines where possible, so context is not cut mid-word.
  const nl = canon.indexOf('\n', from);
  if (from > 0 && nl !== -1 && nl < c.start) from = nl + 1;
  const nr = canon.lastIndexOf('\n', to);
  if (to < canon.length && nr > c.end) to = nr;
  return `${head}\n${from > 0 ? '…' : ''}${canon.slice(from, c.start)}[[${c.quote}]]${canon.slice(c.end, to)}${to < canon.length ? '…' : ''}`;
}

/** A sentence that states a computation (operator, equals sign or a total). */
const CALC_CUE = /[×*=÷]|\d\s*[x+−-]\s*\d|\b(?:total|totals|sum|combined|in all|altogether|multiplied|times|divided)\b/i;

/** Numbers written in text: "1,008,000", "84,000", "4.2", "12" (years and percentages count too). */
export function numbersIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.replace(TOKEN_RE, ' ').matchAll(/(?<![\w.])\d{1,3}(?:,\d{3})+(?:\.\d+)?(?!\d)|(?<![\w.,])\d+(?:\.\d+)?(?![\d,]\d)/g)) {
    const n = Number(m[0].replace(/,/g, ''));
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/** n = a op b for some a, b in the pool (+ − × ÷), or n = the sum of the pool; relative tolerance 1e-6, rounding to 2 dp allowed. */
export function derivable(n: number, pool: ReadonlySet<number>): boolean {
  const xs = [...pool].slice(0, 40);
  const close = (v: number) => Math.abs(v - n) <= Math.max(1e-6 * Math.abs(n), 0.005) || Math.round(v * 100) / 100 === n;
  if (close(xs.reduce((a, b) => a + b, 0))) return true;
  for (let i = 0; i < xs.length; i++) {
    for (let j = 0; j < xs.length; j++) {
      const a = xs[i];
      const b = xs[j];
      if (i !== j && (close(a + b) || close(a - b) || (b !== 0 && close(a / b)))) return true;
      if (close(a * b)) return true;
    }
  }
  return false;
}

export async function verifyAnswer(answer: string, deps: VerifyDeps): Promise<VerifyResult> {
  const { registry, service } = deps;
  const problems: string[] = [];

  // 1. Re-check every token used against the canonical text.
  const tier = new Map<string, AlignTier>();
  const invalid = new Set<string>();
  const canon = new Map<string, string | undefined>();
  const canonText = async (docId: string) => {
    if (!canon.has(docId)) canon.set(docId, (await service.canon(docId).catch(() => undefined))?.text);
    return canon.get(docId);
  };
  for (const token of new Set(tokensIn(answer))) {
    const c = registry.get(token);
    if (!c) {
      invalid.add(token);
      problems.push(`[${token}] was never issued by cite().`);
      continue;
    }
    const text = await canonText(c.docId);
    if (text == null) {
      invalid.add(token);
      problems.push(`[${token}] points at a document that is no longer in the library.`);
      continue;
    }
    if (text.slice(c.start, c.end) === c.quote) {
      tier.set(token, c.tier);
      continue;
    }
    const al = alignQuote(text, c.quote, { hint: c.start });
    if (al.tier === 'none') {
      invalid.add(token);
      problems.push(`[${token}]: the cited passage is no longer in "${c.docName}".`);
    } else tier.set(token, al.tier === 'exact' ? 'normalized' : al.tier);
  }

  // 2. Sentences, their tokens, and quoted text.
  const sentences = splitSentences(answer);
  const claims: ClaimCheck[] = [];
  for (const s of sentences) {
    const tokens = [...new Set(tokensIn(s.text))].filter((t) => !invalid.has(t));
    const claim = isClaim(s.text);
    const check: ClaimCheck = { text: s.text, start: s.start, end: s.end, tokens, claim, verdict: claim ? 'unverified' : 'supported', problems: [] };
    if (claim && !tokens.length) {
      check.verdict = 'unsupported';
      check.problems.push('no citation');
    }
    if (claim && tokens.length) {
      for (const m of s.text.matchAll(/["“]([^"”]{12,400})["”]/g)) {
        const quoted = m[1];
        let found = false;
        for (const t of tokens) {
          const c = registry.get(t)!;
          if (normalizeQuote(c.quote).includes(normalizeQuote(quoted))) {
            found = true;
            break;
          }
          const text = await canonText(c.docId);
          // The quote must be in the cited document, near the cited passage.
          if (text) {
            const win = text.slice(Math.max(0, c.start - 2000), Math.min(text.length, c.end + 2000));
            if (alignQuote(win, quoted).tier !== 'none') {
              found = true;
              break;
            }
          }
        }
        if (!found) {
          check.verdict = 'unsupported';
          check.problems.push(`quoted text not found in the cited passage: "${quoted.slice(0, 80)}"`);
        }
      }
    }
    claims.push(check);
  }

  // 3. G9 on the claims that still stand.
  const toCheck = claims.filter((c) => c.claim && c.tokens.length && c.verdict === 'unverified');
  let unverified = false;
  if (toCheck.length) {
    const ids = new Map<string, string>();
    const g = await g9Verify(
      deps.gates,
      toCheck.slice(0, 32).map((c) => ({
        claim: c.text.replace(TOKEN_RE, '').trim(),
        passages: c.tokens.map((t) => {
          if (!ids.has(t)) ids.set(t, `P${ids.size + 1}`);
          const r = registry.get(t)!;
          return { id: ids.get(t)!, docId: r.docId, text: passageInContext(r, canon.get(r.docId)) };
        }),
      })),
    );
    unverified = g.engine === 'local';
    toCheck.slice(0, 32).forEach((c, i) => {
      c.verdict = g.value.verdicts[i] ?? 'unverified';
      if (c.verdict === 'unsupported' || c.verdict === 'contradicted') c.problems.push(`G9: ${c.verdict}`);
    });
  }

  // 3b. Derived numbers: an uncited sentence whose numbers all follow by one
  // arithmetic step (or a sum) from numbers in this answer's supported
  // citations is supported as a computation ("12 × 84,000 USD = 1,008,000 USD").
  const pool = new Set<number>();
  for (const c of claims) {
    if (c.verdict !== 'supported' && c.verdict !== 'partial') continue;
    for (const t of c.tokens) for (const n of numbersIn(registry.get(t)?.quote ?? '')) pool.add(n);
  }
  if (pool.size) {
    for (const c of claims) {
      if (!c.claim || c.tokens.length || c.verdict !== 'unsupported') continue;
      // Only sentences that show their calculation, with the cited operands
      // written in the sentence itself: "12 × 84,000 USD = 1,008,000 USD".
      // Otherwise a few cited figures would "derive" almost any small number.
      if (!CALC_CUE.test(c.text.replace(TOKEN_RE, ' '))) continue;
      const nums = numbersIn(c.text);
      const operands = new Set(nums.filter((n) => pool.has(n)));
      if (operands.size >= 2 && nums.some((n) => !pool.has(n)) && nums.every((n) => operands.has(n) || derivable(n, operands))) {
        c.verdict = 'supported';
        c.problems = ['computed from cited figures'];
      }
    }
  }

  // 4. Abstain policy.
  const claimSentences = claims.filter((c) => c.claim);
  const ok = claimSentences.filter((c) => c.verdict === 'supported' || c.verdict === 'partial' || c.verdict === 'unverified');
  const supportedRatio = claimSentences.length ? ok.length / claimSentences.length : 1;
  const key = claimSentences[0];
  const keyBad = !!key && (key.verdict === 'unsupported' || key.verdict === 'contradicted');
  const abstain = claimSentences.length === 0 ? !answer.trim() : supportedRatio < SUPPORT_THRESHOLD || keyBad;

  const bad = claims.filter((c) => c.verdict === 'unsupported' || c.verdict === 'contradicted');
  const feedback =
    bad.length || invalid.size
      ? [
          ...bad.map((c) => `Not supported by its citations: ${JSON.stringify(c.text.replace(TOKEN_RE, '').trim())}${c.problems.length ? ` (${c.problems.join('; ')})` : ''}`),
          ...problems,
        ].join('\n')
      : null;

  // Citation verdicts: the best verdict among the claims that cite each token.
  const verdictOf = new Map<string, Verdict>();
  for (const c of claims) for (const t of c.tokens) verdictOf.set(t, verdictOf.has(t) ? better(verdictOf.get(t)!, c.verdict) : c.verdict);
  const cleaned = answer.replace(TOKEN_RE, (m, list: string) => {
    const keep = list.split(',').map((t) => t.trim()).filter((t) => !invalid.has(t));
    return keep.length ? `[${keep.join(', ')}]` : '';
  });
  const { text, citations } = registry.renumber(cleaned, (t) => verdictOf.get(t) ?? 'unverified', (t) => tier.get(t) ?? registry.get(t)?.tier ?? 'none');
  return { text, citations, claims, supportedRatio, abstain, unverified, feedback, problems, invalidTokens: [...invalid] };
}

/** Remove the sentences verification rejected (used after the repair turn). */
export function dropUnsupported(answer: string, claims: readonly ClaimCheck[]): string {
  let out = answer;
  for (const c of [...claims].sort((a, b) => b.start - a.start)) {
    if (c.verdict === 'unsupported' || c.verdict === 'contradicted') out = out.slice(0, c.start) + out.slice(c.end);
  }
  return out.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
