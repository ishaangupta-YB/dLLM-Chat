import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('e2b', () => ({ Sandbox: class {} }));
vi.mock('@e2b/desktop', () => ({ Sandbox: class {} }));

let mock: typeof import('@/lib/sandbox/mock');
let client: typeof import('@/lib/sandbox/client');

beforeAll(async () => {
  process.env.SANDBOX_TOKEN_SECRET = 'test-root-secret-0123456789-abcdefghijkl';
  mock = await import('@/lib/sandbox/mock');
  client = await import('@/lib/sandbox/client');
});
beforeEach(() => mock.resetMockStore());

const bdrv = (cmd: object) => `bdrv ${Buffer.from(JSON.stringify(cmd)).toString('base64url')}`;
const opts = {
  template: 't',
  timeoutMs: 60_000,
  metadata: { app: 'dllm-chat', kind: 'desktop' },
  idempotencyKey: 'k1',
  lifecycle: { onTimeout: 'kill' as const },
  network: {},
};

describe('mock sandbox', () => {
  it('is never enabled on Vercel', () => {
    const env = process.env as Record<string, string | undefined>;
    const prev = { m: env.SANDBOX_MOCK, v: env.VERCEL };
    env.SANDBOX_MOCK = '1';
    delete env.VERCEL;
    expect(mock.isMockEnabled()).toBe(true);
    env.VERCEL = '1';
    expect(mock.isMockEnabled()).toBe(false);
    env.SANDBOX_MOCK = prev.m;
    env.VERCEL = prev.v;
    if (prev.m === undefined) delete env.SANDBOX_MOCK;
    if (prev.v === undefined) delete env.VERCEL;
  });

  it('answers bdrv with a canned page: snapshot, inspect, screenshot', async () => {
    const sb = await mock.mockBackend.createDesktop('k', { ...opts, resolution: [1280, 800] });
    const snap = JSON.parse((await sb.commands.run(bdrv({ cmd: 'snapshot' }))).stdout);
    expect(snap.ok).toBe(true);
    expect(snap.snapshot).toMatch(/- link "[^"]+" \[ref=e1\]/);
    expect(snap.snapshot).toMatch(/- textbox "Email" \[ref=e2\]/);
    expect(snap.snapshot).toContain('button "Confirm order" [ref=e3]');
    const insp = JSON.parse((await sb.commands.run(bdrv({ cmd: 'inspect', ref: 'e3' }))).stdout);
    expect(insp).toMatchObject({ ok: true, isSubmit: true, text: 'Confirm order', role: 'button', sensitive: false });
    const shot = JSON.parse((await sb.commands.run(bdrv({ cmd: 'screenshot' }))).stdout);
    expect(Buffer.from(shot.data, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8');
    expect(JSON.parse((await sb.commands.run(bdrv({ cmd: 'nope' }))).stdout).ok).toBe(false);
    expect(JSON.parse((await sb.commands.run('bdrv %%%')).stdout).ok).toBe(false);
  });

  it('build commands succeed and files round-trip', async () => {
    const sb = await mock.mockBackend.createCode('k', { ...opts, metadata: { kind: 'code' }, idempotencyKey: 'k2' });
    for (const c of ['npm install', 'npx tsc --noEmit', 'npx vite build']) expect((await sb.commands.run(c)).exitCode).toBe(0);
    await sb.files.write('/app/src/App.tsx', 'x');
    expect(await sb.files.read('/app/src/App.tsx')).toBe('x');
    expect((await sb.files.list('/app')).map((e) => e.name)).toEqual(['src']);
    await sb.files.remove('/app/src');
    await expect(sb.files.read('/app/src/App.tsx')).rejects.toThrow();
    expect(sb.getHost(5173)).toContain(sb.sandboxId);
    await sb.setTimeout(1000);
    expect(await sb.kill()).toBe(true);
  });

  it('idempotency key returns the same sandbox', async () => {
    const a = await mock.mockBackend.createCode('k', { ...opts, idempotencyKey: 'same' });
    const b = await mock.mockBackend.createCode('k', { ...opts, idempotencyKey: 'same' });
    expect(a.sandboxId).toBe(b.sandboxId);
  });
});

describe('client helpers', () => {
  it('redacts keys and passwords from errors', () => {
    const s = client.redact(new Error('bad key e2b_abcdefghijklmnop at https://x/vnc.html?password=Secret12&x=1'));
    expect(s).not.toContain('abcdefghijklmnop');
    expect(s).not.toContain('Secret12');
  });

  it('classifies not-found and missing-template errors', () => {
    const nf = Object.assign(new Error('Sandbox x not found'), { name: 'SandboxNotFoundError' });
    expect(client.isNotFound(nf)).toBe(true);
    expect(client.isTemplateMissing(new Error("404: template 'dllm-desktop' not found"))).toBe(true);
    expect(client.isTemplateMissing(new Error('500: boom'))).toBe(false);
  });

  it('stream URLs carry the view-only password unless interactive', async () => {
    const own = await import('@/lib/sandbox/ownership');
    const id = 'i1abcdefghijklmnopqr';
    const { full, view } = own.vncPasswords(id);
    const v = new URL(client.buildStreamUrl('6080-x.e2b.app', id, false));
    expect(v.searchParams.get('view_only')).toBe('true');
    expect(v.searchParams.get('password')).toBe(view);
    const i = new URL(client.buildStreamUrl('6080-x.e2b.app', id, true));
    expect(i.searchParams.get('view_only')).toBeNull();
    expect(i.searchParams.get('password')).toBe(full);
  });
});
