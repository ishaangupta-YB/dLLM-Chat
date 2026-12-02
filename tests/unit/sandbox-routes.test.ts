import { createHash } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('e2b', () => ({ Sandbox: class {} }));
vi.mock('@e2b/desktop', () => ({ Sandbox: class {} }));
vi.mock('@vercel/global-config', () => ({ get: async () => undefined }));

let ledger: typeof import('@/lib/sandbox/ledger');
let quota: typeof import('@/lib/sandbox/quota');
let mock: typeof import('@/lib/sandbox/mock');

const env = process.env as Record<string, string | undefined>;
const KEYS = ['WEBHOOK_KEY', 'E2B_WEBHOOK_SECRET', 'CRON_SECRET', 'SANDBOX_KEY', 'E2B_API_KEY', 'SANDBOX_OPEN', 'SANDBOX_MOCK', 'SANDBOX_ACCESS_CODE'];
const saved: Record<string, string | undefined> = {};
const OWNER = 'r'.repeat(32);

beforeAll(async () => {
  env.SANDBOX_TOKEN_SECRET = 'test-root-secret-0123456789-abcdefghijkl';
  for (const k of KEYS) saved[k] = env[k];
  ledger = await import('@/lib/sandbox/ledger');
  quota = await import('@/lib/sandbox/quota');
  mock = await import('@/lib/sandbox/mock');
});

beforeEach(() => {
  for (const k of KEYS) delete env[k];
  ledger.resetLedger();
  mock.resetMockStore();
  quota.resetCreateBuckets();
  quota.setBackendForTests(mock.mockBackend);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete env[k];
    else env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

const sign = (secret: string, body: string) => createHash('sha256').update(secret + body).digest('base64').replace(/=+$/, '');

describe('webhook signature', () => {
  const body = '{"id":"ev1","type":"sandbox.lifecycle.killed"}';

  it('accepts the E2B signature (no padding)', () => {
    const sig = sign('whsec', body);
    expect(sig.endsWith('=')).toBe(false);
    expect(ledger.verifyE2bSignature('whsec', body, sig)).toBe(true);
  });

  it('accepts a padded header too', () => {
    const padded = createHash('sha256').update('whsec' + body).digest('base64');
    expect(padded.endsWith('=')).toBe(true);
    expect(ledger.verifyE2bSignature('whsec', body, padded)).toBe(true);
  });

  it('rejects a wrong secret, a changed body, junk and a missing header', () => {
    const sig = sign('whsec', body);
    expect(ledger.verifyE2bSignature('other', body, sig)).toBe(false);
    expect(ledger.verifyE2bSignature('whsec', body + ' ', sig)).toBe(false);
    expect(ledger.verifyE2bSignature('whsec', body, 'abc')).toBe(false);
    expect(ledger.verifyE2bSignature('whsec', body, null)).toBe(false);
    expect(ledger.verifyE2bSignature('', body, sig)).toBe(false);
  });
});

describe('POST /api/sandbox/webhook', () => {
  const event = (id: string, type = 'sandbox.lifecycle.killed') =>
    JSON.stringify({
      id,
      version: 'v2',
      type,
      event_data: {
        sandbox_metadata: { app: 'dllm-chat', owner: 'secret-owner-hash', kind: 'code' },
        execution: { started_at: '2026-12-01T00:00:00Z', vcpu_count: 2, memory_mb: 2048, execution_time: 3_600_000 },
      },
      sandbox_id: 'sbx123',
    });
  const post = async (body: string, sig: string | null, extra: Record<string, string> = {}) => {
    const { POST } = await import('@/app/api/sandbox/webhook/route');
    return POST(
      new NextRequest('http://localhost/api/sandbox/webhook', {
        method: 'POST',
        body,
        headers: { ...(sig ? { 'e2b-signature': sig } : {}), ...extra },
      }),
    );
  };

  it('uses WEBHOOK_KEY, preferring it over E2B_WEBHOOK_SECRET', async () => {
    env.WEBHOOK_KEY = 'new-key';
    env.E2B_WEBHOOK_SECRET = 'old-key';
    const b = event('wk-1');
    expect((await post(b, sign('old-key', b))).status).toBe(401);
    expect((await post(b, sign('new-key', b))).status).toBe(200);
    expect(ledger.todaySpendUsd()).toBeGreaterThan(0);
  });

  it('rejects an unknown signature version and an oversized body', async () => {
    env.WEBHOOK_KEY = 'whsec';
    const b = event('sv-1');
    expect((await post(b, sign('whsec', b), { 'e2b-signature-version': 'v2' })).status).toBe(400);
    expect((await post(b, sign('whsec', b), { 'e2b-signature-version': 'v1' })).status).toBe(200);
    const big = JSON.stringify({ id: 'x', type: 'sandbox.lifecycle.killed', pad: 'a'.repeat(70_000) });
    expect((await post(big, sign('whsec', big))).status).toBe(413);
  });

  it('acknowledges signed junk without recording, 400 on signed non-JSON', async () => {
    env.WEBHOOK_KEY = 'whsec';
    const junk = JSON.stringify({ hello: 'world' });
    expect((await post(junk, sign('whsec', junk))).status).toBe(200);
    expect((await post('not json', sign('whsec', 'not json'))).status).toBe(400);
    expect(ledger.todaySpendUsd()).toBe(0);
  });

  it("does not count an event stamped on another UTC day, logs kill_reason, skips redelivery logs", async () => {
    env.WEBHOOK_KEY = 'whsec';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const old = JSON.stringify({ ...JSON.parse(event('old-1')), timestamp: '2020-01-01T00:00:00Z' });
    expect((await post(old, sign('whsec', old))).status).toBe(200);
    expect(ledger.todaySpendUsd()).toBe(0);
    const base = JSON.parse(event('kr-1'));
    const k = JSON.stringify({ ...base, timestamp: new Date().toISOString(), event_data: { ...base.event_data, kill_reason: 'timeout' } });
    await post(k, sign('whsec', k));
    const again = await post(k, sign('whsec', k));
    expect(await again.json()).toEqual({ ok: true, duplicate: true });
    const lines = log.mock.calls.map((x) => String(x[0])).filter((l) => l.startsWith('[sandbox-cost]'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('reason=timeout');
  });

  it('503 without a configured secret', async () => {
    expect((await post(event('a'), 'x')).status).toBe(503);
  });

  it('401 on a bad signature, records nothing', async () => {
    env.E2B_WEBHOOK_SECRET = 'whsec';
    expect((await post(event('a'), sign('nope', event('a')))).status).toBe(401);
    expect(ledger.todaySpendUsd()).toBe(0);
  });

  it('records killed/paused executions once per event id and logs no owner ids', async () => {
    env.E2B_WEBHOOK_SECRET = 'whsec';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const b = event('ev-1');
    expect((await post(b, sign('whsec', b))).status).toBe(200);
    const once = ledger.todaySpendUsd();
    expect(once).toBeCloseTo(2 * 0.0504 + 2 * 0.0162, 6);
    await post(b, sign('whsec', b)); // redelivery
    expect(ledger.todaySpendUsd()).toBeCloseTo(once, 9);
    const p = event('ev-2', 'sandbox.lifecycle.paused');
    await post(p, sign('whsec', p));
    expect(ledger.todaySpendUsd()).toBeCloseTo(once * 2, 9);
    const c = event('ev-3', 'sandbox.lifecycle.created');
    await post(c, sign('whsec', c));
    expect(ledger.todaySpendUsd()).toBeCloseTo(once * 2, 9);
    const lines = log.mock.calls.map((x) => String(x[0]));
    expect(lines.some((l) => l.startsWith('[sandbox-cost]'))).toBe(true);
    expect(lines.join('\n')).not.toContain('secret-owner-hash');
    expect(lines.join('\n')).not.toContain('sbx123');
  });
});

describe('GET /api/sandbox/reap', () => {
  const get = async (auth?: string) => {
    const { GET } = await import('@/app/api/sandbox/reap/route');
    return GET(new NextRequest('http://localhost/api/sandbox/reap', { headers: auth ? { authorization: auth } : {} }));
  };

  it('503 without CRON_SECRET, 401 with a wrong bearer', async () => {
    expect((await get('Bearer x')).status).toBe(503);
    env.CRON_SECRET = 'cron-secret-value';
    expect((await get()).status).toBe(401);
    expect((await get('Bearer cron-secret-valuf')).status).toBe(401);
    expect((await get('cron-secret-value')).status).toBe(401);
  });

  it('runs with the right bearer and the server key', async () => {
    env.CRON_SECRET = 'cron-secret-value';
    env.SANDBOX_KEY = 'e2b_server';
    const res = await get('Bearer cron-secret-value');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ paused: 0, killed: 0, scanned: 0 });
  });
});

describe('sandbox routes end to end (mock backend)', () => {
  const headers = { host: 'localhost', origin: 'http://localhost', 'x-dllm-owner': OWNER, 'content-type': 'application/json' };
  const call = async (route: string, body: unknown, extra: Record<string, string> = {}) => {
    const routes: Record<string, () => Promise<{ POST: (r: NextRequest) => Promise<Response> }>> = {
      status: () => import('@/app/api/sandbox/status/route'),
      create: () => import('@/app/api/sandbox/create/route'),
      connect: () => import('@/app/api/sandbox/connect/route'),
      heartbeat: () => import('@/app/api/sandbox/heartbeat/route'),
      kill: () => import('@/app/api/sandbox/kill/route'),
    };
    const mod = await routes[route]();
    return mod.POST(new NextRequest(`http://localhost/api/sandbox/${route}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { ...headers, ...extra } }));
  };

  it('status works without access and reports the reason', async () => {
    const res = await call('status', {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: false, reason: 'no_key' });
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_ACCESS_CODE = 'code-1234';
    expect(await (await call('status', {})).json()).toMatchObject({ enabled: false, reason: 'access_required' });
    delete env.SANDBOX_ACCESS_CODE;
    expect(await (await call('status', {})).json()).toMatchObject({ enabled: true, running: 0 });
    env.SANDBOX_OPEN = '1';
    expect(await (await call('status', {})).json()).toMatchObject({ enabled: true, running: 0 });
  });

  it('create, heartbeat, connect, release (beacon), kill; foreign owner gets 404', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_OPEN = '1';
    const created = await call('create', { kind: 'code', conversationId: 'conv1', requestId: 'request-0001' });
    expect(created.status).toBe(200);
    expect(created.headers.get('cache-control')).toBe('no-store');
    const { sandbox } = await created.json();
    expect(sandbox).toMatchObject({ kind: 'code', status: 'ready' });
    const ref = { sandboxId: sandbox.id, token: sandbox.token };

    expect(await (await call('heartbeat', ref)).json()).toMatchObject({ status: 'ready' });
    const foreign = await call('heartbeat', ref, { 'x-dllm-owner': 'z'.repeat(32) });
    expect(foreign.status).toBe(404);

    // Beacon: text/plain, no owner header, auth inside the body.
    const { 'x-dllm-owner': _o, ...noOwner } = headers;
    void _o;
    const { POST: release } = await import('@/app/api/sandbox/release/route');
    const beacon = await release(
      new NextRequest('http://localhost/api/sandbox/release', {
        method: 'POST',
        body: JSON.stringify({ ...ref, kill: false, auth: { owner: OWNER } }),
        headers: { ...noOwner, 'content-type': 'text/plain' },
      }),
    );
    expect(beacon.status).toBe(200);
    expect(await (await call('heartbeat', ref)).json()).toMatchObject({ status: 'paused' });

    const connected = await call('connect', ref);
    expect(connected.status).toBe(200);
    expect((await connected.json()).sandbox.previewUrl).toContain('/sandbox-mock/preview');

    expect((await call('kill', ref)).status).toBe(200);
    expect(await (await call('heartbeat', ref)).json()).toMatchObject({ status: 'killed' });
  });

  it('rejects oversized and invalid bodies', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_OPEN = '1';
    expect((await call('create', 'x'.repeat(5000))).status).toBe(400);
    expect((await call('create', { kind: 'gpu', conversationId: 'c', requestId: 'request-0001' })).status).toBe(400);
  });

  it('desktop connect can return an interactive stream URL', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_OPEN = '1';
    const { sandbox } = await (await call('create', { kind: 'desktop', conversationId: 'conv1', requestId: 'request-0002' })).json();
    expect(sandbox.streamUrl).toContain('view_only=true');
    const c = await (await call('connect', { sandboxId: sandbox.id, token: sandbox.token, interactive: true })).json();
    expect(c.sandbox.streamUrl).not.toContain('view_only');
  });
});
