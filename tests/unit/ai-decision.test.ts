import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompletionResult, DecisionRequest, ModelProvider } from '@/lib/ai/types';

vi.mock('server-only', () => ({}));
const inception = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/server/inception', () => ({ inceptionFetch: inception.fetch, UpstreamError: class UpstreamError extends Error {} }));

const d = await import('@/lib/ai/decision');
const mc = await import('@/lib/ai/model-client');
const { UpstreamError } = await import('@/lib/ai/errors');

const STATE = 'Invoice 42: Jane Roe paid $120 on 3 March 2026. 😀 日本語 note.';
const REQ: DecisionRequest = {
  state: STATE,
  questions: [
    { id: 'billing', type: 'noul', question: 'About billing?' },
    { id: 'team', type: 'choice', question: 'Which team?', options: ['Payments', 'Support'] },
    { id: 'urgency', type: 'score', question: 'How urgent?', levels: 5 },
    { id: 'amount', type: 'extract', question: 'Amount paid?' },
  ],
};

// Shapes captured live from POST /v1/decisions on 2026-12-05.
const LIVE = {
  model: 'mercury-decide',
  answers: {
    billing: { type: 'noul', noul: 0.9924 },
    team: { type: 'choice', choice: 'o0', probabilities: { o0: 0.99996, o1: 0.00004 }, confidence: 0.9999 },
    urgency: { type: 'score', score: 1.5028, legend: { 0: '1 (lowest)', 1: '2', 2: '3', 3: '4', 4: '5 (highest)' }, probabilities: { 0: 0.064, 1: 0.4736, 2: 0.3689, 3: 0.0823, 4: 0.0111 }, confidence: 0.474 },
    // Code-point offsets: "日本語" is at 50 in code points, 51 in UTF-16 (after the emoji).
    amount: { type: 'extract', spans: { answer: [{ text: '日本語', start: 50, end: 53, confidence: 0.53 }] }, not_stated: { answer: 0.46 } },
  },
  usage: { input_tokens: 162, output_tokens: 0, cost: 0 },
  elapsedMs: 189.4,
};

beforeEach(() => {
  vi.stubEnv('INCEPTION_API_KEY', '');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
  vi.stubEnv('CF_TOKEN', '');
  vi.stubEnv('CF_ID', '');
  vi.stubEnv('MODEL_PROVIDER', '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  inception.fetch.mockReset();
  mc.setProviderForTests('mercury', undefined);
  mc.resetProviderHealth();
  d.resetDecideBreaker();
});

describe('DecideAdapter', () => {
  it('builds the Decide body: named questions, option keys o0.., score criteria, extract answer field', () => {
    const { body } = d.buildDecideBody(REQ);
    expect(body).toEqual({
      model: 'mercury-decide',
      state: STATE,
      questions: {
        billing: { type: 'noul', instructions: 'About billing?' },
        team: { type: 'choice', instructions: 'Which team?', criteria: { o0: 'Payments', o1: 'Support' } },
        urgency: { type: 'score', instructions: 'How urgent?', criteria: ['1 (lowest)', '2', '3', '4', '5 (highest)'] },
        amount: { type: 'extract', instructions: 'Amount paid?', criteria: { answer: 'Amount paid?' } },
      },
    });
  });

  it('maps the live response: probabilities, option text, 1-based score, UTF-16 spans, usage', async () => {
    inception.fetch.mockResolvedValue(new Response(JSON.stringify(LIVE)));
    const r = await new d.DecideAdapter().ask(REQ);
    expect(inception.fetch.mock.calls[0][0]).toBe('/decisions');
    expect(r.engine).toBe('decide');
    const [billing, team, urgency, amount] = r.answers;
    expect(billing).toEqual({ id: 'billing', type: 'noul', p: 0.9924 });
    expect(team).toEqual({ id: 'team', type: 'choice', choice: 'Payments', p: 0.99996, probs: { Payments: 0.99996, Support: 0.00004 } });
    // 0-based expectation 1.50 → 1-based 2.50.
    expect(urgency.type === 'score' && urgency.score).toBeCloseTo(2.5, 2);
    expect(amount).toEqual({ id: 'amount', type: 'extract', spans: [{ start: 51, end: 54, text: '日本語' }], notStatedP: 0.46 });
    expect(STATE.slice(51, 54)).toBe('日本語');
    expect(r.usage).toEqual({ promptTokens: 162, completionTokens: 0 });
  });

  it('clamps probabilities and rejects answers that are not options', () => {
    const { keys, optionKeys } = d.buildDecideBody(REQ);
    const bad = { answers: { ...LIVE.answers, billing: { type: 'noul', noul: 1.7 } } };
    expect(d.mapDecideResponse(REQ, bad, keys, optionKeys).answers[0]).toMatchObject({ p: 1 });
    const wrong = { answers: { ...LIVE.answers, team: { type: 'choice', choice: 'o9' } } };
    expect(() => d.mapDecideResponse(REQ, wrong, keys, optionKeys)).toThrow(/not one of the options/);
    expect(() => d.mapDecideResponse(REQ, { answers: {} }, keys, optionKeys)).toThrow(/no answer/);
  });

  it('rejects invalid questions before calling upstream', async () => {
    await expect(new d.DecideAdapter().ask({ state: 's', questions: [{ id: 'a', type: 'choice', question: 'q', options: [] }] })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(new d.DecideAdapter().ask({ state: 's', questions: [REQ.questions[0], REQ.questions[0]] })).rejects.toThrow(/Duplicate/);
    expect(inception.fetch).not.toHaveBeenCalled();
  });

  it('checkedSpan prefers UTF-16 offsets, then code points, then alignment, else drops the span', () => {
    expect(d.checkedSpan(STATE, { text: '$120', start: 26, end: 30 })).toEqual({ start: 26, end: 30, text: '$120' });
    expect(d.checkedSpan(STATE, { text: 'note', start: 54, end: 58 })).toEqual({ start: 55, end: 59, text: 'note' });
    expect(d.checkedSpan(STATE, { text: 'Jane Roe paid', start: 999, end: 1000 })).toMatchObject({ start: 12, text: 'Jane Roe paid' });
    expect(d.checkedSpan(STATE, { text: 'not in the text at all', start: 0, end: 5 })).toBeNull();
  });
});

function scripted(texts: string[]): { p: ModelProvider; calls: unknown[] } {
  const calls: unknown[] = [];
  const result = (text: string): CompletionResult => ({ text, toolCalls: [], usage: { promptTokens: 3, completionTokens: 4 }, finishReason: 'stop' });
  return {
    calls,
    p: {
      id: 'mercury',
      available: () => true,
      async *streamChat() {},
      async complete(req) {
        calls.push(req);
        return result(texts[Math.min(calls.length - 1, texts.length - 1)]);
      },
    },
  };
}

describe('ChatJsonAdapter', () => {
  it('parses one strict-JSON reply, maps verbalised confidence, aligns quotes and clamps', async () => {
    const reply = JSON.stringify({
      answers: [
        { id: 'billing', answer: 'no', confidence: 0.8, quotes: [] },
        { id: 'team', answer: ' payments ', confidence: 1.4, quotes: [] },
        { id: 'urgency', answer: '9', confidence: 0.6, quotes: [] },
        { id: 'amount', answer: '$120', confidence: 0.9, quotes: ['Jane Roe paid $120', 'invented quote not in state'] },
      ],
    });
    const s = scripted([reply]);
    mc.setProviderForTests('mercury', s.p);
    const r = await new d.ChatJsonAdapter({ provider: 'mercury' }).ask(REQ);
    expect(r.engine).toBe('chat-json');
    expect(r.answers[0]).toEqual({ id: 'billing', type: 'noul', p: expect.closeTo(0.2, 5) });
    expect(r.answers[1]).toEqual({ id: 'team', type: 'choice', choice: 'Payments', p: 1 });
    expect(r.answers[2]).toEqual({ id: 'urgency', type: 'score', score: 5, p: 0.6 });
    expect(r.answers[3]).toEqual({ id: 'amount', type: 'extract', spans: [{ start: 12, end: 30, text: 'Jane Roe paid $120' }], notStatedP: expect.closeTo(0.1, 5) });
    const req = s.calls[0] as { responseFormat: { json_schema: { schema: { properties: { answers: { items: { properties: { id: { enum: string[] } } } } } } } }; temperature: number; maxCompletionTokens: number };
    expect(req.responseFormat.json_schema.schema.properties.answers.items.properties.id.enum).toEqual(['billing', 'team', 'urgency', 'amount']);
    expect(req.temperature).toBe(0.5);
    expect(req.maxCompletionTokens).toBe(2048);
  });

  it('repairs once when an id is unknown or an answer is missing', async () => {
    const good = JSON.stringify({ answers: [{ id: 'billing', answer: 'yes', confidence: 0.7, quotes: [] }] });
    const s = scripted([JSON.stringify({ answers: [{ id: 'evil', answer: 'yes', confidence: 1, quotes: [] }] }), good]);
    mc.setProviderForTests('mercury', s.p);
    const r = await new d.ChatJsonAdapter({ provider: 'mercury' }).ask({ state: 's', questions: [REQ.questions[0]] });
    expect(s.calls).toHaveLength(2);
    expect(r.answers).toEqual([{ id: 'billing', type: 'noul', p: 0.7 }]);
    expect(r.usage?.promptTokens).toBe(6);
  });

  it('accepts an id-keyed object reply (models without enforced json_schema)', async () => {
    const reply = JSON.stringify({ billing: { answer: 'yes', confidence: 0.75, quotes: [] }, team: { answer: 'Support', confidence: 0.6, quotes: [] } });
    const s = scripted([reply]);
    mc.setProviderForTests('mercury', s.p);
    const r = await new d.ChatJsonAdapter({ provider: 'mercury' }).ask({ state: 's', questions: [REQ.questions[0], REQ.questions[1]] });
    expect(s.calls).toHaveLength(1);
    expect(r.answers).toEqual([
      { id: 'billing', type: 'noul', p: 0.75 },
      { id: 'team', type: 'choice', choice: 'Support', p: 0.6 },
    ]);
    // Unknown keys or non-object values are left alone (validation → repair).
    const ids = new Map([['billing', 1]]);
    expect(d.unwrapIdKeyed({ evil: { answer: 'x' } }, ids)).toEqual({ evil: { answer: 'x' } });
    expect(d.unwrapIdKeyed({ billing: 'yes' }, ids)).toEqual({ billing: 'yes' });
    expect(d.CHAT_JSON_SYSTEM).toContain('{"answers": [');
  });

  it('extract without quotes reports confidence as notStatedP', () => {
    const a = d.toTypedAnswer(REQ.questions[3], { id: 'amount', answer: 'not stated', confidence: 0.85, quotes: [] }, STATE);
    expect(a).toEqual({ id: 'amount', type: 'extract', spans: [], notStatedP: 0.85 });
  });
});

describe('getDecisionProvider', () => {
  it('Decide when Mercury is configured; ChatJson otherwise', () => {
    expect(d.getDecisionProvider().engine).toBe('chat-json');
    vi.stubEnv('INCEPTION_API_KEY', 'k');
    expect(d.getDecisionProvider().engine).toBe('decide');
    expect(d.getDecisionProvider('cloudflare').engine).toBe('decide'); // cloudflare not configured → primary
  });

  it('falls back to chat JSON when Decide times out (cold start 504)', async () => {
    vi.stubEnv('INCEPTION_API_KEY', 'k');
    inception.fetch.mockRejectedValue(new UpstreamError('Decision service timed out.', 504, 'upstream_504'));
    const s = scripted([JSON.stringify({ answers: [{ id: 'billing', answer: 'yes', confidence: 0.9, quotes: [] }] })]);
    mc.setProviderForTests('mercury', s.p);
    vi.useFakeTimers();
    const pr = d.getDecisionProvider().ask({ state: 's', questions: [REQ.questions[0]] });
    await vi.runAllTimersAsync();
    const r = await pr;
    vi.useRealTimers();
    expect(r.engine).toBe('chat-json');
    expect(inception.fetch).toHaveBeenCalledTimes(3);
  });

  it('skips Decide for the cooldown after a failure, then tries it again', async () => {
    let t = 1_000_000;
    const decide = { engine: 'decide' as const, ask: vi.fn().mockRejectedValue(new UpstreamError('Decision service timed out.', 504, 'upstream_504')) };
    const answer = { engine: 'chat-json' as const, answers: [], ms: 1 };
    const fallback = { engine: 'chat-json' as const, ask: vi.fn().mockResolvedValue(answer) };
    const p = new d.DecideWithFallback(decide, fallback, () => t);
    const req = { state: 's', questions: [REQ.questions[0]] };
    await expect(p.ask(req)).resolves.toBe(answer);
    t += d.DECIDE_COOLDOWN_MS - 1;
    await p.ask(req);
    expect(decide.ask).toHaveBeenCalledTimes(1);
    expect(fallback.ask).toHaveBeenCalledTimes(2);
    t += 1;
    decide.ask.mockResolvedValueOnce({ engine: 'decide', answers: [], ms: 1 });
    await expect(p.ask(req)).resolves.toMatchObject({ engine: 'decide' });
    expect(decide.ask).toHaveBeenCalledTimes(2);
  });

  it('keys the breaker by question type', async () => {
    const t = 5_000_000;
    const decide = { engine: 'decide' as const, ask: vi.fn().mockRejectedValueOnce(new UpstreamError('slow', 504, 'upstream_504')).mockResolvedValue({ engine: 'decide', answers: [], ms: 1 }) };
    const fallback = { engine: 'chat-json' as const, ask: vi.fn().mockResolvedValue({ engine: 'chat-json', answers: [], ms: 1 }) };
    const p = new d.DecideWithFallback(decide, fallback, () => t);
    await p.ask({ state: 's', questions: [REQ.questions[3]] }); // extract fails → extract down
    await expect(p.ask({ state: 's', questions: [REQ.questions[0]] })).resolves.toMatchObject({ engine: 'decide' }); // noul still on Decide
    await expect(p.ask({ state: 's', questions: [REQ.questions[0], REQ.questions[3]] })).resolves.toMatchObject({ engine: 'chat-json' });
    expect(decide.ask).toHaveBeenCalledTimes(2);
  });

  it('does not trip the breaker on a caller error', async () => {
    const bad = Object.assign(new UpstreamError('bad', 400, 'bad_request'), { code: 'bad_request' });
    const decide = { engine: 'decide' as const, ask: vi.fn().mockRejectedValueOnce(bad).mockResolvedValue({ engine: 'decide', answers: [], ms: 1 }) };
    const fallback = { engine: 'chat-json' as const, ask: vi.fn() };
    const p = new d.DecideWithFallback(decide, fallback);
    await expect(p.ask({ state: 's', questions: [REQ.questions[0]] })).rejects.toBe(bad);
    await p.ask({ state: 's', questions: [REQ.questions[0]] });
    expect(decide.ask).toHaveBeenCalledTimes(2);
    expect(fallback.ask).not.toHaveBeenCalled();
  });
});
