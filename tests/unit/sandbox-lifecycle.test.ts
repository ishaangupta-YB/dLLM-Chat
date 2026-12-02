import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('e2b', () => ({ Sandbox: class {} }));
vi.mock('@e2b/desktop', () => ({ Sandbox: class {} }));
vi.mock('@vercel/global-config', () => ({ get: async () => undefined }));

type Server = typeof import('@/lib/sandbox/server');
let server: Server;
let quota: typeof import('@/lib/sandbox/quota');
let mock: typeof import('@/lib/sandbox/mock');
let own: typeof import('@/lib/sandbox/ownership');
let policy: typeof import('@/lib/sandbox/policy');

interface Rec {
  info: { state: string; startedAt: Date; metadata: Record<string, string> };
}
const store = () => (globalThis as unknown as { __dllmMockSandboxes: Map<string, Rec> }).__dllmMockSandboxes;

beforeAll(async () => {
  process.env.SANDBOX_TOKEN_SECRET = 'test-root-secret-0123456789-abcdefghijkl';
  server = await import('@/lib/sandbox/server');
  quota = await import('@/lib/sandbox/quota');
  mock = await import('@/lib/sandbox/mock');
  own = await import('@/lib/sandbox/ownership');
  policy = await import('@/lib/sandbox/policy');
});

function auth(ownerId: string, byok = false) {
  return { ownerId, ownerHash: own.ownerHash(ownerId), apiKey: byok ? 'e2b_' + 'b'.repeat(30) : 'e2b_server', byok };
}
let A: ReturnType<typeof auth>;
let B: ReturnType<typeof auth>;
let n = 0;
const rid = () => `req-${++n}-xxxxxxxx`;

beforeEach(() => {
  A = auth('a'.repeat(32));
  B = auth('b'.repeat(32));
  mock.resetMockStore();
  quota.resetCreateBuckets();
  quota.setBackendForTests(mock.mockBackend);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('create', () => {
  it('creates a code sandbox with policy metadata, token and preview URL', async () => {
    const { ref } = await server.createSandbox(A, 'code', { conversationId: 'conv1', requestId: rid() });
    expect(ref.kind).toBe('code');
    expect(ref.status).toBe('ready');
    expect(server.verifySandboxToken(ref.token, ref.id, A.ownerHash, 'code')).toBe(true);
    expect(ref.previewUrl).toContain('/sandbox-mock/preview');
    expect(ref.expiresAt! - Date.now()).toBeLessThanOrEqual(policy.POLICY.code.idleMs);
    const md = store().get(ref.id)!.info.metadata;
    expect(md).toMatchObject({ app: 'dllm-chat', owner: A.ownerHash, kind: 'code', conv: 'conv1', v: '1' });
    expect(JSON.stringify(md)).not.toContain(A.ownerId);
  });

  it('creates a desktop with a view-only stream URL', async () => {
    const { ref } = await server.createDesktop(A, { conversationId: 'conv1', requestId: rid() });
    expect(ref.kind).toBe('desktop');
    expect(ref.streamUrl).toContain('view_only=true');
  });

  it('a retried requestId returns the same sandbox without spending a create token', async () => {
    const r = rid();
    const one = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: r });
    const two = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: r });
    expect(two.ref.id).toBe(one.ref.id);
    expect(store().get(one.ref.id)!.info.state).toBe('running');
  });

  it('one active per owner per kind: code is paused, desktop is killed', async () => {
    const c1 = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    const c2 = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    expect(store().get(c1.ref.id)!.info.state).toBe('paused');
    expect(store().get(c2.ref.id)!.info.state).toBe('running');
    const d1 = await server.createDesktop(A, { conversationId: 'c', requestId: rid() });
    quota.resetCreateBuckets();
    const d2 = await server.createDesktop(A, { conversationId: 'c', requestId: rid() });
    expect(store().has(d1.ref.id)).toBe(false);
    expect(store().has(d2.ref.id)).toBe(true);
    // Other kinds and other owners are untouched.
    expect(store().get(c2.ref.id)!.info.state).toBe('running');
  });

  it('per-owner create bucket: CREATE_BURST then 429', async () => {
    for (let i = 0; i < policy.CREATE_BURST; i++) await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    await expect(server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() })).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
    // Another owner is not affected.
    await expect(server.createSandbox(B, 'code', { conversationId: 'c', requestId: rid() })).resolves.toBeTruthy();
  });

  it('global running cap returns 429 quota with a clear message', async () => {
    for (let i = 0; i < policy.MAX_RUNNING; i++) {
      await server.createSandbox(auth(`owner${i}`.padEnd(32, 'x')), 'code', { conversationId: 'c', requestId: rid() });
    }
    const err = await server.createSandbox(B, 'code', { conversationId: 'c', requestId: rid() }).catch((e) => e);
    expect(err).toMatchObject({ status: 429, code: 'quota' });
    expect(err.message).toMatch(/busy/i);
    // An owner replacing their own running sandbox frees its slot first.
    const own0 = auth('owner0'.padEnd(32, 'x'));
    await expect(server.createSandbox(own0, 'code', { conversationId: 'c', requestId: rid() })).resolves.toBeTruthy();
    // BYOK keys are not subject to the server cap.
    await expect(server.createSandbox(auth('c'.repeat(32), true), 'code', { conversationId: 'c', requestId: rid() })).resolves.toBeTruthy();
  });

  it('planCapacity counts after replacement', () => {
    const mk = (owner: string, kind: string, rq = 'x') => ({
      sandboxId: Math.random().toString(36).slice(2),
      metadata: { owner, kind, rq },
      state: 'running' as const,
      startedAt: new Date(),
      endAt: new Date(),
      cpuCount: 2,
      memoryMB: 2048,
    });
    const running = [mk('a', 'code'), mk('b', 'code'), mk('c', 'desktop')];
    expect(() => quota.planCapacity(running, { owner: 'z', kind: 'code', requestTag: 'q', maxRunning: 3, enforceCap: true })).toThrow(/busy/);
    const p = quota.planCapacity(running, { owner: 'a', kind: 'code', requestTag: 'q', maxRunning: 3, enforceCap: true });
    expect(p.replace).toHaveLength(1);
    expect(quota.planCapacity(running, { owner: 'a', kind: 'code', requestTag: 'x', maxRunning: 0, enforceCap: true }).reuse).toBeTruthy();
  });

  it('planCapacity caps running sandboxes per network across owner ids (server key only)', () => {
    const mk = (owner: string, kind: string, ip?: string) => ({
      sandboxId: Math.random().toString(36).slice(2),
      metadata: { owner, kind, rq: 'x', ...(ip ? { ip } : {}) },
      state: 'running' as const,
      startedAt: new Date(),
      endAt: new Date(),
      cpuCount: 2,
      memoryMB: 2048,
    });
    const running = [mk('a', 'code', 'net1'), mk('b', 'desktop', 'net1'), mk('d', 'device', 'net1'), mk('c', 'code', 'net2')];
    const base = { kind: 'code' as const, requestTag: 'q', maxRunning: 6 };
    expect(() => quota.planCapacity(running, { ...base, owner: 'z', enforceCap: true, client: 'net1' })).toThrow(/your network/);
    // Replacing your own sandbox does not count against your network.
    expect(quota.planCapacity(running, { ...base, owner: 'a', enforceCap: true, client: 'net1' }).replace).toHaveLength(1);
    expect(() => quota.planCapacity(running, { ...base, owner: 'z', enforceCap: true, client: 'net2' })).not.toThrow();
    expect(() => quota.planCapacity(running, { ...base, owner: 'z', enforceCap: false, client: 'net1' })).not.toThrow();
  });
});

describe('ownership: 404, never 403', () => {
  it('wrong owner, wrong kind, tampered token or bad id are all 404', async () => {
    const { ref } = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    await expect(server.connectOwned(B, ref.id, ref.token)).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(server.connectOwned(A, ref.id, ref.token, 'desktop')).rejects.toMatchObject({ status: 404 });
    await expect(server.connectOwned(A, ref.id, ref.token.slice(0, -2) + 'AA')).rejects.toMatchObject({ status: 404 });
    await expect(server.connectOwned(A, 'NOT-AN-ID', ref.token)).rejects.toMatchObject({ status: 404 });
    await expect(server.heartbeatOwned(B, ref.id, ref.token)).rejects.toMatchObject({ status: 404 });
    await expect(server.releaseOwned(B, ref.id, ref.token)).rejects.toMatchObject({ status: 404 });
  });

  it('a valid token for a sandbox whose metadata names another owner is 404', async () => {
    const { ref } = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    store().get(ref.id)!.info.metadata.owner = B.ownerHash;
    await expect(server.connectOwned(A, ref.id, ref.token)).rejects.toMatchObject({ status: 404 });
  });

  it('connectOwned resumes a paused sandbox', async () => {
    const { ref } = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    await server.releaseOwned(A, ref.id, ref.token);
    expect(store().get(ref.id)!.info.state).toBe('paused');
    const sb = await server.connectOwned(A, ref.id, ref.token);
    expect(sb.sandboxId).toBe(ref.id);
    expect(store().get(ref.id)!.info.state).toBe('running');
  });
});

describe('heartbeat', () => {
  it('extends the idle timer while under the hard cap', async () => {
    const { ref } = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    const hb = await server.heartbeatOwned(A, ref.id, ref.token);
    expect(hb.status).toBe('ready');
    expect(hb.expiresAt).toBeGreaterThan(Date.now());
  });

  it('pauses code past the hard cap with the resume message', async () => {
    const { ref } = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    store().get(ref.id)!.info.startedAt = new Date(Date.now() - policy.POLICY.code.hardCapMs - 1000);
    const hb = await server.heartbeatOwned(A, ref.id, ref.token);
    expect(hb).toEqual({ status: 'paused', message: 'Paused to save resources. Click to resume.' });
    expect(store().get(ref.id)!.info.state).toBe('paused');
    expect((await server.heartbeatOwned(A, ref.id, ref.token)).status).toBe('paused');
  });

  it('kills a desktop past its hard cap', async () => {
    const { ref } = await server.createDesktop(A, { conversationId: 'c', requestId: rid() });
    store().get(ref.id)!.info.startedAt = new Date(Date.now() - policy.POLICY.desktop.hardCapMs - 1000);
    const hb = await server.heartbeatOwned(A, ref.id, ref.token);
    expect(hb).toEqual({ status: 'killed', message: 'Session ended after 20 minutes.' });
    expect(store().has(ref.id)).toBe(false);
  });

  it('reports killed when the sandbox is gone', async () => {
    const { ref } = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    store().delete(ref.id);
    expect(await server.heartbeatOwned(A, ref.id, ref.token)).toEqual({ status: 'killed' });
  });
});

describe('release', () => {
  it('pauses code, kills desktops and kill=true, and is idempotent', async () => {
    const c = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    await server.releaseOwned(A, c.ref.id, c.ref.token);
    await server.releaseOwned(A, c.ref.id, c.ref.token);
    expect(store().get(c.ref.id)!.info.state).toBe('paused');
    await server.releaseOwned(A, c.ref.id, c.ref.token, true);
    expect(store().has(c.ref.id)).toBe(false);
    await expect(server.releaseOwned(A, c.ref.id, c.ref.token, true)).resolves.toBeUndefined();
    const d = await server.createDesktop(A, { conversationId: 'c', requestId: rid() });
    await server.releaseOwned(A, d.ref.id, d.ref.token);
    expect(store().has(d.ref.id)).toBe(false);
  });

  it('touch swallows errors', async () => {
    const sb = { setTimeout: vi.fn().mockRejectedValue(new Error('gone')) };
    await expect(server.touch(sb as never, 'code')).resolves.toBeUndefined();
    expect(sb.setTimeout).toHaveBeenCalledWith(policy.POLICY.code.idleMs);
  });
});

describe('reaper', () => {
  const info = (md: Record<string, string>, state: 'running' | 'paused', ageMs: number) => ({
    sandboxId: 'x',
    metadata: { app: 'dllm-chat', v: '1', ...md },
    state,
    startedAt: new Date(Date.now() - ageMs),
    endAt: new Date(),
    cpuCount: 2,
    memoryMB: 2048,
  });

  it('decides per kind, state and age', () => {
    const { POLICY } = policy;
    expect(quota.reapDecision(info({ kind: 'code' }, 'running', 1000))).toBeNull();
    expect(quota.reapDecision(info({ kind: 'code' }, 'running', POLICY.code.hardCapMs + 1))).toBe('pause');
    expect(quota.reapDecision(info({ kind: 'code' }, 'paused', POLICY.code.hardCapMs * 10))).toBeNull();
    expect(quota.reapDecision(info({ kind: 'desktop' }, 'running', 1000))).toBeNull();
    expect(quota.reapDecision(info({ kind: 'desktop' }, 'running', POLICY.desktop.hardCapMs + 1))).toBe('kill');
    expect(quota.reapDecision(info({ kind: 'desktop' }, 'paused', 0))).toBe('kill');
    expect(quota.reapDecision(info({ kind: 'weird' }, 'running', 0))).toBe('kill');
    expect(quota.reapDecision(info({ kind: 'code', v: '0' }, 'paused', 0))).toBe('kill');
    expect(quota.reapDecision({ ...info({ kind: 'code' }, 'running', 1e9), metadata: { app: 'other' } })).toBeNull();
  });

  it('reapSandboxes applies the decisions', async () => {
    const old = await server.createSandbox(A, 'code', { conversationId: 'c', requestId: rid() });
    const fresh = await server.createSandbox(B, 'code', { conversationId: 'c', requestId: rid() });
    const desk = await server.createDesktop(A, { conversationId: 'c', requestId: rid() });
    store().get(old.ref.id)!.info.startedAt = new Date(Date.now() - policy.POLICY.code.hardCapMs - 1);
    store().get(desk.ref.id)!.info.state = 'paused';
    const r = await server.reapSandboxes('e2b_server');
    expect(r).toEqual({ paused: 1, killed: 1, scanned: 3 });
    expect(store().get(old.ref.id)!.info.state).toBe('paused');
    expect(store().get(fresh.ref.id)!.info.state).toBe('running');
    expect(store().has(desk.ref.id)).toBe(false);
  });
});

describe('desktop template fallback', () => {
  it('falls back to stock desktop with a fresh idempotency key', async () => {
    const calls: Array<{ template: string; idempotencyKey: string }> = [];
    quota.setBackendForTests({
      ...mock.mockBackend,
      async createDesktop(key, o) {
        calls.push({ template: o.template, idempotencyKey: o.idempotencyKey });
        if (o.template === 'dllm-desktop') throw new Error("404: template 'dllm-desktop' not found");
        return mock.mockBackend.createDesktop(key, o);
      },
    });
    const { ref } = await server.createDesktop(A, { conversationId: 'c', requestId: rid() });
    expect(ref.kind).toBe('desktop');
    expect(calls.map((c) => c.template)).toEqual(['dllm-desktop', 'desktop']);
    expect(calls[1].idempotencyKey).not.toBe(calls[0].idempotencyKey);
    expect(calls[1].idempotencyKey).toMatch(/^[a-z0-9-]+$/);
  });
});
