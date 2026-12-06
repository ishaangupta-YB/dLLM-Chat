// Browser-side model access over the stateless KB routes (report §2):
//   POST /api/kb/step  one streamed root-model step, NDJSON KbStepEvent lines
//   POST /api/kb/call  batched sub-LLM items or decision questions, JSON
// Retries: network errors, 408, 429, 5xx and stream stalls, with full-jitter
// backoff (base 500 ms, cap 8 s, three attempts). Mercury sends no
// Retry-After, so backoff is blind; Retry-After is honoured when present.
// Stall timers: first chunk 8 s, between chunks 10 s.
// meterGateway() wraps any gateway with the egress ledger: every payload that
// carries <doc> segments is recorded before it is sent.
import type { KbCallRequest, KbCallResponse, KbStepEvent, KbStepRequest, ModelGateway } from '../contracts';
import type { EgressLedger } from '../privacy/egress-ledger';
import type { PiiRedactor } from '../guard/pii';
import type { MessageUsage } from '@/lib/types';
import { hashOf } from './hash';

export class GatewayError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  constructor(message: string, opts: { status?: number; retryable: boolean }) {
    super(message);
    this.name = 'GatewayError';
    this.status = opts.status;
    this.retryable = opts.retryable;
  }
}

export interface HttpGatewayOptions {
  /** Prefix for the routes (default '' = same origin). */
  baseUrl?: string;
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  firstChunkMs?: number;
  chunkMs?: number;
  /** Whole-request timeout for /api/kb/call. */
  callTimeoutMs?: number;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: { route: 'step' | 'call'; attempt: number; delayMs: number; reason: string }) => void;
}

const EMPTY_USAGE: MessageUsage = { promptTokens: 0, completionTokens: 0 };

export const isRetryableStatus = (s: number) => s === 408 || s === 429 || s >= 500;

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const e = new Error('The operation was aborted.');
  e.name = 'AbortError';
  return e;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Full jitter: random(0, min(cap, base · 2^attempt)). */
export function backoffDelay(attempt: number, base: number, cap: number, random: () => number): number {
  return Math.floor(random() * Math.min(cap, base * 2 ** attempt));
}

export function createHttpGateway(fetchImpl?: typeof fetch, opts: HttpGatewayOptions = {}): ModelGateway {
  const doFetch: typeof fetch = fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  const base = opts.baseUrl ?? '';
  const attempts = Math.max(1, opts.attempts ?? 3);
  const baseDelay = opts.baseDelayMs ?? 500;
  const maxDelay = opts.maxDelayMs ?? 8_000;
  const firstChunkMs = opts.firstChunkMs ?? 8_000;
  const chunkMs = opts.chunkMs ?? 10_000;
  const callTimeoutMs = opts.callTimeoutMs ?? 60_000;
  const random = opts.random ?? Math.random;
  const sleep = opts.sleep ?? defaultSleep;

  async function withRetry<T>(route: 'step' | 'call', signal: AbortSignal | undefined, attempt: (signal: AbortSignal) => Promise<T>): Promise<T> {
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      if (signal?.aborted) throw abortError(signal);
      const ctl = new AbortController();
      const onAbort = () => ctl.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        return await attempt(ctl.signal);
      } catch (e) {
        last = e;
        if (signal?.aborted) throw abortError(signal);
        const retryable = e instanceof GatewayError ? e.retryable : true; // network errors (TypeError) are retryable
        if (!retryable || i === attempts - 1) throw e;
        const retryAfter = e instanceof GatewayError && (e as GatewayError & { retryAfterMs?: number }).retryAfterMs;
        const delay = retryAfter || backoffDelay(i, baseDelay, maxDelay, random);
        opts.onRetry?.({ route, attempt: i + 1, delayMs: delay, reason: e instanceof Error ? e.message : String(e) });
        await sleep(delay, signal);
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    }
    throw last;
  }

  async function post(path: string, body: unknown, signal: AbortSignal): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (signal.aborted && signal.reason instanceof GatewayError) throw signal.reason;
      throw e;
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 300);
      } catch {
        /* ignore */
      }
      // /api/kb/* answer pre-stream failures with {t:'error', message, retryable}.
      let retryable = isRetryableStatus(res.status);
      try {
        const body = JSON.parse(detail) as { t?: string; message?: string; retryable?: boolean };
        if (body && typeof body.retryable === 'boolean') retryable = body.retryable || retryable;
        if (body?.message) detail = body.message;
      } catch {
        /* not JSON */
      }
      const err = new GatewayError(`${path} failed with ${res.status}${detail ? `: ${detail}` : ''}`, { status: res.status, retryable });
      const ra = res.headers.get('retry-after');
      if (ra && /^\d+$/.test(ra)) (err as GatewayError & { retryAfterMs?: number }).retryAfterMs = Math.min(maxDelay, Number(ra) * 1000);
      throw err;
    }
    return res;
  }

  /** Abort `ctl` with a stall error if `ms` passes without a kick. */
  function stallTimer(ctl: AbortController, what: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => ctl.abort(new GatewayError(`stream stalled: no ${what} for ${ms} ms`, { retryable: true })), ms);
    };
    return { arm, clear: () => timer && clearTimeout(timer) };
  }

  return {
    async step(req: KbStepRequest, onEvent: (e: KbStepEvent) => void, signal?: AbortSignal) {
      return withRetry('step', signal, async (attemptSignal) => {
        const ctl = new AbortController();
        const forward = () => ctl.abort(attemptSignal.reason);
        attemptSignal.addEventListener('abort', forward, { once: true });
        const stall = stallTimer(ctl, 'data');
        stall.arm(firstChunkMs);
        let text = '';
        let frame: string | null = null;
        const toolCalls: { id: string; name: string; args: string }[] = [];
        let usage: MessageUsage = EMPTY_USAGE;
        let finishReason: string | null = null;
        // Once text, a frame or a tool call reached onEvent, a retry would
        // stream the reply a second time into the caller (the server never
        // retries after output either).
        let produced = false;
        try {
          const res = await post('/api/kb/step', req, ctl.signal);
          if (!res.body) throw new GatewayError('/api/kb/step returned no body', { retryable: true });
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          const handle = (line: string) => {
            if (!line.trim()) return;
            let e: KbStepEvent;
            try {
              e = JSON.parse(line) as KbStepEvent;
            } catch {
              return;
            }
            switch (e.t) {
              case 'text':
                text += e.v;
                break;
              case 'frame':
                frame = e.v;
                break;
              case 'tool_call':
                toolCalls.push({ id: e.id, name: e.name, args: e.args });
                break;
              case 'usage':
                usage = e.usage;
                break;
              case 'finish':
                finishReason = e.reason;
                break;
              case 'error':
                throw new GatewayError(e.message, { retryable: e.retryable && !produced });
              case 'ping':
                return;
            }
            if (e.t === 'text' || e.t === 'frame' || e.t === 'tool_call') produced = true;
            onEvent(e);
          };
          for (;;) {
            let chunk: ReadableStreamReadResult<Uint8Array>;
            try {
              chunk = await reader.read();
            } catch (e) {
              if (ctl.signal.aborted && ctl.signal.reason instanceof GatewayError) throw ctl.signal.reason;
              throw e;
            }
            if (chunk.done) break;
            stall.arm(chunkMs);
            buf += decoder.decode(chunk.value, { stream: true });
            let nl: number;
            while ((nl = buf.indexOf('\n')) >= 0) {
              handle(buf.slice(0, nl));
              buf = buf.slice(nl + 1);
            }
          }
          handle(buf + decoder.decode());
        } catch (e) {
          const err = ctl.signal.aborted && ctl.signal.reason instanceof GatewayError ? ctl.signal.reason : e;
          if (produced && !(err instanceof GatewayError && !err.retryable) && !attemptSignal.aborted) {
            throw new GatewayError(err instanceof Error ? err.message : String(err), { retryable: false });
          }
          throw err;
        } finally {
          stall.clear();
          attemptSignal.removeEventListener('abort', forward);
        }
        // Diffusion models stream whole-canvas frames; the last frame is the text.
        return { text: text || frame || '', toolCalls, usage, finishReason };
      });
    },

    async llm(req: Extract<KbCallRequest, { kind: 'llm' }>, signal?: AbortSignal) {
      return withRetry('call', signal, async (attemptSignal) => {
        const ctl = new AbortController();
        const forward = () => ctl.abort(attemptSignal.reason);
        attemptSignal.addEventListener('abort', forward, { once: true });
        const timer = stallTimer(ctl, 'response');
        timer.arm(callTimeoutMs);
        try {
          const res = await post('/api/kb/call', req, ctl.signal);
          const json = (await res.json()) as KbCallResponse;
          if (json.kind !== 'llm') throw new GatewayError('unexpected /api/kb/call response', { retryable: false });
          return json;
        } catch (e) {
          if (ctl.signal.aborted && ctl.signal.reason instanceof GatewayError) throw ctl.signal.reason;
          throw e;
        } finally {
          timer.clear();
          attemptSignal.removeEventListener('abort', forward);
        }
      });
    },

    async decide(req: Extract<KbCallRequest, { kind: 'decide' }>, signal?: AbortSignal) {
      return withRetry('call', signal, async (attemptSignal) => {
        const ctl = new AbortController();
        const forward = () => ctl.abort(attemptSignal.reason);
        attemptSignal.addEventListener('abort', forward, { once: true });
        const timer = stallTimer(ctl, 'response');
        timer.arm(callTimeoutMs);
        try {
          const res = await post('/api/kb/call', req, ctl.signal);
          const json = (await res.json()) as KbCallResponse;
          if (json.kind !== 'decide') throw new GatewayError('unexpected /api/kb/call response', { retryable: false });
          return json;
        } catch (e) {
          if (ctl.signal.aborted && ctl.signal.reason instanceof GatewayError) throw ctl.signal.reason;
          throw e;
        } finally {
          timer.clear();
          attemptSignal.removeEventListener('abort', forward);
        }
      });
    },
  };
}

/** Content-hash cache key for a sub-LLM item (hash(prompt + spans)). */
export const llmCacheKey = (model: string | undefined, system: string | undefined, prompt: string, schema?: unknown) => hashOf('llm', model ?? '', system ?? '', prompt, schema ?? null);

/**
 * Wrap a gateway with the egress ledger. Step requests re-send the whole
 * conversation, so only messages not metered before are counted.
 */
export function meterGateway(inner: ModelGateway, egress: EgressLedger): ModelGateway & { calls: { step: number; llm: number; decide: number } } {
  const seen = new Set<string>();
  const calls = { step: 0, llm: 0, decide: 0 };
  return {
    calls,
    async step(req, onEvent, signal) {
      calls.step++;
      const fresh: string[] = [];
      for (const m of req.messages) {
        const content = typeof m.content === 'string' ? m.content : '';
        if (!content) continue;
        const key = hashOf(m.role, content);
        if (seen.has(key)) continue;
        seen.add(key);
        fresh.push(content);
      }
      egress.meter(fresh.join('\n'), { purpose: 'root-step', model: req.model });
      return inner.step(req, onEvent, signal);
    },
    async llm(req, signal) {
      calls.llm++;
      egress.meter(req.items.map((i) => i.prompt).join('\n'), { purpose: req.items.length > 1 ? 'llm_map' : 'llm', model: req.model });
      return inner.llm(req, signal);
    },
    async decide(req, signal) {
      calls.decide++;
      const gate = req.questions[0]?.id.split(':')[0] ?? 'decide';
      egress.meter(req.state, { purpose: gate });
      return inner.decide(req, signal);
    },
  };
}

/**
 * Last line of PII defence: redact every outbound payload (step messages,
 * sub-model prompts, decision state). Primitives and observations are already
 * redacted; this also covers the opening (document summaries) and gate
 * catalogs. Placeholders are stable per value, so the agent restores them in
 * submissions and the final answer. Only the redactor's configured categories
 * are replaced; consentGateway (lib/kb/privacy/consent.ts) asks before the
 * others leave the device.
 */
export function redactingGateway(inner: ModelGateway, redactor: PiiRedactor): ModelGateway {
  // Checked per call: a sensitive-egress approval can add categories mid-run.
  const r = (s: string) => (redactor.enabled ? redactor.redact(s).text : s);
  return {
    step(req, onEvent, signal) {
      const messages = req.messages.map((m) => (typeof m.content === 'string' && m.content ? { ...m, content: r(m.content) } : m)) as typeof req.messages;
      return inner.step({ ...req, messages }, onEvent, signal);
    },
    llm(req, signal) {
      return inner.llm({ ...req, items: req.items.map((i) => ({ ...i, prompt: r(i.prompt), ...(i.system ? { system: r(i.system) } : {}) })) }, signal);
    },
    decide(req, signal) {
      return inner.decide({ ...req, state: r(req.state) }, signal);
    },
  };
}
