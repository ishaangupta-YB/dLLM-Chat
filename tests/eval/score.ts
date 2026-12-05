// Offline scoring for KB evaluation runs. Correctness is graded without
// citations; grounding requires a valid supporting span (report §6).
import type { EvalItem, EvalResult, ItemScore } from './types';

const ARTICLES = /\b(a|an|the)\b/g;

/** SQuAD-style answer normalisation: lowercase, strip punctuation, articles and extra spaces. */
export function normalizeAnswer(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’“”]/g, "'")
    .replace(/(\d),(\d)/g, '$1$2')
    .replace(/[^\p{L}\p{N}\s.%$-]/gu, ' ')
    // Sentence periods are noise; decimal points (digit.digit) are kept.
    .replace(/\.(?!\d)/g, ' ')
    .replace(ARTICLES, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when any gold answer appears in the prediction as a whole-token phrase (after normalisation). */
export function answerMatches(prediction: string, answers: readonly string[]): boolean {
  const p = ` ${normalizeAnswer(prediction)} `;
  return answers.some((a) => {
    const g = normalizeAnswer(a);
    return g.length > 0 && p.includes(` ${g} `);
  });
}

/** Character-level F1 between predicted cited spans and gold evidence strings (token overlap). */
export function evidenceF1(cited: readonly string[], gold: readonly string[]): number {
  const toks = (xs: readonly string[]) => normalizeAnswer(xs.join(' ')).split(' ').filter(Boolean);
  const p = toks(cited);
  const g = toks(gold);
  if (!p.length || !g.length) return 0;
  const counts = new Map<string, number>();
  for (const t of g) counts.set(t, (counts.get(t) ?? 0) + 1);
  let overlap = 0;
  for (const t of p) {
    const c = counts.get(t) ?? 0;
    if (c > 0) {
      overlap++;
      counts.set(t, c - 1);
    }
  }
  if (!overlap) return 0;
  const precision = overlap / p.length;
  const recall = overlap / g.length;
  return (2 * precision * recall) / (precision + recall);
}

const ABSTAIN = /\b(not (found|stated|specified|mentioned|covered|addressed|in the (documents?|sources?|library))|no (information|mention|evidence|policy|data|details?) (on|about|regarding|for|of)|cannot (find|answer|determine)|can't (find|answer)|couldn't find|could not find|unable to (find|answer|determine)|(do|does|did) not (say|mention|contain|include|cover|address|state|specify|describe|provide))\b/i;

export function isAbstention(r: EvalResult): boolean {
  return r.status === 'abstained' || r.status === 'refused' || ABSTAIN.test(r.answer);
}

/**
 * docText(docName) returns the canonical text a citation must be verbatim in;
 * when omitted, the citation's own tier is trusted ('exact'/'normalized' count as exact).
 */
export function scoreItem(item: EvalItem, r: EvalResult, docText?: (docName: string) => string | undefined): ItemScore {
  const abstained = isAbstention(r);
  const unanswerable = !!item.unanswerable;
  const correct = unanswerable ? abstained : !abstained && answerMatches(r.answer, item.answers);
  const exact = r.citations.filter((c) => {
    const text = docText?.(c.docName);
    if (text !== undefined) return text.slice(c.start, c.end) === c.quote;
    return c.tier === 'exact' || c.tier === 'normalized';
  });
  const supporting = exact.filter((c) => c.verdict !== 'unsupported' && c.verdict !== 'contradicted');
  const gold = item.evidence ?? [];
  const overlapsGold = (q: string) => {
    const nq = normalizeAnswer(q);
    return gold.some((g) => {
      const ng = normalizeAnswer(g);
      return nq.includes(ng) || ng.includes(nq) || evidenceF1([q], [g]) >= 0.5;
    });
  };
  const grounded = unanswerable
    ? correct
    : correct && supporting.some((c) => (gold.length ? overlapsGold(c.quote) : true));
  return {
    id: item.id,
    correct,
    grounded,
    abstained,
    unanswerable,
    citationExact: exact.length,
    citationTotal: r.citations.length,
    evidenceF1: gold.length && !unanswerable ? evidenceF1(r.citations.map((c) => c.quote), gold) : null,
  };
}

export function quantile(xs: readonly number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** Percentile bootstrap 95% CI of a mean (deterministic seed for reproducible reports). */
export function bootstrapCI(xs: readonly number[], iterations = 1000, seed = 7): [number, number] {
  if (!xs.length) return [NaN, NaN];
  let state = seed >>> 0;
  const rand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const means: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    for (let j = 0; j < xs.length; j++) sum += xs[Math.floor(rand() * xs.length)];
    means.push(sum / xs.length);
  }
  return [quantile(means, 0.025), quantile(means, 0.975)];
}

export interface Summary {
  n: number;
  accuracy: number;
  groundedAccuracy: number;
  groundedCI: [number, number];
  citationExactRate: number;
  abstentionPrecision: number;
  abstentionRecall: number;
  meanEvidenceF1: number | null;
  latencyP50: number;
  latencyP95: number;
  latencyMax: number;
  callsMedian: number;
  egressMedian: number;
  egressP95: number;
  costTotal: number;
  stoppedBy: Record<string, number>;
}

export function summarize(scores: readonly ItemScore[], results: readonly EvalResult[]): Summary {
  const n = scores.length;
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  const grounded = scores.map((s) => (s.grounded ? 1 : 0));
  const cites = scores.reduce((a, s) => a + s.citationTotal, 0);
  const exact = scores.reduce((a, s) => a + s.citationExact, 0);
  const abst = scores.filter((s) => s.abstained);
  const unans = scores.filter((s) => s.unanswerable);
  const f1s = scores.map((s) => s.evidenceF1).filter((x): x is number => x !== null);
  const ms = results.map((r) => r.ms);
  const stoppedBy: Record<string, number> = {};
  for (const r of results) stoppedBy[r.stoppedBy] = (stoppedBy[r.stoppedBy] ?? 0) + 1;
  return {
    n,
    accuracy: mean(scores.map((s) => (s.correct ? 1 : 0))),
    groundedAccuracy: mean(grounded),
    groundedCI: bootstrapCI(grounded),
    citationExactRate: cites ? exact / cites : NaN,
    abstentionPrecision: abst.length ? abst.filter((s) => s.unanswerable).length / abst.length : NaN,
    abstentionRecall: unans.length ? unans.filter((s) => s.abstained).length / unans.length : NaN,
    meanEvidenceF1: f1s.length ? mean(f1s) : null,
    latencyP50: quantile(ms, 0.5),
    latencyP95: quantile(ms, 0.95),
    latencyMax: ms.length ? Math.max(...ms) : NaN,
    callsMedian: quantile(results.map((r) => r.serverCalls), 0.5),
    egressMedian: quantile(results.map((r) => r.egressChars), 0.5),
    egressP95: quantile(results.map((r) => r.egressChars), 0.95),
    costTotal: results.reduce((a, r) => a + r.costUsd, 0),
    stoppedBy,
  };
}
