import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));
vi.mock('e2b', () => ({ Sandbox: class {} }));
vi.mock('@e2b/desktop', () => ({ Sandbox: class {} }));
const globalConfigGet = vi.fn();
vi.mock('@vercel/global-config', () => ({ get: (...a: unknown[]) => globalConfigGet(...a) }));

let access: typeof import('@/lib/sandbox/access');
let config: typeof import('@/lib/sandbox/config');
let ledger: typeof import('@/lib/sandbox/ledger');

const OWNER = 'o'.repeat(32);
const BYOK = 'e2b_' + 'k'.repeat(40);
const ENV_KEYS = ['E2B_API_KEY', 'SANDBOX_KEY', 'SANDBOX_ACCESS_CODE', 'SANDBOX_OPEN', 'GLOBAL_CONFIG', 'EDGE_CONFIG', 'SANDBOX_MOCK', 'NODE_ENV', 'SANDBOX_TOKEN_SECRET'];
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  access = await import('@/lib/sandbox/access');
  config = await import('@/lib/sandbox/config');
  ledger = await import('@/lib/sandbox/ledger');
});

const env = process.env as Record<string, string | undefined>;

beforeEach(() => {
  for (const k of ENV_KEYS) delete env[k];
  env.NODE_ENV = 'test';
  env.SANDBOX_TOKEN_SECRET = 'test-root-secret-0123456789-abcdefghijkl';
  config.resetSandboxConfigCache();
  ledger.resetLedger();
  globalConfigGet.mockReset();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete env[k];
    else env[k] = saved[k];
  }
});

function req(headers: Record<string, string>) {
  return new NextRequest('http://localhost:3000/api/sandbox/create', {
    method: 'POST',
    headers: { host: 'localhost:3000', origin: 'http://localhost:3000', ...headers },
  });
}

describe('checkAccess matrix', () => {
  it('rejects a missing or malformed owner id', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_OPEN = '1';
    expect(await access.checkAccess({})).toMatchObject({ ok: false, status: 400 });
    expect(await access.checkAccess({ owner: 'short' })).toMatchObject({ ok: false, status: 400 });
  });

  it('BYOK key skips access code, kill switch and budget', async () => {
    env.GLOBAL_CONFIG = 'https://example.test';
    globalConfigGet.mockResolvedValue({ enabled: false, dailyBudgetUsd: 0 });
    const c = await access.checkAccess({ owner: OWNER, e2bKey: BYOK });
    expect(c.ok).toBe(true);
    if (c.ok) {
      expect(c.auth.byok).toBe(true);
      expect(c.auth.apiKey).toBe(BYOK);
      expect(c.auth.ownerHash).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it('ignores an implausible BYOK key and falls back to the server path', async () => {
    const c = await access.checkAccess({ owner: OWNER, e2bKey: 'sk-not-e2b' });
    expect(c).toMatchObject({ ok: false, status: 503, code: 'disabled', reason: 'no_key' });
  });

  it('no server key and no BYOK: 503 disabled', async () => {
    expect(await access.checkAccess({ owner: OWNER })).toMatchObject({ ok: false, status: 503, reason: 'no_key' });
  });

  it('accepts E2B_API_KEY or SANDBOX_KEY', async () => {
    env.SANDBOX_OPEN = '1';
    env.SANDBOX_KEY = 'e2b_fallback';
    let c = await access.checkAccess({ owner: OWNER });
    expect(c.ok && c.auth.apiKey).toBe('e2b_fallback');
    env.E2B_API_KEY = 'e2b_primary';
    c = await access.checkAccess({ owner: OWNER });
    expect(c.ok && c.auth.apiKey).toBe('e2b_primary');
  });

  it('access code: right passes, wrong or missing is 401', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_ACCESS_CODE = 'letmein-please';
    expect((await access.checkAccess({ owner: OWNER, access: 'letmein-please' })).ok).toBe(true);
    expect(await access.checkAccess({ owner: OWNER, access: 'letmein-pleasf' })).toMatchObject({ ok: false, status: 401, code: 'access_required' });
    expect(await access.checkAccess({ owner: OWNER, access: 'letmein' })).toMatchObject({ ok: false, status: 401 });
    expect(await access.checkAccess({ owner: OWNER })).toMatchObject({ ok: false, status: 401 });
  });

  it('no access code configured: the server key is open; SANDBOX_OPEN=0 closes it', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    expect((await access.checkAccess({ owner: OWNER, access: '' })).ok).toBe(true);
    env.SANDBOX_OPEN = '0';
    expect(await access.checkAccess({ owner: OWNER, access: '' })).toMatchObject({ ok: false, status: 401 });
  });

  it('an access code, when set, is required (config.open:false does not override it)', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_ACCESS_CODE = 'letmein';
    env.EDGE_CONFIG = 'https://example.test';
    globalConfigGet.mockResolvedValue({ open: false });
    config.resetSandboxConfigCache();
    expect(await access.checkAccess({ owner: OWNER })).toMatchObject({ ok: false, status: 401 });
    expect((await access.checkAccess({ owner: OWNER, access: 'letmein' })).ok).toBe(true);
  });

  it('hashes the caller IP for the server key only, never stores it raw', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    const r = await access.checkAccess({ owner: OWNER, ip: '203.0.113.7' });
    expect(r.ok && r.auth.client).toMatch(/^[0-9a-f]{24}$/);
    expect(r.ok && r.auth.client).not.toContain('203');
    const local = await access.checkAccess({ owner: OWNER, ip: 'local' });
    expect(local.ok && local.auth.client).toBeUndefined();
  });

  it('SANDBOX_OPEN=1 or config.open opens the server key', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_OPEN = '1';
    expect((await access.checkAccess({ owner: OWNER })).ok).toBe(true);
    delete env.SANDBOX_OPEN;
    env.EDGE_CONFIG = 'https://example.test';
    globalConfigGet.mockResolvedValue({ open: true });
    config.resetSandboxConfigCache();
    expect((await access.checkAccess({ owner: OWNER })).ok).toBe(true);
  });

  it('kill switch from Global Config: 503', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_OPEN = '1';
    env.GLOBAL_CONFIG = 'https://example.test';
    globalConfigGet.mockResolvedValue({ enabled: false });
    expect(await access.checkAccess({ owner: OWNER })).toMatchObject({ ok: false, status: 503, reason: 'kill_switch' });
    // Release/kill paths skip the limits.
    expect((await access.checkAccess({ owner: OWNER }, { skipLimits: true })).ok).toBe(true);
  });

  it('daily budget reached: 429 budget', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_OPEN = '1';
    env.GLOBAL_CONFIG = 'https://example.test';
    globalConfigGet.mockResolvedValue({ dailyBudgetUsd: 0.01 });
    expect((await access.checkAccess({ owner: OWNER })).ok).toBe(true);
    ledger.recordExecution({ eventId: 'e1', seconds: 3600, cpuCount: 2, memoryMB: 2048 });
    expect(await access.checkAccess({ owner: OWNER })).toMatchObject({ ok: false, status: 429, code: 'budget' });
  });

  it('broken Global Config never throws and uses defaults', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_OPEN = '1';
    env.GLOBAL_CONFIG = 'https://example.test';
    globalConfigGet.mockRejectedValue(new Error('boom'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await access.checkAccess({ owner: OWNER })).ok).toBe(true);
    expect(await config.getSandboxConfig()).toEqual(config.defaultConfig());
    globalConfigGet.mockResolvedValue({ maxRunning: 'lots' });
    config.resetSandboxConfigCache();
    expect(await config.getSandboxConfig()).toEqual(config.defaultConfig());
    warn.mockRestore();
  });

  it('production requires the root secret', async () => {
    env.NODE_ENV = 'production';
    delete env.SANDBOX_TOKEN_SECRET;
    expect(await access.checkAccess({ owner: OWNER, e2bKey: BYOK })).toMatchObject({ ok: false, status: 503 });
  });
});

describe('authorize / authorizeOptional', () => {
  it('authorize applies the origin guard first', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_OPEN = '1';
    const r = await access.authorize(req({ origin: 'https://evil.test', 'x-dllm-owner': OWNER }), 'test-a', 100);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(403);
  });

  it('authorize returns auth for a valid request and a JSON error otherwise', async () => {
    env.SANDBOX_KEY = 'e2b_server';
    env.SANDBOX_ACCESS_CODE = 'code-1234';
    const good = await access.authorize(req({ 'x-dllm-owner': OWNER, 'x-dllm-access': 'code-1234' }), 'test-b', 100);
    expect(good.ok).toBe(true);
    const bad = await access.authorize(req({ 'x-dllm-owner': OWNER, 'x-dllm-access': 'nope' }), 'test-b', 100);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.response.status).toBe(401);
      const body = await bad.response.json();
      expect(body.error.code).toBe('access_required');
      expect(JSON.stringify(body)).not.toContain('code-1234');
      expect(bad.response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('authorizeOptional returns null instead of a response', async () => {
    expect(await access.authorizeOptional(req({ 'x-dllm-owner': OWNER }))).toBeNull();
    const a = await access.authorizeOptional(req({ 'x-dllm-owner': OWNER, 'x-dllm-e2b-key': BYOK, origin: 'https://evil.test' }));
    expect(a?.byok).toBe(true);
  });

  it('safeEqual compares exactly', () => {
    expect(access.safeEqual('abc', 'abc')).toBe(true);
    expect(access.safeEqual('abc', 'abd')).toBe(false);
    expect(access.safeEqual('abc', 'abcd')).toBe(false);
  });
});
