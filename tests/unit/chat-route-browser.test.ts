import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ChatStreamEvent } from '@/lib/chat/protocol';

vi.mock('server-only', () => ({}));
const rt = vi.hoisted(() => ({ runAgent: vi.fn() }));
vi.mock('@/lib/agent/runtime', () => ({ runAgent: rt.runAgent, MAX_TOOL_RESULT_CHARS: 12_000 }));
const sbx = vi.hoisted(() => ({ authorizeOptional: vi.fn(), connectDesktop: vi.fn(), createDesktop: vi.fn(), desktopStreamUrl: vi.fn(), touch: vi.fn() }));
vi.mock('@/lib/sandbox/server', async (orig) => ({ ...(await orig<object>()), ...sbx }));
vi.mock('@/lib/agents/computer-agent', () => ({
  hasVisionKey: () => false,
  createComputerTool: vi.fn(),
  createComputerActionTool: () => ({ name: 'computer_action', description: '', parameters: { type: 'object', properties: {} }, execute: vi.fn() }),
}));

const { POST } = await import('@/app/api/chat/route');
const { signApproval } = await import('@/lib/agent/approval');

const auth = { ownerId: 'o'.repeat(32), ownerHash: 'h'.repeat(32), apiKey: 'k', byok: false };
let ip = 0;

function req(body: unknown) {
  ip++;
  return new NextRequest('http://localhost:3000/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', 'x-forwarded-host': 'localhost:3000', 'x-forwarded-for': `10.0.0.${ip}` },
    body: JSON.stringify(body),
  });
}

const base = { messages: [{ role: 'user', content: 'hi' }], model: 'mercury-2', mode: 'streaming', reasoningEffort: 'low' };

async function events(res: Response): Promise<ChatStreamEvent[]> {
  return (await res.text())
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

beforeEach(() => {
  rt.runAgent.mockReset().mockImplementation(async (o: { emit: (e: ChatStreamEvent) => void }) => {
    o.emit({ t: 'finish', reason: 'stop' });
    return { text: '', paused: false, usage: {}, sources: [] };
  });
  for (const f of Object.values(sbx)) f.mockReset();
});

describe('/api/chat body schema (v3 fields)', () => {
  it.each([
    ['bad conversationId', { conversationId: 'has space' }],
    ['too long conversationId', { conversationId: 'a'.repeat(65) }],
    ['too many approvals', { resume: { approvals: Array.from({ length: 5 }, () => ({ token: 't', approved: true })) } }],
    ['approval without boolean', { resume: { approvals: [{ token: 't', approved: 'yes' }] } }],
    ['bad desktop id', { sandboxes: { desktop: { id: 'BAD/../id', token: 'a'.repeat(24) } } }],
    ['bad desktop token', { sandboxes: { desktop: { id: 'sbxold0001', token: 'short' } } }],
    ['non-boolean browser flag', { tools: { browser: 'yes' } }],
    ['oversized anthropic key', { tools: { keys: { anthropic: 'k'.repeat(401) } } }],
  ])('rejects %s with 400', async (_n, extra) => {
    const res = await POST(req({ ...base, ...extra }));
    expect(res.status).toBe(400);
    expect(rt.runAgent).not.toHaveBeenCalled();
  });

  it('accepts the v2 body unchanged: no approvals, no computer tools, no sandbox auth', async () => {
    const res = await POST(req(base));
    expect(res.status).toBe(200);
    await events(res);
    expect(rt.runAgent).toHaveBeenCalledTimes(1);
    const o = rt.runAgent.mock.calls[0][0];
    expect(o.tools).toEqual([]);
    expect(o.approvals).toBeUndefined();
    expect(o.preApproved).toBeUndefined();
    expect(o.maxSteps).toBeUndefined();
    expect(o.messages[0].content).not.toMatch(/When to call whom/);
    expect(sbx.authorizeOptional).not.toHaveBeenCalled();
  });

  it('accepts all v3 fields', async () => {
    sbx.authorizeOptional.mockResolvedValue(null);
    const res = await POST(
      req({
        ...base,
        conversationId: 'conv_1',
        resume: { approvals: [] },
        sandboxes: { desktop: { id: 'sbxold0001', token: 'a'.repeat(24) } },
        tools: { browser: true, desktop: false, keys: { anthropic: 'sk-ant-x' } },
      }),
    );
    expect(res.status).toBe(200);
  });
});

describe('/api/chat browser wiring', () => {
  it('without sandbox access: warning and the chat continues without computer tools', async () => {
    sbx.authorizeOptional.mockResolvedValue(null);
    const ev = await events(await POST(req({ ...base, conversationId: 'conv1', tools: { browser: true } })));
    expect(ev[0]).toEqual({ t: 'warning', message: 'Browser use needs sandbox access (Settings → Sandbox).' });
    const o = rt.runAgent.mock.calls[0][0];
    expect(o.tools).toEqual([]);
    expect(o.approvals).toBeUndefined();
  });

  it('without a conversation id the browser is not enabled', async () => {
    const ev = await events(await POST(req({ ...base, tools: { browser: true } })));
    expect(ev[0].t).toBe('warning');
    expect(sbx.authorizeOptional).not.toHaveBeenCalled();
    expect(rt.runAgent.mock.calls[0][0].tools).toEqual([]);
  });

  it('with access: browse + ask_user, routing hint, orchestrator step budget and signed approvals bound to owner + conversation', async () => {
    sbx.authorizeOptional.mockResolvedValue(auth);
    await events(await POST(req({ ...base, conversationId: 'conv1', tools: { browser: true, webSearch: false } })));
    const o = rt.runAgent.mock.calls[0][0];
    expect(o.tools.map((t: { name: string }) => t.name)).toEqual(['browse', 'ask_user']);
    expect(o.tools.map((t: { name: string }) => t.name)).not.toContain('computer_action');
    expect(o.messages[0].content).toMatch(/When to call whom/);
    expect(o.maxSteps).toBe(8);
    const token = o.approvals.sign('browser_click', '{"ref":"e2"}', { title: 'Click', detail: 'd', risk: 'high', sandboxId: 'sbxold0001' });
    const { verifyApproval } = await import('@/lib/agent/approval');
    const v = verifyApproval(token, { owner: auth.ownerHash, conv: 'conv1' });
    expect(v).toMatchObject({ ok: true, payload: { tool: 'browser_click', sid: 'sbxold0001', title: 'Click' } });
    expect(verifyApproval(token, { owner: auth.ownerHash, conv: 'other' }).ok).toBe(false);
  });

  it('resume: verified tokens become preApproved actions; invalid ones become warnings', async () => {
    sbx.authorizeOptional.mockResolvedValue(auth);
    sbx.connectDesktop.mockResolvedValue({ commands: { run: vi.fn() }, files: { read: vi.fn(), write: vi.fn() } });
    const good = signApproval({ tool: 'browser_click', args: '{"ref":"e2"}', title: 'Click “Confirm order”', owner: auth.ownerHash, conv: 'conv1', sid: 'sbxold0001' });
    const foreign = signApproval({ tool: 'browser_click', args: '{"ref":"e2"}', title: 'x', owner: 'z'.repeat(32), conv: 'conv1', sid: 'sbxold0001' });
    const ev = await events(
      await POST(
        req({
          ...base,
          conversationId: 'conv1',
          tools: { browser: true },
          sandboxes: { desktop: { id: 'sbxold0001', token: 'a'.repeat(24) } },
          resume: { approvals: [{ token: good, approved: true }, { token: foreign, approved: true }] },
        }),
      ),
    );
    const o = rt.runAgent.mock.calls[0][0];
    expect(o.preApproved).toHaveLength(1);
    expect(o.preApproved[0]).toMatchObject({ approved: true, title: 'Click “Confirm order”', args: { ref: 'e2' } });
    expect(o.preApproved[0].tool.name).toBe('browser_click');
    expect(ev.filter((e) => e.t === 'warning')).toEqual([{ t: 'warning', message: 'Invalid approval.' }]);
  });

  it('resume with browser use off is ignored with a warning', async () => {
    const ev = await events(await POST(req({ ...base, conversationId: 'conv1', resume: { approvals: [{ token: 'x.y', approved: true }] } })));
    expect(ev[0].t).toBe('warning');
    expect(rt.runAgent.mock.calls[0][0].preApproved).toBeUndefined();
  });
});
