// Pure RLM runtime pieces: text helpers, code extraction, ledger, evidence,
// batching, JSON-schema subset, hashing.
import { describe, expect, it } from 'vitest';
import { LOOKUP_BUDGETS } from '@/lib/kb/contracts';
import { ActionTracker, EvidenceLedger, isOscillating, NoveltyTracker } from '@/lib/kb/rlm/evidence';
import { canonicalJson, hashOf, mulberry32, seedFrom } from '@/lib/kb/rlm/hash';
import { BudgetExceeded, BudgetLedger } from '@/lib/kb/rlm/ledger';
import { BATCH_ITEMS, Primitives } from '@/lib/kb/rlm/primitives';
import { footer } from '@/lib/kb/rlm/prompts';
import { parseJsonReply, validateJson } from '@/lib/kb/rlm/schema';
import { clipMiddle, extractCode, looksRunaway, splitSentences, topLevelToVar } from '@/lib/kb/rlm/text';

const compiles = (code: string) => {
  try {
    new Function(topLevelToVar(code));
    return true;
  } catch {
    return false;
  }
};

describe('text helpers', () => {
  it('clipMiddle keeps 3/5 head and 2/5 tail', () => {
    const t = 'a'.repeat(600) + 'MIDDLE' + 'b'.repeat(400);
    const c = clipMiddle(t, 500);
    expect(c.startsWith('a'.repeat(300))).toBe(true);
    expect(c.endsWith('b'.repeat(200))).toBe(true);
    expect(c).not.toContain('MIDDLE');
    expect(c).toMatch(/characters? (?:cut|omitted|truncated)|…/);
    expect(clipMiddle('short', 500)).toBe('short');
  });

  it('extracts the js block and ignores prose', async () => {
    const r = await extractCode('I will search.\n```js\nconst a = 1;\nprint(a)\n```\nDone.', compiles);
    expect(r.code).toBe('const a = 1;\nprint(a)');
    expect(r.repairs).toEqual([]);
  });

  it('joins several js blocks and keeps a cut-off final block', async () => {
    const r = await extractCode('```js\nconst a = 1;\n```\nthen\n```javascript\nprint(a)', compiles);
    expect(r.code).toContain('const a = 1;');
    expect(r.code).toContain('print(a)');
  });

  it('repairs await on synchronous primitives', async () => {
    const r = await extractCode('```js\nconst hits = await kb.grep("x");\n```', (c) => !/\bawait\b/.test(c) && compiles(c));
    expect(r.code).not.toMatch(/\bawait\b/);
    expect(r.repairs.length).toBeGreaterThan(0);
  });

  it('returns a genuine syntax error unchanged', async () => {
    const r = await extractCode('```js\nconst x = ;\n```', compiles);
    expect(r.code).toBe('const x = ;');
  });

  it('returns null for a reply with no code', async () => {
    expect((await extractCode('The answer is 27 days.', compiles)).code).toBeNull();
  });

  it('detects runaway replies', () => {
    expect(looksRunaway('ok '.repeat(50))).toBe(false);
    expect(looksRunaway('intro ' + 'the same tail sentence repeats again. '.repeat(100))).toBe(true);
    expect(looksRunaway('x'.repeat(90_000))).toBe(true);
  });

  it('top-level const/let become var so cells can redeclare', () => {
    expect(topLevelToVar('const a = 1;\nlet b = 2;\nif (x) {\n  const c = 3;\n}')).toBe('var a = 1;\nvar b = 2;\nif (x) {\n  const c = 3;\n}');
  });

  it('splits sentences with offsets', () => {
    const t = 'First one [c1]. Second, with 2.5 kg! Third?';
    const s = splitSentences(t);
    expect(s.map((x) => x.text.trim())).toEqual(['First one [c1].', 'Second, with 2.5 kg!', 'Third?']);
    for (const x of s) expect(t.slice(x.start, x.end)).toBe(x.text);
  });

  it('does not split at titles, initials, initialisms or mid-sentence "!"', () => {
    const one = (t: string) => expect(splitSentences(t).map((x) => x.text)).toEqual([t]);
    one('M.F.A. starred Francesca Eastwood [1], who is known for the E! reality series Mrs. Eastwood & Company [2].');
    one('The film was directed by John F. Kennedy Jr. and shown in the U.S. Army archives [c1].');
    one('See Fig. 3 and No. 12 in Dr. Smith et al. [c2].');
    const t = 'Paris is in France [c1]. Revenue rose 5%. The CEO said so! Is it? Yes. M.F.A. stars Eastwood [c2].';
    const s = splitSentences(t);
    expect(s.map((x) => x.text)).toEqual(['Paris is in France [c1].', 'Revenue rose 5%.', 'The CEO said so!', 'Is it?', 'Yes.', 'M.F.A. stars Eastwood [c2].']);
    for (const x of s) expect(t.slice(x.start, x.end)).toBe(x.text);
  });

  it('footer shows turn, time, calls and egress', () => {
    expect(footer({ turn: 2, maxTurns: 10, seconds: 3.24, calls: 1, maxCalls: 40, egress: 1500, maxEgress: 120_000 })).toBe('[turn 2/10 · 3.2 s · calls 1/40 · egress 1.5k/120k]');
  });
});

describe('BudgetLedger', () => {
  it('reserves before calls and trips a sticky budget', () => {
    const l = new BudgetLedger({ ...LOOKUP_BUDGETS, subcalls: 2 });
    l.reserve('subcalls');
    l.reserve('subcalls');
    expect(l.reason()).toBe('subcalls');
    expect(() => l.reserve('subcalls')).toThrow(BudgetExceeded);
    expect(l.exhausted).toBe('subcalls');
  });

  it('grace lets exactly one more call through', () => {
    const l = new BudgetLedger({ ...LOOKUP_BUDGETS, subcalls: 1 });
    l.reserve('subcalls');
    l.allowGrace(1);
    expect(() => l.reserve('subcalls')).not.toThrow();
    expect(() => l.reserve('subcalls')).toThrow(BudgetExceeded);
  });

  it('egress reservations only answer to the egress cap', () => {
    const l = new BudgetLedger({ ...LOOKUP_BUDGETS, subcalls: 1, egressChars: 100 });
    l.reserve('subcalls');
    expect(() => l.reserveEgress(60)).not.toThrow();
    expect(l.fitsEgress(50)).toBe(false);
    expect(() => l.reserveEgress(50)).toThrow(/egress/);
    l.refund('egress', 60);
    expect(l.usage().egressChars).toBe(0);
  });

  it('tracks wall clock and tokens', () => {
    let t = 0;
    const l = new BudgetLedger({ ...LOOKUP_BUDGETS, wallclockMs: 1000 }, { now: () => t, maxTokens: 100 });
    expect(l.reason()).toBeNull();
    l.record({ promptTokens: 60, completionTokens: 50 });
    expect(l.reason()).toBe('tokens');
    const l2 = new BudgetLedger({ ...LOOKUP_BUDGETS, wallclockMs: 1000 }, { now: () => t });
    t = 1500;
    expect(l2.reason()).toBe('wallclock');
    expect(l2.describe('wallclock')).toMatch(/time limit/);
  });
});

describe('evidence and stuck detection', () => {
  it('dedups evidence by span and counts new entries per turn', () => {
    const e = new EvidenceLedger();
    e.add({ docId: 'd', start: 0, end: 10, text: 'abc' }, 1);
    e.add({ docId: 'd', start: 0, end: 10, text: 'abc' }, 1);
    e.add({ docId: 'd', start: 20, end: 30, text: 'def' }, 1);
    expect(e.all()).toHaveLength(2);
    expect(e.endTurn().total).toBeGreaterThanOrEqual(2);
    expect(e.endTurn().total).toBe(0);
  });

  it('novelty: nudge after two empty turns, final after three', () => {
    const n = new NoveltyTracker();
    expect([n.update(0), n.update(0), n.update(0)]).toEqual(['ok', 'nudge', 'final']);
    expect(n.update(3)).toBe('ok');
  });

  it('oscillation is A,B,A,B', () => {
    expect(isOscillating(['a', 'b', 'a', 'b'])).toBe(true);
    expect(isOscillating(['a', 'a', 'a', 'a'])).toBe(false);
    expect(isOscillating(['a', 'b', 'c', 'b'])).toBe(false);
  });

  it('action tracker remembers code by normalized text', () => {
    const a = new ActionTracker();
    a.rememberCode('print(1)  // first', { turn: 1, observation: '1', signature: 's' });
    expect(a.seenCode('print(1)')?.turn).toBe(1);
    expect(a.seenCode('print(2)')).toBeUndefined();
  });
});

describe('llm_map batching', () => {
  it('packs at most 16 items per call and isolates oversized items', () => {
    const groups = Primitives.batches(Array(40).fill(100), 'prompt', 16_000);
    expect(groups.every((g) => g.length <= BATCH_ITEMS)).toBe(true);
    expect(groups.flat()).toEqual([...Array(40).keys()]);
    const big = Primitives.batches([100, 9000, 100], 'p', 16_000);
    expect(big).toContainEqual([1]);
  });

  it('respects the character budget', () => {
    const groups = Primitives.batches(Array(10).fill(5000), 'p', 16_000);
    for (const g of groups) expect(g.length * 5040).toBeLessThanOrEqual(14_000 + 5040);
    expect(groups.length).toBeGreaterThan(1);
  });
});

describe('JSON schema subset and hashing', () => {
  it('validates types, enums, required and arrays', () => {
    const schema = { type: 'object', properties: { v: { type: 'string', enum: ['a', 'b'] }, n: { type: 'array', items: { type: 'integer' } } }, required: ['v'] };
    expect(validateJson({ v: 'a', n: [1, 2] }, schema)).toEqual([]);
    expect(validateJson({ v: 'c' }, schema).length).toBe(1);
    expect(validateJson({ n: [1.5] }, schema).length).toBe(2);
  });

  it('parses JSON wrapped in prose or fences', () => {
    expect(parseJsonReply('Sure:\n```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(parseJsonReply('[1,2]')).toEqual([1, 2]);
  });

  it('hashes canonically and seeds deterministically', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(hashOf('x', { a: 1, b: 2 })).toBe(hashOf('x', { b: 2, a: 1 }));
    const r1 = mulberry32(seedFrom('run'));
    const r2 = mulberry32(seedFrom('run'));
    expect([r1(), r1()]).toEqual([r2(), r2()]);
  });
});
