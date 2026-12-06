import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { KbStepEvent } from '@/lib/kb/contracts';

vi.mock('server-only', () => ({}));
const inception = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/server/inception', () => ({ inceptionFetch: inception.fetch, UpstreamError: class UpstreamError extends Error {} }));

const step = await import('@/app/api/kb/step/route');
const call = await import('@/app/api/kb/call/route');
const { resetKbBuckets, takeTokens } = await import('@/lib/server/kb-guard');
const { resetProviderHealth } = await import('@/lib/ai/model-client');
const { UpstreamError } = await import('@/lib/ai/errors');
const { KB_LIMITS } = await import('@/lib/kb/contracts');

let ip = 0;
function req(path: string, body: unknown, headers: Record<string, string> = {}) {
  ip++;
  return new NextRequest(`http://localhost:3000${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', 'x-forwarded-host': 'localhost:3000', 'x-forwarded-for': `10.1.0.${ip}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function sse(chunks: unknown[]): Response {
  return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n');
}

async function ndjson(res: Response): Promise<KbStepEvent[]> {
  return (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const KB_READ = { type: 'function', function: { name: 'kb_read', description: 'Read a span.', parameters: { type: 'object', properties: { docId: { type: 'string' } } } } };
const stepBody = { model: 'mercury-3', effort: 'low', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'q' }] };

beforeEach(() => {
  vi.stubEnv('INCEPTION_API_KEY', 'k');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
  vi.stubEnv('CF_TOKEN', '');
  vi.stubEnv('CF_ID', '');
  vi.stubEnv('MODEL_PROVIDER', '');
  resetKbBuckets();
  resetProviderHealth();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  inception.fetch.mockReset();
});

describe('kb guard', () => {
  it('rejects foreign origins and requests without an origin', async () => {
    const res = await step.POST(req('/api/kb/step', stepBody, { origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ t: 'error', message: 'Forbidden origin.', retryable: false });
    const bare = new NextRequest('http://localhost:3000/api/kb/call', { method: 'POST', body: '{}' });
    expect((await call.POST(bare)).status).toBe(403);
    expect(inception.fetch).not.toHaveBeenCalled();
  });

  it('caps body bytes even when Content-Length is absent or lies', async () => {
    const big = JSON.stringify({ ...stepBody, messages: [{ role: 'user', content: 'x'.repeat(KB_LIMITS.stepBodyBytes) }] });
    const res = await step.POST(req('/api/kb/step', big));
    expect(res.status).toBe(413);
    const lying = await call.POST(req('/api/kb/call', 'x'.repeat(KB_LIMITS.callBodyBytes + 10), { 'content-length': '10' }));
    expect(lying.status).toBe(413);
  });

  it('allows only KB_TOOL_ALLOWLIST tools and registry models', async () => {
    const bad = await step.POST(req('/api/kb/step', { ...stepBody, tools: [{ ...KB_READ, function: { ...KB_READ.function, name: 'run_shell' } }] }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).message).toMatch(/not allowed/);
    const model = await step.POST(req('/api/kb/step', { ...stepBody, model: '@cf/some/expensive-model' }));
    expect(model.status).toBe(400);
    const extra = await step.POST(req('/api/kb/step', { ...stepBody, maxCompletionTokens: KB_LIMITS.maxCompletionTokens + 1 }));
    expect(extra.status).toBe(400);
    expect(inception.fetch).not.toHaveBeenCalled();
  });

  it('rate limits per IP with a token bucket and Retry-After', async () => {
    for (let i = 0; i < 20; i++) expect(takeTokens('kb:step:10.9.9.9', { capacity: 20, refillPerSec: 2 }, 1, 1000).ok).toBe(true);
    expect(takeTokens('kb:step:10.9.9.9', { capacity: 20, refillPerSec: 2 }, 1, 1000)).toEqual({ ok: false, retryAfterMs: 500 });
    expect(takeTokens('kb:step:10.9.9.9', { capacity: 20, refillPerSec: 2 }, 1, 1600).ok).toBe(true);

    const fixed = { 'x-forwarded-for': '10.2.2.2' };
    let last: Response | undefined;
    for (let i = 0; i < 21; i++) last = await step.POST(req('/api/kb/step', '{', fixed));
    expect(last!.status).toBe(429);
    expect(last!.headers.get('Retry-After')).toBeTruthy();
    expect(await last!.json()).toMatchObject({ t: 'error', retryable: true });
  });
});

describe('/api/kb/step', () => {
  it('streams NDJSON: text, complete allowlisted tool calls, usage, finish with provider/model', async () => {
    inception.fetch.mockResolvedValue(
      sse([
        { choices: [{ delta: { content: 'Let me read.' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'kb_read', arguments: '{"docId"' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"d1"}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'kb_secret', arguments: '{}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 4 } },
      ]),
    );
    const res = await step.POST(req('/api/kb/step', { ...stepBody, tools: [KB_READ], toolChoice: 'auto', diffusing: false }));
    expect(res.headers.get('content-type')).toMatch(/ndjson/);
    const ev = await ndjson(res);
    expect(ev).toEqual([
      { t: 'text', v: 'Let me read.' },
      { t: 'tool_call', id: 'c1', name: 'kb_read', args: '{"docId":"d1"}' },
      { t: 'usage', usage: expect.objectContaining({ promptTokens: 9, completionTokens: 4 }) },
      { t: 'finish', reason: 'stop', provider: 'mercury', model: 'mercury-3' },
    ]);
    const body = inception.fetch.mock.calls[0][1];
    expect(body).toMatchObject({ model: 'mercury-3', reasoning_effort: 'low', tool_choice: 'auto', stream: true });
    expect(body.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(['kb_read']);
  });

  it('emits frames only when diffusing on a diffusion model', async () => {
    inception.fetch.mockResolvedValue(sse([{ choices: [{ delta: { content: 'n0!se' } }], diffusion_meta: { diffusion_progress: 0 } }, { choices: [{ delta: { content: 'clean' } }], diffusion_meta: { diffusion_progress: 1 } }]));
    const ev = await ndjson(await step.POST(req('/api/kb/step', { ...stepBody, diffusing: true })));
    expect(ev.slice(0, 2)).toEqual([{ t: 'frame', v: 'n0!se', p: 0 }, { t: 'frame', v: 'clean', p: 1 }]);
    expect(inception.fetch.mock.calls[0][1].diffusing).toBe(true);
  });

  it('maps upstream failures to a final error event with retryable', async () => {
    inception.fetch.mockRejectedValue(new UpstreamError('bad request', 400, 'upstream_400'));
    const ev = await ndjson(await step.POST(req('/api/kb/step', stepBody)));
    expect(ev).toEqual([{ t: 'error', message: 'bad request', retryable: false }]);
  });
});

describe('/api/kb/call', () => {
  it('llm: runs items, validates schema items, and reports per-item failures without failing the batch', async () => {
    inception.fetch.mockImplementation(async (_p: string, body: { messages: { content: string }[]; response_format?: unknown }) => {
      const prompt = body.messages.at(-1)!.content;
      if (prompt === 'boom') throw new UpstreamError('The request was rejected.', 400, 'upstream_400');
      const content = body.response_format ? '{"n": 2}' : `echo ${prompt}`;
      return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    const res = await call.POST(
      req('/api/kb/call', {
        kind: 'llm',
        items: [
          { id: 'a', prompt: 'hi', system: 'be brief' },
          { id: 'b', prompt: 'boom' },
          { id: 'c', prompt: 'json please', schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false } },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ kind: 'llm', provider: 'mercury', model: 'mercury-3' });
    expect(json.results).toEqual([
      { id: 'a', ok: true, text: 'echo hi', usage: expect.any(Object) },
      { id: 'b', ok: false, error: 'The request was rejected.' },
      { id: 'c', ok: true, text: '{"n": 2}', json: { n: 2 }, usage: expect.any(Object) },
    ]);
    expect(inception.fetch.mock.calls[0][1]).toMatchObject({ reasoning_effort: 'instant' });
    expect(inception.fetch.mock.calls[0][1]).not.toHaveProperty('stream');
  });

  it('llm: caps items per call and item size', async () => {
    const many = Array.from({ length: KB_LIMITS.llmItemsPerCall + 1 }, (_, i) => ({ id: `i${i}`, prompt: 'p' }));
    expect((await call.POST(req('/api/kb/call', { kind: 'llm', items: many }))).status).toBe(400);
    expect((await call.POST(req('/api/kb/call', { kind: 'llm', items: [{ id: 'a', prompt: 'x'.repeat(KB_LIMITS.llmItemChars + 1) }] }))).status).toBe(400);
    expect((await call.POST(req('/api/kb/call', { kind: 'llm', items: [{ id: 'a', prompt: 'x' }, { id: 'a', prompt: 'y' }] }))).status).toBe(400);
  });

  it('decide: uses Mercury Decide and returns typed answers', async () => {
    inception.fetch.mockResolvedValue(new Response(JSON.stringify({ answers: { q1: { type: 'noul', noul: 0.8 } }, usage: { input_tokens: 5, output_tokens: 0 } })));
    const res = await call.POST(req('/api/kb/call', { kind: 'decide', state: 'The sky is blue.', questions: [{ id: 'q1', type: 'noul', question: 'Is the sky blue?' }] }));
    const json = await res.json();
    expect(json).toMatchObject({ kind: 'decide', engine: 'decide', answers: [{ id: 'q1', type: 'noul', p: 0.8 }], usage: { promptTokens: 5 } });
    expect(inception.fetch.mock.calls[0][0]).toBe('/decisions');
  });

  it('decide: rejects too many questions or an oversized state', async () => {
    const qs = Array.from({ length: KB_LIMITS.decideQuestions + 1 }, (_, i) => ({ id: `q${i}`, type: 'noul', question: 'q' }));
    expect((await call.POST(req('/api/kb/call', { kind: 'decide', state: 's', questions: qs }))).status).toBe(400);
    expect((await call.POST(req('/api/kb/call', { kind: 'decide', state: 'x'.repeat(KB_LIMITS.decideStateChars + 1), questions: qs.slice(0, 1) }))).status).toBe(400);
  });
});
