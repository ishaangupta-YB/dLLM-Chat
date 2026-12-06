import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, CompletionResult, ModelDelta, ModelProvider, ProviderId } from '@/lib/ai/types';

vi.mock('server-only', () => ({}));

const mc = await import('@/lib/ai/model-client');
const { UpstreamError } = await import('@/lib/ai/errors');
const { backoffMs, RETRY } = await import('@/lib/ai/retry');

type Script = (req: ChatRequest, call: number) => AsyncGenerator<ModelDelta> | Promise<CompletionResult>;

/** A fake provider whose behaviour is scripted per call. */
function fake(id: ProviderId, script: Script) {
  const calls: ChatRequest[] = [];
  const p: ModelProvider = {
    id,
    available: () => true,
    streamChat(req) {
      calls.push(req);
      return script(req, calls.length - 1) as AsyncGenerator<ModelDelta>;
    },
    async complete(req) {
      calls.push(req);
      return script(req, calls.length - 1) as Promise<CompletionResult>;
    },
  };
  return { p, calls };
}

const err = (status: number) => new UpstreamError('x', status, `upstream_${status}`);
const netErr = () => new UpstreamError('Could not reach', 502, 'network_error');
const usage = { promptTokens: 1, completionTokens: 2 };
const done = (text: string): CompletionResult => ({ text, toolCalls: [], usage, finishReason: 'stop' });

async function* ok(text: string): AsyncGenerator<ModelDelta> {
  yield { type: 'text', v: text };
  yield { type: 'finish', reason: 'stop' };
  yield { type: 'usage', usage };
}
async function* fail(e: unknown): AsyncGenerator<ModelDelta> {
  throw e;
}
async function* partialThenFail(e: unknown): AsyncGenerator<ModelDelta> {
  yield { type: 'text', v: 'half' };
  throw e;
}

function bothConfigured() {
  vi.stubEnv('INCEPTION_API_KEY', 'k');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 't');
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'acct123');
}

beforeEach(() => {
  vi.stubEnv('INCEPTION_API_KEY', '');
  vi.stubEnv('DLLM_API_KEY', '');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
  vi.stubEnv('CF_TOKEN', '');
  vi.stubEnv('CF_ID', '');
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '');
  vi.stubEnv('CLOUDFLARE_BASE_URL', '');
  vi.stubEnv('MODEL_PROVIDER', '');
  vi.stubEnv('FALLBACK_PROVIDER', '');
  vi.stubEnv('CLOUDFLARE_MODEL', '');
  mc.resetProviderHealth();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  mc.setProviderForTests('mercury', undefined);
  mc.setProviderForTests('cloudflare', undefined);
});

describe('resolveModel', () => {
  it('keeps the requested model when its provider is primary or configured', () => {
    bothConfigured();
    expect(mc.resolveModel('mercury-2').model).toBe('mercury-2');
    expect(mc.resolveModel('@cf/zai-org/glm-5.3')).toMatchObject({ model: '@cf/zai-org/glm-5.3', provider: { id: 'cloudflare' } });
    expect(mc.resolveModel(undefined, { role: 'decision' }).model).toBe('mercury-3');
    expect(mc.resolveModel(undefined, { provider: 'cloudflare', role: 'decision' }).model).toBe('@cf/openai/gpt-oss-20b');
  });

  it('MODEL_PROVIDER=cloudflare moves Mercury models (code mode hard-codes mercury-3) to CLOUDFLARE_MODEL', () => {
    bothConfigured();
    vi.stubEnv('MODEL_PROVIDER', 'cloudflare');
    vi.stubEnv('CLOUDFLARE_MODEL', '@cf/zai-org/glm-5.3');
    expect(mc.resolveModel('mercury-3')).toMatchObject({ model: '@cf/zai-org/glm-5.3', provider: { id: 'cloudflare' } });
  });

  it('substitutes the primary default, with a note, when the model provider has no credentials', () => {
    vi.stubEnv('INCEPTION_API_KEY', 'k');
    const r = mc.resolveModel('@cf/openai/gpt-oss-120b');
    expect(r.model).toBe('mercury-3');
    expect(r.note).toMatch(/not configured/);
  });
});

describe('streamModelStep failover and retry', () => {
  it('fails over to Cloudflare on 5xx before any output, after retrying, and warns', async () => {
    bothConfigured();
    vi.useFakeTimers();
    const m = fake('mercury', () => fail(err(503)));
    const c = fake('cloudflare', () => ok('from cf'));
    mc.setProviderForTests('mercury', m.p);
    mc.setProviderForTests('cloudflare', c.p);
    const deltas: ModelDelta[] = [];
    const pr = mc.streamModelStep({ model: 'mercury-3', messages: [{ role: 'user', content: 'q' }], diffusing: true, extra: { realtime: true }, onDelta: (d) => deltas.push(d) });
    await vi.runAllTimersAsync();
    const r = await pr;
    expect(m.calls).toHaveLength(RETRY.attempts);
    expect(r).toMatchObject({ text: 'from cf', provider: 'cloudflare', model: '@cf/openai/gpt-oss-120b', failedOver: true });
    // The substitute gets no diffusion and no Mercury extras.
    expect(c.calls[0]).toMatchObject({ diffusing: false, extra: undefined });
    expect(deltas[0]).toEqual({ type: 'warning', message: expect.stringMatching(/Mercury is unavailable/) });
  });

  it('fails over immediately (no retries) when the model is gone (410) and skips Mercury afterwards', async () => {
    bothConfigured();
    const m = fake('mercury', () => fail(err(410)));
    const c = fake('cloudflare', () => ok('cf'));
    mc.setProviderForTests('mercury', m.p);
    mc.setProviderForTests('cloudflare', c.p);
    await mc.streamModelStep({ model: 'mercury-3', messages: [] });
    expect(m.calls).toHaveLength(1);
    const again = await mc.streamModelStep({ model: 'mercury-3', messages: [] });
    expect(m.calls).toHaveLength(1);
    expect(again.provider).toBe('cloudflare');
  });

  it('fails over on network errors', async () => {
    bothConfigured();
    vi.useFakeTimers();
    mc.setProviderForTests('mercury', fake('mercury', () => fail(netErr())).p);
    mc.setProviderForTests('cloudflare', fake('cloudflare', () => ok('cf')).p);
    const pr = mc.streamModelStep({ model: 'mercury-3', messages: [] });
    await vi.runAllTimersAsync();
    expect((await pr).provider).toBe('cloudflare');
  });

  it('never retries or fails over once output was produced', async () => {
    bothConfigured();
    const m = fake('mercury', () => partialThenFail(err(503)));
    const c = fake('cloudflare', () => ok('cf'));
    mc.setProviderForTests('mercury', m.p);
    mc.setProviderForTests('cloudflare', c.p);
    await expect(mc.streamModelStep({ model: 'mercury-3', messages: [] })).rejects.toMatchObject({ status: 503 });
    expect(m.calls).toHaveLength(1);
    expect(c.calls).toHaveLength(0);
  });

  it('does not fail over on a 400 (our request is wrong)', async () => {
    bothConfigured();
    const c = fake('cloudflare', () => ok('cf'));
    mc.setProviderForTests('mercury', fake('mercury', () => fail(err(400))).p);
    mc.setProviderForTests('cloudflare', c.p);
    await expect(mc.streamModelStep({ model: 'mercury-3', messages: [] })).rejects.toMatchObject({ code: 'upstream_400' });
    expect(c.calls).toHaveLength(0);
  });

  it('retries 429 with backoff and succeeds on the same provider; FALLBACK_PROVIDER=none disables failover', async () => {
    bothConfigured();
    vi.stubEnv('FALLBACK_PROVIDER', 'none');
    vi.useFakeTimers();
    const m = fake('mercury', (_r, n) => (n < 2 ? fail(err(429)) : ok('third time')));
    mc.setProviderForTests('mercury', m.p);
    const pr = mc.streamModelStep({ model: 'mercury-3', messages: [] });
    await vi.advanceTimersByTimeAsync(RETRY.baseMs * 2 - 1);
    await vi.advanceTimersByTimeAsync(RETRY.capMs);
    const r = await pr;
    expect(r).toMatchObject({ text: 'third time', provider: 'mercury', failedOver: false });
    expect(m.calls).toHaveLength(3);
  });

  it('folds frames (replace), split tool calls and last-wins usage', async () => {
    vi.stubEnv('INCEPTION_API_KEY', 'k');
    mc.setProviderForTests(
      'mercury',
      fake('mercury', async function* () {
        yield { type: 'frame', v: 'n0i$e', p: 0 };
        yield { type: 'frame', v: 'clean', p: 1 };
        yield { type: 'tool_call', index: 0, id: 'a', name: 'f', args: '{"x"' };
        yield { type: 'tool_call', index: 0, args: ':1}' };
        yield { type: 'tool_call', index: 1, name: 'g' };
        yield { type: 'usage', usage: { promptTokens: 1, completionTokens: 1 } };
        yield { type: 'usage', usage: { promptTokens: 5, completionTokens: 9 } };
        yield { type: 'finish', reason: 'stop' };
      }).p,
    );
    const r = await mc.streamModelStep({ model: 'mercury-3', messages: [] });
    expect(r.text).toBe('clean');
    expect(r.toolCalls[0]).toEqual({ id: 'a', name: 'f', args: '{"x":1}' });
    expect(r.toolCalls[1]).toMatchObject({ name: 'g', args: '' });
    expect(r.usage).toEqual({ promptTokens: 5, completionTokens: 9 });
    expect(r.finishReason).toBe('stop');
  });
});

describe('backoff', () => {
  it('is full jitter: random(0, min(cap, base * 2^n))', () => {
    expect(backoffMs(0, () => 0.999)).toBe(499);
    expect(backoffMs(2, () => 0.5)).toBe(1000);
    expect(backoffMs(10, () => 0.999)).toBe(7992);
    expect(backoffMs(3, () => 0)).toBe(0);
  });
});

describe('completeChat / completeJson', () => {
  it('completeChat fails over on 5xx after retries', async () => {
    bothConfigured();
    vi.useFakeTimers();
    mc.setProviderForTests('mercury', fake('mercury', () => Promise.reject(err(502))).p);
    mc.setProviderForTests('cloudflare', fake('cloudflare', () => Promise.resolve(done('cf'))).p);
    const pr = mc.completeChat({ model: 'mercury-3', messages: [] });
    await vi.runAllTimersAsync();
    expect(await pr).toMatchObject({ text: 'cf', failedOver: true });
  });

  it('completeJson repairs once on the provider that answered, and sums usage', async () => {
    vi.stubEnv('INCEPTION_API_KEY', 'k');
    const m = fake('mercury', (_r, n) => Promise.resolve(done(n === 0 ? 'Sure! {"n": "two"}' : '```json\n{"n": 2}\n```')));
    mc.setProviderForTests('mercury', m.p);
    const r = await mc.completeJson<{ n: number }>(
      { model: 'mercury-3', messages: [{ role: 'user', content: 'q' }] },
      { schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false } },
    );
    expect(r.json).toEqual({ n: 2 });
    expect(r.usage.completionTokens).toBe(4);
    expect(m.calls[0].responseFormat).toMatchObject({ type: 'json_schema', json_schema: { strict: true } });
    expect(m.calls[1].messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringMatching(/not valid/) });
  });

  it('completeJson gives up with invalid_json after one repair', async () => {
    vi.stubEnv('INCEPTION_API_KEY', 'k');
    mc.setProviderForTests('mercury', fake('mercury', () => Promise.resolve(done('nope'))).p);
    await expect(mc.completeJson({ model: 'mercury-3', messages: [] }, {})).rejects.toMatchObject({ code: 'invalid_json', status: 502, rawText: 'nope' });
  });
});

describe('fromLegacyRequest', () => {
  it('maps the record runAgent callers build and keeps the rest as extras', () => {
    expect(mc.fromLegacyRequest({ model: 'mercury-3', reasoning_effort: 'low', max_completion_tokens: 4096, temperature: 0.75, realtime: true })).toEqual({
      model: 'mercury-3',
      effort: 'low',
      maxCompletionTokens: 4096,
      temperature: 0.75,
      extra: { realtime: true },
    });
  });
});
