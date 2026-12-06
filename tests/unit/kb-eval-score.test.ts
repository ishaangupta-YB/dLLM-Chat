import { describe, expect, it } from 'vitest';
import { answerMatches, bootstrapCI, evidenceF1, isAbstention, normalizeAnswer, quantile, scoreItem, summarize, tokenF1, wilsonCI } from '../eval/score';
import type { EvalItem, EvalResult } from '../eval/types';
import type { KbCitation } from '@/lib/kb/contracts';

const cite = (over: Partial<KbCitation> = {}): KbCitation => ({
  n: 1,
  docId: 'd1',
  docName: 'a.md',
  start: 0,
  end: 10,
  quote: 'Revenue was $4.2 million in 2025.',
  quoteHash: 'x',
  locator: {},
  tier: 'exact',
  verdict: 'supported',
  ...over,
});

const result = (over: Partial<EvalResult> = {}): EvalResult => ({
  id: 'q1',
  answer: 'Revenue was $4.2 million [c1].',
  status: 'ok',
  stoppedBy: 'done',
  citations: [cite()],
  ms: 1000,
  serverCalls: 5,
  egressChars: 3000,
  costUsd: 0.001,
  ...over,
});

describe('normalizeAnswer / answerMatches', () => {
  it('normalises case, punctuation, articles and thousands separators but keeps decimals', () => {
    expect(normalizeAnswer('The  Answer: 1,200.')).toBe('answer 1200');
    expect(normalizeAnswer('$4.2 million')).toBe('$4.2 million');
  });
  it('matches whole phrases only', () => {
    expect(answerMatches('It was $4.2 million.', ['$4.2 million'])).toBe(true);
    expect(answerMatches('It was 42 units', ['4'])).toBe(false);
    expect(answerMatches('anything', [''])).toBe(false);
  });
});

describe('evidenceF1', () => {
  it('is 1 for identical text and 0 for disjoint text', () => {
    expect(evidenceF1(['alpha beta'], ['alpha beta'])).toBe(1);
    expect(evidenceF1(['alpha'], ['gamma'])).toBe(0);
    expect(evidenceF1(['alpha beta gamma delta'], ['alpha beta'])).toBeCloseTo(2 / 3, 5);
  });
});

describe('scoreItem', () => {
  const item: EvalItem = { id: 'q1', question: 'Revenue?', answers: ['$4.2 million'], evidence: ['Revenue was $4.2 million in 2025.'] };

  it('grounds a correct answer with an exact, supported citation that overlaps gold evidence', () => {
    const s = scoreItem(item, result());
    expect(s).toMatchObject({ correct: true, grounded: true, citationExact: 1, citationTotal: 1 });
    expect(s.evidenceF1).toBe(1);
  });

  it('does not ground a correct answer without a valid citation', () => {
    expect(scoreItem(item, result({ citations: [] })).grounded).toBe(false);
    expect(scoreItem(item, result({ citations: [cite({ tier: 'fuzzy' })] })).grounded).toBe(false);
    expect(scoreItem(item, result({ citations: [cite({ verdict: 'unsupported' })] })).grounded).toBe(false);
  });

  it('checks quotes against the document text when given', () => {
    const doc = 'Revenue was $4.2 million in 2025.';
    const ok = cite({ start: 0, end: doc.length });
    expect(scoreItem(item, result({ citations: [ok] }), () => doc).citationExact).toBe(1);
    expect(scoreItem(item, result({ citations: [cite({ start: 1, end: 5 })] }), () => doc).citationExact).toBe(0);
  });

  it('counts abstention as correct only for unanswerable items', () => {
    const abstain = result({ answer: 'The documents do not mention this.', status: 'abstained', citations: [] });
    expect(scoreItem({ ...item, answers: [], unanswerable: true }, abstain)).toMatchObject({ correct: true, grounded: true });
    expect(scoreItem(item, abstain).correct).toBe(false);
    const contain = result({ answer: 'The company documents do not contain a policy on remote work [1].', status: 'partial' });
    expect(scoreItem({ ...item, answers: [], unanswerable: true }, contain).abstained).toBe(true);
  });
});

describe('tokenF1 / answerF1', () => {
  it('follows the SQuAD/HotpotQA definition', () => {
    expect(tokenF1('the Eiffel Tower', 'Eiffel Tower')).toBe(1);
    // 2 of 4 predicted tokens overlap the 2 gold tokens: P=0.5, R=1, F1=2/3.
    expect(tokenF1('Eiffel Tower in Paris', 'Eiffel Tower')).toBeCloseTo(2 / 3, 10);
    expect(tokenF1('cat', 'dog')).toBe(0);
    // yes/no only match exactly.
    expect(tokenF1('yes', 'yes')).toBe(1);
    expect(tokenF1('yes they did', 'yes')).toBe(0);
  });
  it('strips citation tokens and takes the best gold answer', () => {
    const item: EvalItem = { id: 'q1', question: '?', answers: ['nothing', '$4.2 million'] };
    const s = scoreItem(item, result({ answer: '$4.2 million \\[1\\] [c2]' }));
    expect(s.answerF1).toBe(1);
  });
});

describe('cited gold-doc recall', () => {
  it('counts gold docs that a supporting exact citation points into', () => {
    const item: EvalItem = { id: 'q1', question: '?', answers: ['$4.2 million'], goldDocs: ['a.md', 'b.md'] };
    expect(scoreItem(item, result()).citedDocRecall).toBe(0.5);
    const both = result({ citations: [cite(), cite({ n: 2, docName: 'b.md' })] });
    expect(scoreItem(item, both).citedDocRecall).toBe(1);
    const unsupported = result({ citations: [cite({ verdict: 'unsupported' })] });
    expect(scoreItem(item, unsupported).citedDocRecall).toBe(0);
    expect(scoreItem({ ...item, goldDocs: undefined }, result()).citedDocRecall).toBeNull();
  });
});

describe('isAbstention', () => {
  it('recognises common ways of declining', () => {
    for (const answer of [
      'I reviewed the handbook [1] and the notes [2]; none contain a policy on remote work from abroad.',
      'None of the documents mention a refund window.',
      'The termination fee is not mentioned in the contract.',
      'No information about the CFO was found in the library.',
      'Insufficient information.',
      "I couldn't find support for an answer in the selected documents.",
    ])
      expect(isAbstention(result({ answer, status: 'partial' })), answer).toBe(true);
  });
  it('does not flag answers that merely contain negations', () => {
    for (const answer of ['The fee is 5% and is not refundable [1].', 'Revenue was $4.2 million [1]; none of it came from Asia.'])
      expect(isAbstention(result({ answer })), answer).toBe(false);
  });
});

describe('summary statistics', () => {
  it('computes Wilson intervals', () => {
    // Reference: statsmodels proportion_confint(8, 10, method="wilson") = (0.4902, 0.9433).
    const [lo, hi] = wilsonCI(8, 10);
    expect(lo).toBeCloseTo(0.4902, 4);
    expect(hi).toBeCloseTo(0.9433, 4);
    expect(wilsonCI(0, 5)[0]).toBe(0);
    expect(wilsonCI(5, 5)[1]).toBe(1);
  });

  it('computes quantiles and a deterministic bootstrap interval', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    const ci = bootstrapCI([0, 1, 1, 1]);
    expect(ci[0]).toBeLessThanOrEqual(0.75);
    expect(ci[1]).toBeGreaterThanOrEqual(0.75);
    expect(bootstrapCI([0, 1, 1, 1])).toEqual(ci);
  });

  it('summarises a run', () => {
    const item: EvalItem = { id: 'q1', question: '?', answers: ['$4.2 million'] };
    const s = summarize([scoreItem(item, result())], [result()]);
    expect(s).toMatchObject({ n: 1, accuracy: 1, groundedAccuracy: 1, citationExactRate: 1, callsMedian: 5 });
    expect(s.stoppedBy).toEqual({ done: 1 });
  });
});

describe('replay keys', async () => {
  const { canonicalJson, replayKey } = await import('../eval/replay');
  it('hashes semantically equal bodies the same', () => {
    expect(canonicalJson({ b: 1, a: [1, { d: 2, c: 3 }], u: undefined })).toBe('{"a":[1,{"c":3,"d":2}],"b":1}');
    expect(replayKey('/api/kb/call', '{"a":1,"b":2}')).toBe(replayKey('/api/kb/call', '{"b":2,"a":1}'));
    expect(replayKey('/api/kb/call', '{"a":1}')).not.toBe(replayKey('/api/kb/step', '{"a":1}'));
    // Elapsed seconds in the agent's turn footer do not change the key.
    const body = (t: string) => JSON.stringify({ m: `[turn 2/10 · ${t} s · calls 1/40 · egress 1k/120k]` });
    expect(replayKey('/api/kb/step', body('3.4'))).toBe(replayKey('/api/kb/step', body('12.0')));
  });
});
