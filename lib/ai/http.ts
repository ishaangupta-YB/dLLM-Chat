// JSON POST with a response-headers timeout, for OpenAI-compatible providers.
// Mirrors inceptionFetch (lib/server/inception.ts): the timer only covers the
// wait for headers, so long streams are never cut off, and the caller's
// signal (client disconnect) aborts the upstream request. Request bodies are
// never logged; errors carry only the upstream message and status.
import type { ProviderId } from './types';
import { UpstreamError, extractErrorMessage, friendlyStatusMessage } from './errors';

export interface PostJsonOptions {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal?: AbortSignal;
  headersTimeoutMs?: number;
  provider: ProviderId;
  /** Human name for messages, e.g. "Cloudflare Workers AI". */
  label: string;
  fetchImpl?: typeof fetch;
}

function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

export async function postJson(o: PostJsonOptions): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, o.headersTimeoutMs ?? 30_000);
  const onAbort = () => controller.abort();
  if (o.signal?.aborted) controller.abort();
  else o.signal?.addEventListener('abort', onAbort, { once: true });

  let res: Response;
  try {
    res = await (o.fetchImpl ?? fetch)(o.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...o.headers },
      body: JSON.stringify(o.body),
      signal: controller.signal,
      cache: 'no-store',
    });
  } catch (err) {
    if (timedOut) throw tag(new UpstreamError(`The ${o.label} took too long to respond. Please try again.`, 504, 'upstream_timeout'), o.provider);
    if ((err as Error)?.name === 'AbortError' || o.signal?.aborted) throw err;
    throw tag(new UpstreamError(`Could not reach the ${o.label}.`, 502, 'network_error'), o.provider);
  } finally {
    // The abort listener stays registered: a client disconnect must also stop
    // the body stream that is read after this function returns.
    clearTimeout(timer);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* non-JSON error body */
    }
    // Do not echo auth failure details: they can describe the credential.
    const auth = res.status === 401 || res.status === 403;
    const message = auth ? friendlyStatusMessage(res.status, o.label) : extractErrorMessage(parsed, friendlyStatusMessage(res.status, o.label));
    // Upstream auth failures become 502 so the browser does not think *it* is unauthenticated.
    const err = tag(new UpstreamError(message, auth ? 502 : res.status, `upstream_${res.status}`), o.provider);
    err.retryAfterMs = retryAfterMs(res);
    throw err;
  }
  return res;
}

function tag(err: UpstreamError, provider: ProviderId): UpstreamError {
  err.provider = provider;
  return err;
}
