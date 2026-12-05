// Retry and failover rules for model calls.
//
//   retry    (same provider, full-jitter backoff): 408, 429, 5xx, network
//   failover (next provider, only before any output): network, 5xx, 404 and
//            410 (model gone), missing credentials, and the Mercury shutdown
//   neither:  400/413/422 (our request is wrong), 401/403/402 before the
//            shutdown date (configuration problem the operator must see)
//
// Full jitter (AWS architecture blog, "Exponential Backoff And Jitter"):
// sleep = random(0, min(cap, base * 2^attempt)). It spreads retries from many
// clients better than equal or decorrelated jitter for the same work.
import { isAbortError, isNetworkError, upstreamStatus } from './errors';
import type { ProviderId } from './types';
import { MERCURY_SHUTDOWN_AT } from './config';

export const RETRY = { attempts: 3, baseMs: 500, capMs: 8_000 } as const;

export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(RETRY.capMs, RETRY.baseMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}

export function isRetryable(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (isNetworkError(err)) return true;
  const s = upstreamStatus(err);
  return s === 408 || s === 429 || (s !== undefined && s >= 500 && s <= 599);
}

/** The provider is gone for good (model removed, API shut down, no credentials). */
export function isGone(err: unknown, provider?: ProviderId, now = Date.now()): boolean {
  const code = (err as { code?: unknown })?.code;
  if (code === 'missing_api_key' || code === 'provider_unavailable') return true;
  const s = upstreamStatus(err);
  if (s === 404 || s === 410) return true;
  const message = String((err as { message?: unknown })?.message ?? '');
  if (provider === 'mercury') {
    if (/wind[- ]?down|shut ?down|discontinued|no longer (available|serving)/i.test(message)) return true;
    // After the wind-down the API may answer with auth/billing errors for every key.
    if (now >= MERCURY_SHUTDOWN_AT && (s === 401 || s === 402 || s === 403)) return true;
  }
  return false;
}

export function shouldFailover(err: unknown, provider?: ProviderId): boolean {
  if (isAbortError(err)) return false;
  if (isNetworkError(err) || isGone(err, provider)) return true;
  const s = upstreamStatus(err);
  return s !== undefined && s >= 500 && s <= 599;
}

/** Abortable sleep; rejects with an AbortError when the signal fires. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(): Error {
  const e = new Error('The operation was aborted.');
  e.name = 'AbortError';
  return e;
}

/** Delay before retry number `attempt` (0-based), honouring Retry-After within the cap. */
export function retryDelay(err: unknown, attempt: number, random?: () => number): number {
  const hinted = (err as { retryAfterMs?: unknown })?.retryAfterMs;
  if (typeof hinted === 'number' && Number.isFinite(hinted) && hinted >= 0) return Math.min(hinted, RETRY.capMs);
  return backoffMs(attempt, random);
}

/**
 * Run `fn` with retries for transient failures. `fn` receives the attempt
 * number. Use only for calls that produce nothing before they resolve
 * (non-streamed); streamed steps apply the same rules inline because a retry
 * after the first delta would duplicate output.
 */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (signal?.aborted || attempt >= RETRY.attempts - 1 || !isRetryable(err)) throw err;
      await sleep(retryDelay(err, attempt), signal);
    }
  }
}
