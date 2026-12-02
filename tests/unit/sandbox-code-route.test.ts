import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatStreamEvent } from '@/lib/chat/protocol';

process.env.SANDBOX_TOKEN_SECRET = 'test-secret-test-secret-test-secret-0123';
vi.mock('server-only', () => ({}));

class SandboxError extends Error {
  constructor(
    message: string,
    public status: number,
    public code: string,
  ) {
    super(message);
  }
}
const auth = { ownerId: 'o'.repeat(32), ownerHash: 'h'.repeat(32), apiKey: 'k', byok: true };
const server = {
  SandboxError,
  checkRequestAccess: vi.fn(async (): Promise<unknown> => ({ ok: true, auth })),
  connectOwned: vi.fn(),
  createSandbox: vi.fn(),
  touch: vi.fn(async () => {}),
};
vi.mock('@/lib/sandbox/server', () => server);
vi.mock('@/lib/agent/net/safe-fetch', () => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/agent/tools', () => ({ resolveTools: vi.fn(async () => ({ tools: [], close: async () => {}, warnings: [], systemHint: undefined })) }));
const runAgent = vi.fn<(opts: Record<string, unknown>) => Promise<unknown>>(async () => ({ text: '', paused: false, usage: {}, sources: [] }));
vi.mock('@/lib/agent/runtime', () => ({ runAgent }));

const { ViteBodySchema } = await import('@/lib/sandbox/code/schema');
const { handleViteRequest, SANDBOX_OFF_MESSAGE } = await import('@/lib/sandbox/code/engine');
const { signApproval } = await import('@/lib/agent/approval');
const { STEPS } = await import('@/lib/sandbox/policy');

function fakeSandbox(id = 'sbxnew12345') {
  const fs = new Map<string, string>([
    ['/home/user/app/src/App.tsx', 'export default function App() { return null }'],
    ['/home/user/app/package.json', '{"name":"app"}'],
  ]);
  return {
    sandboxId: id,
    getHost: (port: number) => `${port}-${id}.e2b.app`,
    files: {
      read: vi.fn(async (p: string) => fs.get(p) ?? ''),
      write: vi.fn(async () => ({})),
      remove: vi.fn(),
      list: vi.fn(async (dir: string) => {
        if (dir === '/home/user/app') return [{ name: 'src', type: 'dir' }, { name: 'package.json', type: 'file', size: 14 }, { name: 'node_modules', type: 'dir' }];
        if (dir === '/home/user/app/src') return [{ name: 'App.tsx', type: 'file', size: 45 }];
        return [];
      }),
    },
    commands: { run: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })) },
  };
}

const base = {
  engine: 'vite' as const,
  messages: [{ role: 'user' as const, content: 'Build a todo app' }],
  model: 'mercury-2',
  reasoningEffort: 'low' as const,
  files: {},
  conversationId: 'conv_123',
};

async function call(body: unknown): Promise<{ status: number; events: ChatStreamEvent[]; json?: unknown }> {
  const req = { signal: new AbortController().signal, headers: new Headers() } as never;
  const res = await handleViteRequest(req, body);
  if (res.headers.get('content-type')?.includes('json') && !res.headers.get('content-type')?.includes('ndjson')) {
    return { status: res.status, events: [], json: await res.json() };
  }
  const text = await res.text();
  return { status: res.status, events: text.split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

beforeEach(() => {
  vi.clearAllMocks();
  server.checkRequestAccess.mockResolvedValue({ ok: true, auth });
});

describe('vite body schema', () => {
  it('accepts a minimal body and the optional resume / sandboxes fields', () => {
    expect(ViteBodySchema.safeParse(base).success).toBe(true);
    const full = {
      ...base,
      resume: { approvals: [{ token: 'a.b', approved: true }] },
      sandboxes: { code: { id: 'abcdefgh1234', token: 'T'.repeat(43) } },
      requestId: 'req_12345678',
    };
    expect(ViteBodySchema.safeParse(full).success).toBe(true);
  });

  it('rejects more than 4 approvals, bad sandbox refs and bad conversation ids', () => {
    const approvals = Array.from({ length: 5 }, () => ({ token: 'a.b', approved: true }));
    expect(ViteBodySchema.safeParse({ ...base, resume: { approvals } }).success).toBe(false);
    expect(ViteBodySchema.safeParse({ ...base, sandboxes: { code: { id: 'BAD ID', token: 'T'.repeat(43) } } }).success).toBe(false);
    expect(ViteBodySchema.safeParse({ ...base, sandboxes: { code: { id: 'abcdefgh1234', token: 'short' } } }).success).toBe(false);
    expect(ViteBodySchema.safeParse({ ...base, conversationId: '../x' }).success).toBe(false);
    expect(ViteBodySchema.safeParse({ ...base, conversationId: undefined }).success).toBe(false);
  });

  it('uses the vite file limits (200 files, tsx allowed, node_modules refused)', () => {
    const files = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`src/c${i}.tsx`, 'x']));
    expect(ViteBodySchema.safeParse({ ...base, files }).success).toBe(true);
    expect(ViteBodySchema.safeParse({ ...base, files: { ...files, 'src/extra.tsx': 'x' } }).success).toBe(false);
    expect(ViteBodySchema.safeParse({ ...base, files: { 'node_modules/a.js': 'x' } }).success).toBe(false);
    expect(ViteBodySchema.safeParse({ ...base, files: { '../a.ts': 'x' } }).success).toBe(false);
  });

  it('requires a trailing user message unless syncOnly', () => {
    expect(ViteBodySchema.safeParse({ ...base, messages: [] }).success).toBe(false);
    expect(ViteBodySchema.safeParse({ ...base, messages: [{ role: 'assistant', content: 'x' }] }).success).toBe(false);
    expect(ViteBodySchema.safeParse({ ...base, messages: [], syncOnly: true }).success).toBe(true);
  });
});

describe('handleViteRequest', () => {
  it('returns 400 for an invalid body', async () => {
    const r = await call({ ...base, files: { '/etc/passwd.txt': 'x' } });
    expect(r.status).toBe(400);
  });

  it('explains how to enable sandboxes when access is unavailable', async () => {
    server.checkRequestAccess.mockResolvedValue({ ok: false, status: 503, code: 'disabled', reason: 'no_key', message: 'x' });
    const r = await call(base);
    expect(r.events[0]).toEqual({ t: 'error', message: SANDBOX_OFF_MESSAGE });
    expect(SANDBOX_OFF_MESSAGE).toMatch(/E2B/);
    expect(server.createSandbox).not.toHaveBeenCalled();
  });

  it('passes on the specific reason (budget, kill switch, access code) with the HTML fallback hint', async () => {
    server.checkRequestAccess.mockResolvedValue({ ok: false, status: 429, code: 'budget', reason: 'budget', message: "Today's sandbox budget is used up." });
    const r = await call(base);
    expect(r.events[0]).toEqual({ t: 'error', message: `Today's sandbox budget is used up. You can also switch the engine back to "In-browser (HTML)".` });
    expect(server.createSandbox).not.toHaveBeenCalled();
  });

  it('creates a sandbox, emits sandbox + template file events and runs the agent with STEPS.code', async () => {
    const sb = fakeSandbox();
    server.createSandbox.mockResolvedValue({
      sandbox: sb,
      ref: { id: sb.sandboxId, kind: 'code', token: 'tok_'.padEnd(43, 'x'), status: 'ready', previewUrl: 'https://5173-sbxnew12345.e2b.app', startedAt: 1 },
    });
    const r = await call({ ...base, requestId: 'req_12345678' });
    expect(server.createSandbox).toHaveBeenCalledWith(auth, 'code', { conversationId: 'conv_123', requestId: 'req_12345678' });
    expect(r.events[0]).toMatchObject({ t: 'sandbox', id: 'sbxnew12345', status: 'ready', token: 'tok_'.padEnd(43, 'x'), previewUrl: 'https://5173-sbxnew12345.e2b.app' });
    const files = r.events.filter((e) => e.t === 'file').map((e) => (e as { path: string }).path).sort();
    expect(files).toEqual(['package.json', 'src/App.tsx']);
    expect(runAgent).toHaveBeenCalledTimes(1);
    const opts = runAgent.mock.calls[0][0] as { maxSteps: number; tools: { name: string }[]; approvals: unknown };
    expect(opts.maxSteps).toBe(STEPS.code);
    expect(opts.approvals).toBeTruthy();
    expect(opts.tools.map((t) => t.name)).toContain('install_packages');
  });

  it('reuses the owned sandbox and writes the mirror back', async () => {
    const sb = fakeSandbox('sbxold12345');
    server.connectOwned.mockResolvedValue(sb);
    const token = 'T'.repeat(43);
    const r = await call({ ...base, files: { 'src/App.tsx': 'edited by hand' }, sandboxes: { code: { id: 'sbxold12345', token } } });
    expect(server.connectOwned).toHaveBeenCalledWith(auth, 'sbxold12345', token, 'code');
    expect(server.createSandbox).not.toHaveBeenCalled();
    expect(r.events[0]).toEqual({ t: 'sandbox', id: 'sbxold12345', kind: 'code', status: 'ready', token, previewUrl: 'https://5173-sbxold12345.e2b.app' });
    expect(sb.files.write).toHaveBeenCalledWith([{ path: '/home/user/app/src/App.tsx', data: 'edited by hand' }]);
    expect(r.events.some((e) => e.t === 'file')).toBe(false);
  });

  it('restores into a new sandbox when the old one is gone (404)', async () => {
    server.connectOwned.mockRejectedValue(new SandboxError('gone', 404, 'not_found'));
    const sb = fakeSandbox();
    server.createSandbox.mockResolvedValue({ sandbox: sb, ref: { id: sb.sandboxId, kind: 'code', token: 'N'.repeat(43), status: 'ready', startedAt: 1 } });
    const r = await call({ ...base, syncOnly: true, messages: [], files: { 'src/App.tsx': 'mine' }, sandboxes: { code: { id: 'sbxold12345', token: 'T'.repeat(43) } } });
    expect(r.events[0]).toMatchObject({ t: 'sandbox', id: 'sbxold12345', status: 'killed' });
    expect(r.events[1]).toMatchObject({ t: 'sandbox', id: 'sbxnew12345', status: 'ready', token: 'N'.repeat(43), previewUrl: 'https://5173-sbxnew12345.e2b.app' });
    expect(sb.files.write).toHaveBeenCalledWith([{ path: '/home/user/app/src/App.tsx', data: 'mine' }]);
    // The mirror's App.tsx differs from the template's, but the mirror wins: no file event for it.
    expect(r.events.filter((e) => e.t === 'file').map((e) => (e as { path: string }).path)).toEqual(['package.json']);
    expect(r.events.at(-1)).toEqual({ t: 'finish', reason: 'sync' });
    expect(runAgent).not.toHaveBeenCalled();
  });

  it('maps other sandbox errors to a clean error event', async () => {
    server.createSandbox.mockRejectedValue(new SandboxError('You already have a sandbox running.', 429, 'quota'));
    const r = await call(base);
    expect(r.events).toEqual([{ t: 'error', message: 'You already have a sandbox running.' }]);
  });

  it('verifies resume approvals and passes preApproved tools; forged or foreign tokens are ignored', async () => {
    const sb = fakeSandbox('sbxold12345');
    server.connectOwned.mockResolvedValue(sb);
    const args = JSON.stringify({ command: 'rm -rf dist' });
    const good = signApproval({ tool: 'run_command', args, title: 'Run rm', owner: auth.ownerHash, conv: 'conv_123', sid: 'sbxold12345' });
    const otherConv = signApproval({ tool: 'run_command', args, title: 'x', owner: auth.ownerHash, conv: 'other', sid: 'sbxold12345' });
    const forged = good.slice(0, -4) + 'AAAA';
    const r = await call({
      ...base,
      sandboxes: { code: { id: 'sbxold12345', token: 'T'.repeat(43) } },
      resume: { approvals: [{ token: good, approved: true }, { token: otherConv, approved: true }, { token: forged, approved: true }] },
    });
    const opts = runAgent.mock.calls[0][0] as { preApproved: { tool: { name: string }; args: unknown; approved: boolean; title: string }[] };
    expect(opts.preApproved).toHaveLength(1);
    expect(opts.preApproved[0]).toMatchObject({ args: { command: 'rm -rf dist' }, approved: true, title: 'Run rm' });
    expect(opts.preApproved[0].tool.name).toBe('run_command');
    expect(r.events.filter((e) => e.t === 'warning')).toHaveLength(2);

    // Replays are refused (consumed).
    runAgent.mockClear();
    await call({ ...base, sandboxes: { code: { id: 'sbxold12345', token: 'T'.repeat(43) } }, resume: { approvals: [{ token: good, approved: true }] } });
    expect((runAgent.mock.calls[0][0] as { preApproved: unknown[] }).preApproved).toHaveLength(0);
  });

  it('signs approvals bound to owner, conversation and sandbox', async () => {
    const sb = fakeSandbox('sbxold12345');
    server.connectOwned.mockResolvedValue(sb);
    await call({ ...base, sandboxes: { code: { id: 'sbxold12345', token: 'T'.repeat(43) } } });
    const { approvals } = runAgent.mock.calls[0][0] as { approvals: { sign: (t: string, a: string, r: { title: string }) => string } };
    const token = approvals.sign('run_command', '{"command":"x"}', { title: 'Run x' });
    const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());
    expect(payload).toMatchObject({ tool: 'run_command', owner: auth.ownerHash, conv: 'conv_123', sid: 'sbxold12345', title: 'Run x' });
  });
});
