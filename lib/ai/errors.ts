// Errors shared by every model provider. Isomorphic: no server-only imports,
// so the provider layer, the routes and the tests can all construct and
// inspect them.
import type { ProviderId } from './types';

/**
 * A non-2xx (or unreachable) upstream model API. `status` is what the browser
 * should see; `code` keeps the original upstream status as `upstream_<n>` so
 * retry/failover rules can classify the real failure even when `status` was
 * remapped (e.g. upstream 401 becomes 502 for the browser).
 */
export class UpstreamError extends Error {
  /** Milliseconds the upstream asked us to wait (Retry-After), when given. */
  retryAfterMs?: number;
  provider?: ProviderId;
  /** invalid_json only: the model's last reply text (server-side use; never sent to clients). */
  rawText?: string;

  constructor(
    message: string,
    public status: number,
    public code: string = 'upstream_error',
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/** Reads `status`/`code` defensively: test doubles and foreign errors may lack them. */
function statusOf(err: unknown): number | undefined {
  const s = (err as { status?: unknown })?.status;
  return typeof s === 'number' ? s : undefined;
}

function codeOf(err: unknown): string {
  const c = (err as { code?: unknown })?.code;
  return typeof c === 'string' ? c : '';
}

const LOCAL_CODES = new Set(['network_error', 'upstream_timeout', 'provider_unavailable', 'missing_api_key', 'invalid_json']);

/** The upstream HTTP status behind an error (undefined for network/abort errors). */
export function upstreamStatus(err: unknown): number | undefined {
  const m = /^upstream_(\d{3})$/.exec(codeOf(err));
  if (m) return Number(m[1]);
  // Our own codes carry a status for the browser, not one the upstream sent.
  if (LOCAL_CODES.has(codeOf(err))) return undefined;
  return statusOf(err);
}

export function isAbortError(err: unknown): boolean {
  return (err as { name?: unknown })?.name === 'AbortError';
}

/** Network failures and header timeouts: nothing reached (or came back from) the API. */
export function isNetworkError(err: unknown): boolean {
  const code = codeOf(err);
  if (code === 'network_error' || code === 'upstream_timeout') return true;
  // Raw fetch failures (TypeError: fetch failed) that escaped a transport wrapper.
  return err instanceof TypeError;
}

/**
 * Collapse the error bodies we have seen into one message:
 *   OpenAI / Inception: { error: { message: string | [{ msg }] } }
 *   FastAPI (Decide 422): { detail: [{ msg }] }
 *   Cloudflare v4 envelope: { errors: [{ message, code }], success: false }
 */
export function extractErrorMessage(body: unknown, fallback: string): string {
  if (!body || typeof body !== 'object') return fallback;
  const b = body as Record<string, unknown>;
  if (Array.isArray(b.errors) && b.errors.length) {
    const parts = b.errors
      .map((e) => (e && typeof e === 'object' ? String((e as { message?: unknown }).message ?? '') : String(e)))
      .filter(Boolean);
    if (parts.length) return parts.join('; ');
  }
  const err = (typeof b.error === 'object' && b.error ? b.error : b) as Record<string, unknown>;
  if (typeof b.error === 'string' && b.error.trim()) return b.error;
  const msg = err.message ?? err.detail;
  if (typeof msg === 'string' && msg.trim()) return msg;
  if (Array.isArray(msg)) {
    const parts = msg
      .map((m) => (m && typeof m === 'object' ? String((m as { msg?: unknown }).msg ?? '') : String(m)))
      .filter(Boolean);
    if (parts.length) return parts.join('; ');
  }
  return fallback;
}

/** User-facing text for an upstream status, used when the body says nothing useful. */
export function friendlyStatusMessage(status: number, providerLabel = 'model API'): string {
  switch (status) {
    case 400:
      return `The request was rejected by the ${providerLabel}.`;
    case 401:
    case 403:
      return `The server credentials were rejected by the ${providerLabel}.`;
    case 402:
      return `The ${providerLabel} account is out of credits.`;
    case 404:
      return `The model is not available on the ${providerLabel}.`;
    case 410:
      return `The ${providerLabel} no longer serves this model.`;
    case 413:
      return 'The conversation is too long for this model.';
    case 429:
      return 'Rate limit reached. Please wait a moment and try again.';
    default:
      return status >= 500 ? `The ${providerLabel} is temporarily unavailable. Please try again.` : `Model API error (${status}).`;
  }
}
