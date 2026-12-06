// HTTP gateway over /api/kb/step (NDJSON) and /api/kb/call: retries with
// full-jitter backoff, Retry-After, stall timers, error bodies, metering.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KbStepRequest } from '@/lib/kb/contracts';
import { backoffDelay, createHttpGateway, GatewayError, meterGateway, redactingGateway } from '@/lib/kb/rlm/gateway';
import { EgressLedger } from '@/lib/kb/privacy/egress-ledger';
import { PiiRedactor } from '@/lib/kb/guard/pii';
import { wrapDoc } from '@/lib/kb/guard/spotlight';

const enc = new TextEncoder();
const req: KbStepRequest = { model: 'mercury-3', messages: [{ role: 'user', content: 'hi' }] };

/** A streamed NDJSON response; `chunks` entries are lines or delays ({wait: ms}). Honours abort. */
function ndjson(chunks: (object | { wait: number })[], signal?: AbortSignal | null): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      const onAbort = () => c.error(signal?.reason ?? new Error('aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });
      for (const ch of chunks) {
        if ('wait' in ch) await new Promise((r) => setTimeout(r, (ch as { wait: number }).wait));
        else c.enqueue(enc.encode(JSON.stringify(ch) + '\n'));
        if (signal?.aborted) return;
      }
      signal?.removeEventListener('abort', onAbort);
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
}

const instant = { sleep: async () => {}, random: () => 0.5 };

afterEach(() => {
  vi.useRealTimers();
});

describe('createHttpGateway', () => {
  it('parses NDJSON text, tool calls, usage and finish', async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      ndjson(
        [
          { t: 'text', v: 'Hel' },
          { t: 'text', v: 'lo' },
          { t: 'tool_call', id: 't1', name: 'kb_grep', args: '{}' },
          { t: 'usage', usage: { promptTokens: 3, completionTokens: 2 } },
          { t: 'finish', reason: 'stop', provider: 'mercury', model: 'mercury-3' },
        ],
        init?.signal,
      ),
    );
    const gw = createHttpGateway(fetchImpl as typeof fetch, instant);
    const seen: string[] = [];
    const r = await gw.step(req, (e) => seen.push(e.t));
    expect(r).toEqual({ text: 'Hello', toolCalls: [{ id: 't1', name: 'kb_grep', args: '{}' }], usage: { promptTokens: 3, completionTokens: 2 }, finishReason: 'stop' });
    expect(seen).toEqual(['text', 'text', 'tool_call', 'usage', 'finish']);
    expect(String(fetchImpl.mock.calls[0][0])).toBe('/api/kb/step');
  });

  it('uses the last diffusion frame when no text deltas arrive (locked on finish)', async () => {
    const fetchImpl = async (_u: RequestInfo | URL, init?: RequestInit) =>
      ndjson(
        [
          { t: 'frame', v: 'x?? ?', p: 0.5 },
          { t: 'frame', v: 'final text', p: 1 },
          { t: 'finish', reason: 'stop', provider: 'mercury', model: 'mercury-3' },
        ],
        init?.signal,
      );
    const r = await createHttpGateway(fetchImpl as typeof fetch, instant).step(req, () => {});
    expect(r.text).toBe('final text');
  });

  it('retries 5xx and network errors with full-jitter backoff, then succeeds', async () => {
    let n = 0;
    const fetchImpl = async (_u: RequestInfo | URL, init?: RequestInit) => {
      n++;
      if (n === 1) return new Response(JSON.stringify({ t: 'error', message: 'upstream down', retryable: true }), { status: 503 });
      if (n === 2) throw new TypeError('fetch failed');
      return ndjson([{ t: 'text', v: 'ok' }], init?.signal);
    };
    const delays: number[] = [];
    const gw = createHttpGateway(fetchImpl as typeof fetch, { ...instant, baseDelayMs: 500, onRetry: (i) => delays.push(i.delayMs) });
    const r = await gw.step(req, () => {});
    expect(r.text).toBe('ok');
    expect(n).toBe(3);
    expect(delays).toEqual([backoffDelay(0, 500, 8000, () => 0.5), backoffDelay(1, 500, 8000, () => 0.5)]);
    expect(delays).toEqual([250, 500]);
  });

  it('does not retry once text was streamed to the caller', async () => {
    let n = 0;
    const fetchImpl = async (_u: RequestInfo | URL, init?: RequestInit) => {
      n++;
      return ndjson([{ t: 'text', v: 'partial ' }, { t: 'error', message: 'upstream reset', retryable: true }], init?.signal);
    };
    const seen: string[] = [];
    const err = await createHttpGateway(fetchImpl as typeof fetch, instant)
      .step(req, (e) => e.t === 'text' && seen.push(e.v))
      .catch((e) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).retryable).toBe(false);
    expect(n).toBe(1);
    expect(seen).toEqual(['partial ']);
  });

  it('ignores keep-alive pings and passes warnings through', async () => {
    const fetchImpl = async (_u: RequestInfo | URL, init?: RequestInit) =>
      ndjson(
        [
          { t: 'ping' },
          { t: 'warning', message: 'Mercury is unavailable; answering with GPT-OSS 120B.' },
          { t: 'text', v: 'ok' },
          { t: 'finish', reason: 'stop', provider: 'cloudflare', model: '@cf/openai/gpt-oss-120b' },
        ],
        init?.signal,
      );
    const seen: string[] = [];
    const r = await createHttpGateway(fetchImpl as typeof fetch, instant).step(req, (e) => seen.push(e.t));
    expect(r.text).toBe('ok');
    expect(seen).toEqual(['warning', 'text', 'finish']);
  });

  it('does not retry a non-retryable error body, and reports its message', async () => {
    let n = 0;
    const fetchImpl = async () => {
      n++;
      return new Response(JSON.stringify({ t: 'error', message: 'unknown model', retryable: false }), { status: 400 });
    };
    const gw = createHttpGateway(fetchImpl as typeof fetch, instant);
    await expect(gw.step(req, () => {})).rejects.toThrow(/400: unknown model/);
    expect(n).toBe(1);
  });

  it('a 400 with retryable: true in the body is retried', async () => {
    let n = 0;
    const fetchImpl = async (_u: RequestInfo | URL, init?: RequestInit) => {
      n++;
      return n < 2 ? new Response(JSON.stringify({ t: 'error', message: 'busy', retryable: true }), { status: 400 }) : ndjson([{ t: 'text', v: 'ok' }], init?.signal);
    };
    const r = await createHttpGateway(fetchImpl as typeof fetch, instant).step(req, () => {});
    expect(r.text).toBe('ok');
  });

  it('honours Retry-After (capped)', async () => {
    let n = 0;
    const fetchImpl = async (_u: RequestInfo | URL, init?: RequestInit) => {
      n++;
      return n === 1 ? new Response('slow down', { status: 429, headers: { 'retry-after': '3' } }) : ndjson([{ t: 'text', v: 'ok' }], init?.signal);
    };
    const delays: number[] = [];
    await createHttpGateway(fetchImpl as typeof fetch, { ...instant, onRetry: (i) => delays.push(i.delayMs) }).step(req, () => {});
    expect(delays).toEqual([3000]);
  });

  it('gives up after the attempt limit', async () => {
    const fetchImpl = vi.fn(async () => new Response('boom', { status: 500 }));
    await expect(createHttpGateway(fetchImpl as typeof fetch, { ...instant, attempts: 3 }).step(req, () => {})).rejects.toBeInstanceOf(GatewayError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('aborts a stream with no first chunk after 8 s and retries (fake timers)', async () => {
    vi.useFakeTimers();
    let n = 0;
    const fetchImpl = async (_u: RequestInfo | URL, init?: RequestInit) => {
      n++;
      return n === 1 ? ndjson([{ wait: 60_000 }, { t: 'text', v: 'late' }], init?.signal) : ndjson([{ t: 'text', v: 'fresh' }], init?.signal);
    };
    const reasons: string[] = [];
    const gw = createHttpGateway(fetchImpl as typeof fetch, { random: () => 0, onRetry: (i) => reasons.push(i.reason) });
    const p = gw.step(req, () => {});
    await vi.advanceTimersByTimeAsync(7_999);
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(2);
    await vi.advanceTimersByTimeAsync(10);
    const r = await p;
    expect(r.text).toBe('fresh');
    expect(reasons[0]).toMatch(/stalled: no data for 8000 ms/);
  });

  it('aborts a stream that stalls 10 s between chunks; no retry after text was streamed', async () => {
    vi.useFakeTimers();
    let n = 0;
    const fetchImpl = async (_u: RequestInfo | URL, init?: RequestInit) => {
      n++;
      return n === 1 ? ndjson([{ t: 'text', v: 'part' }, { wait: 9_000 }, { t: 'text', v: 'ial' }, { wait: 30_000 }], init?.signal) : ndjson([{ t: 'text', v: 'retry' }], init?.signal);
    };
    const reasons: string[] = [];
    const gw = createHttpGateway(fetchImpl as typeof fetch, { random: () => 0, onRetry: (i) => reasons.push(i.reason) });
    const p = gw.step(req, () => {}).catch((e) => e);
    await vi.advanceTimersByTimeAsync(9_500);
    expect(n).toBe(1); // 9 s gap is within the 10 s chunk timer
    await vi.advanceTimersByTimeAsync(10_100);
    const err = await p;
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).message).toMatch(/no data for 10000 ms/);
    expect((err as GatewayError).retryable).toBe(false);
    expect(n).toBe(1);
    expect(reasons).toHaveLength(0);
  });

  it('a caller abort is not retried', async () => {
    const ctl = new AbortController();
    const fetchImpl = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      queueMicrotask(() => ctl.abort(new Error('user stop')));
      return ndjson([{ wait: 50 }, { t: 'text', v: 'x' }], init?.signal);
    });
    await expect(createHttpGateway(fetchImpl as typeof fetch, instant).step(req, () => {}, ctl.signal)).rejects.toThrow(/user stop/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('posts llm and decide calls to /api/kb/call', async () => {
    const bodies: unknown[] = [];
    const fetchImpl = async (u: RequestInfo | URL, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body));
      bodies.push(b);
      expect(String(u)).toBe('/api/kb/call');
      return Response.json(b.kind === 'llm' ? { kind: 'llm', results: [{ id: 'a', ok: true, text: 'x' }], provider: 'mercury', model: 'mercury-3' } : { kind: 'decide', engine: 'decide', answers: [], ms: 1 });
    };
    const gw = createHttpGateway(fetchImpl as typeof fetch, instant);
    expect((await gw.llm({ kind: 'llm', items: [{ id: 'a', prompt: 'p' }] })).results[0].text).toBe('x');
    expect((await gw.decide({ kind: 'decide', state: 's', questions: [] })).engine).toBe('decide');
    expect(bodies).toHaveLength(2);
  });
});

describe('meterGateway / redactingGateway', () => {
  it('meters only new step messages and doc text, and counts calls', async () => {
    const egress = new EgressLedger({ runId: 'r', now: () => 1 });
    const inner = {
      step: async () => ({ text: '', toolCalls: [], usage: { promptTokens: 0, completionTokens: 0 }, finishReason: 'stop' }),
      llm: async () => ({ kind: 'llm' as const, results: [], provider: 'mercury' as const, model: 'm' }),
      decide: async () => ({ kind: 'decide' as const, engine: 'local' as const, answers: [], ms: 0 }),
    };
    const gw = meterGateway(inner, egress);
    const doc = wrapDoc({ id: 'turn1', docs: ['d1'], text: 'secret document text' });
    const m1 = [{ role: 'user' as const, content: `task\n${doc}` }];
    await gw.step({ model: 'm', messages: m1 }, () => {});
    const first = egress.total;
    expect(first).toBe('secret document text'.length);
    await gw.step({ model: 'm', messages: [...m1, { role: 'assistant' as const, content: 'ok' }] }, () => {});
    expect(egress.total).toBe(first); // re-sent history is not metered twice
    await gw.decide({ kind: 'decide', state: wrapDoc({ id: 'S1', docs: ['d2'], text: 'abc' }), questions: [{ id: 'G11:s1', type: 'noul', question: 'q' }] });
    expect(egress.entries().at(-1)).toMatchObject({ purpose: 'G11', chars: 3, docIds: ['d2'] });
    expect(gw.calls).toEqual({ step: 2, llm: 0, decide: 1 });
  });

  it('redacts PII in every outbound payload', async () => {
    const sent: string[] = [];
    const inner = {
      step: async (r: KbStepRequest) => (sent.push(JSON.stringify(r)), { text: '', toolCalls: [], usage: { promptTokens: 0, completionTokens: 0 }, finishReason: 'stop' }),
      llm: async (r: unknown) => (sent.push(JSON.stringify(r)), { kind: 'llm' as const, results: [], provider: 'mercury' as const, model: 'm' }),
      decide: async (r: unknown) => (sent.push(JSON.stringify(r)), { kind: 'decide' as const, engine: 'local' as const, answers: [], ms: 0 }),
    };
    const red = new PiiRedactor(true);
    const gw = redactingGateway(inner, red);
    await gw.step({ model: 'm', messages: [{ role: 'user', content: 'mail jan@example.com or +31 6 1234 5678' }] }, () => {});
    await gw.llm({ kind: 'llm', items: [{ id: 'a', prompt: 'jan@example.com' }] });
    await gw.decide({ kind: 'decide', state: 'call +31 6 1234 5678', questions: [] });
    const all = sent.join('\n');
    expect(all).not.toMatch(/jan@example\.com|1234 5678/);
    expect(all).toContain('[EMAIL_1]');
    expect(all).toContain('[PHONE_1]');
    expect(red.restore('reach [EMAIL_1]')).toBe('reach jan@example.com');
  });
});
