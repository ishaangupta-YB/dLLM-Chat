// Record/replay for /api/kb/* calls (report §6). In record mode every
// response body is stored under hash(route + canonical body); replay serves
// it back, so regression runs are deterministic and cost nothing.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export type ReplayMode = 'live' | 'record' | 'replay';

/** JSON with sorted keys, so semantically equal bodies hash the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Volatile request content that must not change the key: the agent's per-turn
 * footer carries elapsed wall-clock seconds ("[turn 2/10 · 3.4 s · ...]").
 */
export function stableBody(body: string): string {
  return body.replace(/(\[turn \d+\/\d+ · )\d+(?:\.\d+)? s( ·)/g, '$1_ s$2');
}

export function replayKey(route: string, body: string): string {
  body = stableBody(body);
  let parsed: unknown = body;
  try {
    parsed = JSON.parse(body);
  } catch {
    /* hash raw text */
  }
  return createHash('sha256').update(`${route}\n${canonicalJson(parsed)}`).digest('hex').slice(0, 32);
}

export interface ReplayFetchOptions {
  mode: ReplayMode;
  /** Directory of recorded responses. */
  dir: string;
  /** Server base URL for live/record, e.g. http://localhost:3000. */
  baseUrl?: string;
  /** Counts server calls (for the calls-per-question metric). */
  onCall?: (route: string) => void;
}

/** A fetch for the KB gateway: resolves relative /api URLs and records or replays bodies. */
export function createReplayFetch(opts: ReplayFetchOptions): typeof fetch {
  const { mode, dir, baseUrl = 'http://localhost:3000' } = opts;
  if (mode !== 'live') mkdirSync(dir, { recursive: true });
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw, baseUrl);
    const route = url.pathname;
    const body = typeof init?.body === 'string' ? init.body : '';
    opts.onCall?.(route);
    const file = path.join(dir, `${replayKey(route, body)}.json`);
    if (mode === 'replay') {
      if (!existsSync(file)) {
        return new Response(JSON.stringify({ error: { message: `No recording for ${route}` } }), { status: 599 });
      }
      const rec = JSON.parse(readFileSync(file, 'utf8')) as { status: number; contentType: string; body: string };
      return new Response(rec.body, { status: rec.status, headers: { 'content-type': rec.contentType } });
    }
    const headers = new Headers(init?.headers);
    // The KB routes accept same-origin requests only.
    headers.set('origin', url.origin);
    const res = await fetch(url, { ...init, headers });
    if (mode === 'live') return res;
    const text = await res.text();
    const contentType = res.headers.get('content-type') ?? 'application/json';
    writeFileSync(file, JSON.stringify({ route, request: body, status: res.status, contentType, body: text }));
    return new Response(text, { status: res.status, headers: { 'content-type': contentType } });
  }) as typeof fetch;
}
