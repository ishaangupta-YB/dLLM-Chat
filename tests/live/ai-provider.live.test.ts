// Live: the provider layer and /api/kb/* against real Mercury (and Cloudflare
// when configured). Small calls only. Skips providers without credentials.
// Run: NODE_USE_ENV_PROXY=1 INCEPTION_API_KEY=... npx vitest run --config tests/live/vitest.live.config.ts ai-provider
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));

const { completeJson, streamModelStep } = await import('@/lib/ai/model-client');
const { DecideAdapter, ChatJsonAdapter } = await import('@/lib/ai/decision');
const { providerConfigured, defaultModelFor } = await import('@/lib/ai/config');

const STATE = 'Invoice 42: Jane Roe paid $120 on 3 March 2026. 😀 日本語 She asks for a refund of the duplicate charge.';
const QUESTIONS = [
  { id: 'billing', type: 'noul' as const, question: 'Is this request about billing?' },
  { id: 'team', type: 'choice' as const, question: 'Which team should handle it?', options: ['Payments and refunds', 'Technical support'] },
  { id: 'urgency', type: 'score' as const, question: 'How urgent is it?', levels: 5 },
  { id: 'amount', type: 'extract' as const, question: 'How much did the customer pay?' },
];

function post(path: string, body: unknown) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', 'x-forwarded-host': 'localhost:3000', 'x-forwarded-for': '10.9.9.9' },
    body: JSON.stringify(body),
  });
}

for (const provider of ['mercury', 'cloudflare'] as const) {
  describe.skipIf(!providerConfigured(provider))(`${provider} provider (live)`, () => {
    const base = { provider, model: defaultModelFor(provider), failover: false, effort: 'instant' as const, maxCompletionTokens: 1_024 };

    it('streams text and reports usage', async () => {
      const r = await streamModelStep({ ...base, messages: [{ role: 'user', content: 'Reply with exactly: pong' }] });
      expect(r.text.toLowerCase()).toContain('pong');
      expect(r.usage.completionTokens).toBeGreaterThan(0);
      expect(r.provider).toBe(provider);
    });

    it('returns parallel tool calls with parseable arguments', async () => {
      const r = await streamModelStep({
        ...base,
        toolChoice: 'required',
        tools: [{ type: 'function', function: { name: 'get_weather', description: 'Weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
        messages: [{ role: 'user', content: 'Weather in Paris and in Rome? Call the tool once per city.' }],
      });
      expect(r.toolCalls.length).toBeGreaterThanOrEqual(1);
      expect(new Set(r.toolCalls.map((c) => c.id)).size).toBe(r.toolCalls.length);
      for (const c of r.toolCalls) expect(() => JSON.parse(c.args)).not.toThrow();
    });

    it('returns schema-valid JSON', async () => {
      const r = await completeJson<{ city: string }>(
        { ...base, messages: [{ role: 'user', content: 'Capital of Italy as JSON {"city": ...}.' }] },
        { schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } },
      );
      expect(r.json.city).toMatch(/rom/i);
    });

    it.runIf(provider === 'mercury')('streams diffusion frames; the step text is the last frame', async () => {
      // Usually the last frame has progress 1.0, but live runs also ended on a
      // 0.0 frame: renderers must lock the canvas on `finish`, not on p === 1.
      const frames: { v: string; p: number }[] = [];
      const r = await streamModelStep({ ...base, diffusing: true, messages: [{ role: 'user', content: 'One sentence about the sea.' }], onDelta: (d) => void (d.type === 'frame' && frames.push(d)) });
      expect(frames.length).toBeGreaterThan(0);
      expect(r.text).toBe(frames[frames.length - 1].v);
      expect(r.finishReason).toBe('stop');
    });

    it.runIf(provider === 'mercury')('Decide answers all four question types with UTF-16 spans', async () => {
      const r = await new DecideAdapter({ headersTimeoutMs: 90_000 }).ask({ state: STATE, questions: QUESTIONS });
      expect(r.engine).toBe('decide');
      const [billing, team, urgency, amount] = r.answers;
      expect(billing).toMatchObject({ type: 'noul' });
      expect(billing.type === 'noul' && billing.p).toBeGreaterThan(0.5);
      expect(team).toMatchObject({ type: 'choice', choice: 'Payments and refunds' });
      expect(urgency.type === 'score' && urgency.score).toBeGreaterThanOrEqual(1);
      expect(urgency.type === 'score' && urgency.score).toBeLessThanOrEqual(5);
      expect(amount.type).toBe('extract');
      for (const s of amount.type === 'extract' ? amount.spans : []) expect(STATE.slice(s.start, s.end)).toBe(s.text);
    });

    it('chat-JSON decisions validate and align', async () => {
      const r = await new ChatJsonAdapter({ provider }).ask({ state: STATE, questions: QUESTIONS });
      expect(r.engine).toBe('chat-json');
      expect(r.answers.map((a) => a.id)).toEqual(QUESTIONS.map((q) => q.id));
      const amount = r.answers[3];
      for (const s of amount.type === 'extract' ? amount.spans : []) expect(STATE.slice(s.start, s.end)).toBe(s.text);
    });

    it('/api/kb/step streams NDJSON ending in finish', async () => {
      const { POST } = await import('@/app/api/kb/step/route');
      const res = await POST(post('/api/kb/step', { provider, model: base.model, effort: 'instant', maxCompletionTokens: 512, messages: [{ role: 'user', content: 'Say hi.' }] }));
      expect(res.status).toBe(200);
      const events = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
      expect(events.at(-1)).toMatchObject({ t: 'finish', provider, model: base.model });
      expect(events.some((e) => e.t === 'text')).toBe(true);
    });

    it('/api/kb/call decide and llm', async () => {
      const { POST } = await import('@/app/api/kb/call/route');
      const d = await (await POST(post('/api/kb/call', { kind: 'decide', provider, state: STATE, questions: QUESTIONS.slice(0, 2) }))).json();
      expect(d.kind).toBe('decide');
      expect(d.answers).toHaveLength(2);
      const l = await (
        await POST(post('/api/kb/call', { kind: 'llm', provider, items: [{ id: 'a', prompt: 'Reply with: ok' }, { id: 'b', prompt: 'Return {"n": 2}', schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false } }] }))
      ).json();
      expect(l.results.map((x: { ok: boolean }) => x.ok)).toEqual([true, true]);
      expect(l.results[1].json).toEqual({ n: 2 });
    });
  });
}
