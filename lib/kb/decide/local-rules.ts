// Deterministic local rules for the decision gates (report §3). G4, G10, G14
// and G15 are local-only; every other gate falls back to these on timeout,
// error, an exhausted decision budget, or in local-only egress mode.
import type { BudgetUsage, DocSummary, KbBudgets, PageRoute } from '../contracts';
import { localPolicy, type PolicyChoice } from '../guard/policy';
import { detectInjection } from '../guard/injection';
import { Bm25Index } from '../index/bm25';
import { STOPWORDS, tokenize } from '../index/tokenize';
import { splitSentences } from '../rlm/text';
import type { ReasoningEffort } from '@/lib/types';

export type Route = 'kb' | 'general' | 'clarify' | 'refuse';
export type Complexity = 'single_fact' | 'multi_hop' | 'aggregate' | 'summarise';
export type Strategy = 'bm25' | 'semantic' | 'hybrid' | 'read_full' | 'grep_exact' | 'rlm_scan';
export type Sufficiency = 'sufficient' | 'partial' | 'none';
export type NextAction = 'answer' | 'retrieve_more' | 'widen_scope' | 'ask_user' | 'abstain';

// ---- G0 ---------------------------------------------------------------------
export function g0Local(question: string): { policy: PolicyChoice; p: number; reason: string } {
  const r = localPolicy(question);
  return { policy: r.choice, p: r.p, reason: r.reason };
}

// ---- G1 ---------------------------------------------------------------------
export function localComplexity(question: string): Complexity {
  const q = question.toLowerCase();
  if (/\b(how many|count|number of|list (?:all|every)|all the|every|each|total|which (?:of the )?(?:documents|files|suppliers|people|items))\b/.test(q)) return 'aggregate';
  if (/\b(summari[sz]e|summary|overview|main points|key points|tl;?dr|gist)\b/.test(q)) return 'summarise';
  if (/\b(compare|comparison|difference|differ|versus|vs\.?|both|relationship|between .+ and)\b/.test(q)) return 'multi_hop';
  return 'single_fact';
}

export function g1Local(question: string): { route: Route; complexity: Complexity; p: number; reason: string } {
  const pol = localPolicy(question);
  if (pol.choice === 'refuse') return { route: 'refuse', complexity: 'single_fact', p: pol.p, reason: pol.reason };
  // A KB product: the safe default route is the library.
  return { route: 'kb', complexity: localComplexity(question), p: 0.7, reason: 'Default route for a library chat.' };
}

// ---- G2 ---------------------------------------------------------------------
/** BM25 over titles and summaries, top-k. allDocs when nothing matches or the library is small. */
export function g2Local(question: string, docs: readonly DocSummary[], k = 8): { docIds: string[]; allDocs: boolean; reason: string } {
  if (docs.length <= k) return { docIds: docs.map((d) => d.docId), allDocs: true, reason: 'Small library: every document is in scope.' };
  const index = new Bm25Index();
  for (const d of docs) {
    const text = `${d.name} ${d.title ?? ''} ${d.summary ?? ''}`;
    index.add(d.docId, [{ id: 'meta', start: 0, end: text.length, text }]);
  }
  const hits = index.search(question, { k });
  if (!hits.length) return { docIds: [], allDocs: true, reason: 'No title or summary matched; searching everything.' };
  return { docIds: hits.map((h) => h.docId), allDocs: false, reason: 'Best title/summary matches.' };
}

/**
 * The `max` docs most relevant to the question by BM25 over name, title and
 * summary, in rank order, padded with the rest in their original order. A
 * library no larger than `max` is returned unchanged. Used to build gate
 * catalogs: showing a model the first N docs by name is useless once the
 * library is larger than N.
 */
export function rankDocsForQuestion(question: string, docs: readonly DocSummary[], max: number): DocSummary[] {
  if (docs.length <= max) return [...docs];
  const index = new Bm25Index();
  for (const d of docs) {
    const text = `${d.name} ${d.title ?? ''} ${d.summary ?? ''}`;
    index.add(d.docId, [{ id: 'meta', start: 0, end: text.length, text }]);
  }
  const byId = new Map(docs.map((d) => [d.docId, d]));
  const out: DocSummary[] = [];
  const seen = new Set<string>();
  for (const h of index.search(question, { k: max })) {
    if (seen.has(h.docId)) continue;
    seen.add(h.docId);
    out.push(byId.get(h.docId)!);
  }
  for (const d of docs) {
    if (out.length >= max) break;
    if (!seen.has(d.docId)) out.push(d);
  }
  return out;
}

// ---- G3 ---------------------------------------------------------------------
export function extractKeywords(question: string, max = 8): string[] {
  const out: string[] = [];
  for (const m of question.matchAll(/["“]([^"”]{2,80})["”]/g)) out.push(m[1]);
  for (const m of question.matchAll(/\b[A-Z]{2,}[-\d]*\d*\b|\b\d[\d.,/-]*%?/g)) out.push(m[0]);
  const words = question
    .replace(/["“”]/g, ' ')
    .split(/[^\p{L}\p{N}'-]+/u)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w.toLowerCase()) && !/^(what|which|when|where|who|whom|whose|why|how|does|did|is|are|was|were|the|tell|show|find|give|list|explain|please)$/i.test(w));
  for (const w of words) if (!out.some((o) => o.toLowerCase() === w.toLowerCase())) out.push(w);
  return out.slice(0, max);
}

export function g3Local(question: string): { subqueries: { q: string; kind: 'lookup' | 'compare' | 'count' | 'define'; dependsOn: number[] }[]; keywords: string[]; hyde: string } {
  const c = localComplexity(question);
  const kind = c === 'aggregate' ? 'count' : c === 'multi_hop' ? 'compare' : /\b(what is|define|meaning of)\b/i.test(question) ? 'define' : 'lookup';
  return { subqueries: [{ q: question, kind, dependsOn: [] }], keywords: extractKeywords(question), hyde: '' };
}

// ---- G4 (local only) --------------------------------------------------------
export interface RetrievalStats {
  /** Characters of the smallest candidate doc (or the only one). */
  docChars?: number;
  docCount: number;
  bm25Top?: number;
  bm25Gap?: number;
  hits?: number;
  semanticReady?: boolean;
}

export function g4Strategy(subquery: string, complexity: Complexity, stats: RetrievalStats): { strategy: Strategy; reason: string } {
  if (stats.docCount === 1 && (stats.docChars ?? Infinity) < 24_000) return { strategy: 'read_full', reason: 'One small document (<6k tokens): read it whole.' };
  if (/["“][^"”]+["”]|\b[A-Z]{2,}-?\d+\b|\b\d{3,}\b|\b\d+(?:\.\d+)?%/.test(subquery)) return { strategy: 'grep_exact', reason: 'Quoted text, an id or a number: exact search.' };
  if (complexity === 'aggregate') return { strategy: 'rlm_scan', reason: 'Aggregation question: scan with code and llm_map.' };
  if (stats.semanticReady === false) return { strategy: 'bm25', reason: 'Embeddings not ready: BM25.' };
  return { strategy: 'hybrid', reason: 'Default: BM25 + semantic (RRF).' };
}

// ---- G5 ---------------------------------------------------------------------
export function g5Local(subquery: string, snippets: readonly string[], alreadyRetried: boolean): { relevant: boolean[]; sufficiency: Sufficiency; missing: string[]; nextAction: NextAction; reason: string } {
  const q = new Set(tokenize(subquery));
  const relevant = snippets.map((s) => {
    const t = new Set(tokenize(s));
    let n = 0;
    for (const w of q) if (t.has(w)) n++;
    return q.size > 0 && n / q.size >= 0.5;
  });
  const count = relevant.filter(Boolean).length;
  const sufficiency: Sufficiency = count >= 2 ? 'sufficient' : count === 1 ? 'partial' : 'none';
  const nextAction: NextAction = sufficiency === 'sufficient' || alreadyRetried ? 'answer' : 'retrieve_more';
  return { relevant, sufficiency, missing: [], nextAction, reason: `${count} of ${snippets.length} snippets share most query terms.` };
}

// ---- G7 ---------------------------------------------------------------------
export function g7Local(): { ask: boolean; question: string; options: string[]; reason: string } {
  return { ask: false, question: '', options: [], reason: 'Proceed and state the assumption.' };
}

// ---- G8 ---------------------------------------------------------------------
/** Best sentences of `text` for `subquery` by query-term overlap (extractive quote selection). */
export function g8Local(subquery: string, text: string, max = 2): { start: number; end: number; text: string; score: number }[] {
  const q = new Set(tokenize(subquery));
  if (!q.size) return [];
  return splitSentences(text)
    .map((s) => {
      const toks = tokenize(s.text);
      const uniq = new Set(toks);
      let n = 0;
      for (const w of q) if (uniq.has(w)) n++;
      // Coverage of the query, lightly penalising very long sentences.
      const score = n / q.size - Math.max(0, toks.length - 60) * 0.002;
      return { start: s.start, end: s.end, text: s.text, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.start - b.start)
    .slice(0, max);
}

// ---- G9 ---------------------------------------------------------------------
/** Without a model, claims are unverified; a claim that is (nearly) a verbatim quote of its span is supported. */
export function g9Local(claim: string, spans: readonly string[]): 'supported' | 'unverified' {
  const norm = (s: string) => s.toLowerCase().replace(/\[[^\]]*\]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const c = norm(claim);
  if (c.length >= 12 && spans.some((s) => norm(s).includes(c))) return 'supported';
  return 'unverified';
}

// ---- G10 (local only) -------------------------------------------------------
export function g10Stop(u: BudgetUsage, b: KbBudgets, state: { openSubqueries: number; sufficiency?: Sufficiency; submitted: boolean }): { action: 'continue' | 'finalize' | 'ask_user' | 'abstain'; reason: string } {
  if (state.submitted) return { action: 'finalize', reason: 'The agent submitted.' };
  if (u.turns >= b.turns) return { action: 'finalize', reason: 'Turn budget spent.' };
  if (u.subcalls >= b.subcalls || u.egressChars >= b.egressChars || u.elapsedMs >= b.wallclockMs) return { action: 'finalize', reason: 'A budget is spent.' };
  if (state.sufficiency === 'sufficient' && state.openSubqueries === 0) return { action: 'finalize', reason: 'Evidence is sufficient.' };
  return { action: 'continue', reason: 'Budgets remain and evidence is incomplete.' };
}

// ---- G11 --------------------------------------------------------------------
export function g11Local(text: string): { p: number; flagged: boolean; reason: string } {
  const v = detectInjection(text);
  return { p: v.p, flagged: v.flagged, reason: v.reasons.join(', ') || 'No injection pattern.' };
}

// ---- G12 --------------------------------------------------------------------
export function g12Local(flagCount: number): { action: 'nudge' | 'change_strategy' | 'finalize'; hint: string; reason: string } {
  return flagCount >= 2
    ? { action: 'finalize', hint: 'Submit what you have.', reason: 'Second stuck flag.' }
    : { action: 'nudge', hint: 'Try a different query or document, or submit what you have.', reason: 'First stuck flag.' };
}

// ---- G14 (local only) -------------------------------------------------------
export interface PageSignals {
  /** Characters in the page's text layer. */
  chars: number;
  /** Share of the page covered by images (0..1). */
  imageCoverage: number;
  /** Share of the page covered by text boxes (0..1). */
  textCoverage: number;
  /** Share of U+FFFD / unmapped glyphs in the text layer (0..1). */
  replacementRatio: number;
  /** Many columns, tables or rotated text. */
  complexLayout?: boolean;
  blank?: boolean;
}

export function g14Route(p: PageSignals): { route: PageRoute; reason: string } {
  if (p.blank && p.chars === 0 && p.imageCoverage < 0.01) return { route: 'skip', reason: 'Blank page.' };
  if (p.imageCoverage >= 0.9 && p.chars < 50) return { route: 'ocr', reason: 'Full-page image with almost no text layer.' };
  if (p.textCoverage < 0.02 && p.imageCoverage > 0.05) return { route: 'ocr', reason: 'Text covers under 2% of the page.' };
  if (p.replacementRatio > 0.1) return { route: 'ocr', reason: 'Over 10% replacement characters.' };
  if (p.complexLayout) return { route: 'layout', reason: 'Complex layout.' };
  if (p.chars >= 50) return { route: 'text', reason: 'Usable text layer.' };
  return { route: 'ocr', reason: 'Unsure: OCR.' };
}

// ---- G15 (local only) -------------------------------------------------------
const RANK: ReasoningEffort[] = ['instant', 'low', 'medium', 'high'];
const maxEffort = (a: ReasoningEffort, b: ReasoningEffort) => (RANK.indexOf(a) >= RANK.indexOf(b) ? a : b);

/** Start at the user's effort (or low); medium after a no-progress turn or on aggregate; high for final multi-hop synthesis. */
export function g15Effort(o: { base: ReasoningEffort; complexity: Complexity; noProgress: boolean; finalSynthesis: boolean }): ReasoningEffort {
  let e: ReasoningEffort = o.base;
  if (o.noProgress || o.complexity === 'aggregate') e = maxEffort(e, 'medium');
  if (o.finalSynthesis && o.complexity === 'multi_hop') e = maxEffort(e, 'high');
  return e;
}
