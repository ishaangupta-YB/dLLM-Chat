import { describe, expect, it } from 'vitest';
import { answerMatches, bootstrapCI, evidenceF1, normalizeAnswer, quantile, scoreItem, summarize } from '../eval/score';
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

describe('summary statistics', () => {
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
