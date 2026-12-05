import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDelta } from '@/lib/ai/types';

vi.mock('server-only', () => ({}));
const inception = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/server/inception', () => ({ inceptionFetch: inception.fetch, UpstreamError: class UpstreamError extends Error {} }));

const { parseOpenAiStream, parseCompletion } = await import('@/lib/ai/providers/openai-sse');
const { MercuryProvider, buildMercuryBody } = await import('@/lib/ai/providers/mercury');
const { OpenAiCompatibleProvider } = await import('@/lib/ai/providers/openai-compatible');

/** SSE body from chunk objects, optionally cut into fixed-size network reads. */
function sse(chunks: unknown[], readSize = 0): ReadableStream<Uint8Array> {
  const text = chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  const bytes = new TextEncoder().encode(text);
  const parts: Uint8Array[] = [];
  const n = readSize || bytes.length;
  for (let i = 0; i < bytes.length; i += n) parts.push(bytes.slice(i, i + n));
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(p);
      c.close();
    },
  });
}

async function collect(it: AsyncIterable<ModelDelta>): Promise<ModelDelta[]> {
  const out: ModelDelta[] = [];
  for await (const d of it) out.push(d);
  return out;
}

const usage = { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 3 } };

describe('parseOpenAiStream', () => {
  it('appends text, reports finish and nested usage, survives tiny network reads', async () => {
    const ds = await collect(
      parseOpenAiStream(
        sse([{ choices: [{ delta: { content: 'Hel' } }] }, { choices: [{ delta: { content: 'lo 🌊' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, { choices: [], usage, server_timing: { server_latency_ms: 7 } }], 7),
        { diffusing: false },
      ),
    );
    expect(ds).toEqual([
      { type: 'text', v: 'Hel' },
      { type: 'text', v: 'lo 🌊' },
      { type: 'finish', reason: 'stop' },
      { type: 'usage', usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 2, reasoningTokens: 3, serverLatencyMs: 7 } },
    ]);
  });

  it('emits whole-canvas frames with progress from chunk- or choice-level diffusion_meta', async () => {
    const big = 'x'.repeat(5000);
    const ds = await collect(
      parseOpenAiStream(
        sse([
          { choices: [{ delta: { content: big } }], diffusion_meta: { diffusion_content: true, diffusion_progress: 0 } },
          { choices: [{ delta: { content: 'clean' }, diffusion_meta: { diffusion_progress: 1 } }] },
          { choices: [{ delta: { content: '' }, finish_reason: 'stop' }] },
        ], 1000),
        { diffusing: true },
      ),
    );
    expect(ds).toEqual([{ type: 'frame', v: big, p: 0 }, { type: 'frame', v: 'clean', p: 1 }, { type: 'finish', reason: 'stop' }]);
  });

  it('never leaks reasoning_content / reasoning into text', async () => {
    const ds = await collect(
      parseOpenAiStream(sse([{ choices: [{ delta: { reasoning_content: 'secret plan' } }] }, { choices: [{ delta: { reasoning: 'more' } }] }, { choices: [{ delta: { content: 'answer' } }] }]), { diffusing: false }),
    );
    expect(ds).toEqual([{ type: 'text', v: 'answer' }]);
  });

  it('numbers split tool-call fragments by index and splits Mercury index-0 reuse by id', async () => {
    const ds = await collect(
      parseOpenAiStream(
        sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'get_', arguments: '{"ci' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'weather', arguments: 'ty":"Paris"}' } }] } }] },
          // Quirk: a second call arrives on index 0 with a new id.
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'b', function: { name: 'get_weather', arguments: '{"city":"Rome"}' } }] } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]),
        { diffusing: false },
      ),
    );
    const calls = ds.filter((d) => d.type === 'tool_call');
    expect(calls).toEqual([
      { type: 'tool_call', index: 0, id: 'a', name: 'get_', args: '{"ci' },
      { type: 'tool_call', index: 0, name: 'weather', args: 'ty":"Paris"}' },
      { type: 'tool_call', index: 1, id: 'b', name: 'get_weather', args: '{"city":"Rome"}' },
    ]);
    // finish_reason "stop" is reported as-is (callers detect calls by presence).
    expect(ds.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('turns error and warning chunks into deltas and skips malformed lines', async () => {
    const ds = await collect(parseOpenAiStream(sse(['{not json', { warning: 'temperature reset' }, { error: { message: 'boom' } }]), { diffusing: false }));
    expect(ds).toEqual([{ type: 'warning', message: 'temperature reset' }, { type: 'error', message: 'boom' }]);
  });
});

describe('parseCompletion', () => {
  it('keys non-streamed tool calls by id (Mercury returns index 0 for all)', () => {
    const r = parseCompletion({
      choices: [{ message: { content: null, tool_calls: [{ index: 0, id: 'x', function: { name: 'a', arguments: '{}' } }, { index: 0, id: 'y', function: { name: 'b', arguments: '{"q":1}' } }] }, finish_reason: 'stop' }],
      usage,
    });
    expect(r.toolCalls).toEqual([{ id: 'x', name: 'a', args: '{}' }, { id: 'y', name: 'b', args: '{"q":1}' }]);
    expect(r.finishReason).toBe('stop');
    expect(r.usage.promptTokens).toBe(10);
  });

  it('unwraps the Cloudflare result envelope and the native response shape', () => {
    expect(parseCompletion({ success: true, result: { choices: [{ message: { content: 'hi' } }] } }).text).toBe('hi');
    expect(parseCompletion({ result: { response: 'native' } }).text).toBe('native');
  });
});

describe('MercuryProvider', () => {
  afterEach(() => inception.fetch.mockReset());

  it('builds the same body as the old inline loop, plus effort/temperature mapping', () => {
    const body = buildMercuryBody(
      { model: 'mercury-3', effort: 'instant', maxCompletionTokens: 4096, temperature: 0.2, messages: [{ role: 'user', content: 'hi' }], diffusing: true, tools: [{ type: 'function', function: { name: 't', description: 'd', parameters: { type: 'object' } } }], toolChoice: 'none', extra: { realtime: true } },
      true,
    );
    expect(body).toEqual({
      model: 'mercury-3',
      reasoning_effort: 'instant',
      max_completion_tokens: 4096,
      temperature: 0.5,
      realtime: true,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: true },
      diffusing: true,
      tools: [{ type: 'function', function: { name: 't', description: 'd', parameters: { type: 'object' } } }],
      tool_choice: 'none',
    });
    expect(buildMercuryBody({ model: 'mercury-3', messages: [], diffusing: true }, false)).not.toHaveProperty('diffusing');
  });

  it('streams through inceptionFetch', async () => {
    inception.fetch.mockResolvedValue(new Response(sse([{ choices: [{ delta: { content: 'ok' } }] }])));
    const ds = await collect(new MercuryProvider().streamChat({ model: 'mercury-2', messages: [{ role: 'user', content: 'x' }] }));
    expect(inception.fetch.mock.calls[0][0]).toBe('/chat/completions');
    expect(ds).toEqual([{ type: 'text', v: 'ok' }]);
  });
});

describe('OpenAiCompatibleProvider (Cloudflare preset shape)', () => {
  function provider(fetchImpl: typeof fetch) {
    return new OpenAiCompatibleProvider({ id: 'cloudflare', label: 'Workers AI', config: () => ({ baseUrl: 'https://cf.test/v1', token: 'tok' }), fetchImpl });
  }

  it('always sends max_completion_tokens, maps instant → low, drops diffusion and extras', async () => {
    const f = vi.fn<(u: RequestInfo | URL, i?: RequestInit) => Promise<Response>>(async () => new Response(sse([{ choices: [{ delta: { content: 'hi' } }] }])));
    const ds = await collect(provider(f as unknown as typeof fetch).streamChat({ model: '@cf/openai/gpt-oss-120b', effort: 'instant', messages: [{ role: 'assistant', content: null }], diffusing: true, extra: { realtime: true } } as never));
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://cf.test/v1/chat/completions');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    const body = JSON.parse(init!.body as string);
    expect(body).toMatchObject({ model: '@cf/openai/gpt-oss-120b', reasoning_effort: 'low', max_completion_tokens: 16_384, stream: true, messages: [{ role: 'assistant', content: '' }] });
    expect(body).not.toHaveProperty('diffusing');
    expect(body).not.toHaveProperty('realtime');
    expect(ds).toEqual([{ type: 'text', v: 'hi' }]);
  });

  it('omits effort for models without reasoning levels', () => {
    const body = provider(fetch).buildBody({ model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', effort: 'high', messages: [] }, false);
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body.max_completion_tokens).toBe(4_096);
  });

  it('runs json_schema non-streamed and degrades on "JSON Mode couldn\'t be met"', async () => {
    const bodies: Record<string, unknown>[] = [];
    const f = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      const b = JSON.parse(init!.body as string);
      bodies.push(b);
      if ((b.response_format as { type: string })?.type === 'json_schema') {
        return new Response(JSON.stringify({ errors: [{ message: "JSON Mode couldn't be met", code: 5025 }], success: false }), { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"a":1}' }, finish_reason: 'stop' }] }));
    });
    const rf = { type: 'json_schema' as const, json_schema: { name: 'x', schema: { type: 'object' } } };
    const ds = await collect(provider(f as unknown as typeof fetch).streamChat({ model: '@cf/openai/gpt-oss-20b', messages: [{ role: 'user', content: 'q' }], responseFormat: rf }));
    expect(bodies.map((b) => [b.stream ?? false, (b.response_format as { type: string })?.type])).toEqual([
      [false, 'json_schema'],
      [false, 'json_object'],
    ]);
    expect((bodies[1].messages as { role: string; content: string }[])[0]).toMatchObject({ role: 'system' });
    expect(ds.find((d) => d.type === 'text')).toEqual({ type: 'text', v: '{"a":1}' });
  });

  it('maps errors without echoing auth details and keeps the upstream status in the code', async () => {
    const p = provider((async () => new Response('{"errors":[{"message":"token abc is bad"}]}', { status: 401 })) as unknown as typeof fetch);
    await expect(p.complete({ model: '@cf/openai/gpt-oss-20b', messages: [] })).rejects.toMatchObject({ status: 502, code: 'upstream_401', message: expect.not.stringContaining('abc') });
    const q = provider((async () => new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'retry-after': '2' } })) as unknown as typeof fetch);
    await expect(q.complete({ model: '@cf/openai/gpt-oss-20b', messages: [] })).rejects.toMatchObject({ status: 429, message: 'slow down', retryAfterMs: 2000 });
  });
});
