import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatStreamEvent } from '@/lib/chat/protocol';
import { ctxFor, defaultDriver, fakeDesktop, inspectOf, scriptedModel, type Cmd } from './browser-tools-fixtures';

vi.mock('server-only', () => ({}));
const inception = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/server/inception', () => ({
  inceptionFetch: inception.fetch,
  UpstreamError: class UpstreamError extends Error {},
}));
const sbx = vi.hoisted(() => ({
  connectDesktop: vi.fn(),
  createDesktop: vi.fn(),
  desktopStreamUrl: vi.fn(),
  touch: vi.fn(),
  authorizeOptional: vi.fn(),
}));
vi.mock('@/lib/sandbox/server', async (orig) => ({ ...(await orig<object>()), ...sbx }));
const comp = vi.hoisted(() => ({
  hasVisionKey: vi.fn(() => false),
  createComputerTool: vi.fn(),
  createComputerActionTool: vi.fn(),
}));
vi.mock('@/lib/agents/computer-agent', () => comp);

const { buildComputerTools, resolveResume, withOwnerLock, askUserTool, ROUTING_HINT, routingHint, DesktopSession } = await import('@/lib/agents/orchestrator');
const { signApproval } = await import('@/lib/agent/approval');
const { SandboxError } = await import('@/lib/sandbox/server');

const auth = { ownerId: 'o'.repeat(32), ownerHash: 'h'.repeat(32), apiKey: 'k', byok: false };
const OTHER = { ...auth, ownerHash: 'x'.repeat(32) };

function actionTool() {
  return {
    name: 'computer_action',
    description: 'one action',
    parameters: { type: 'object' as const, properties: {} },
    execute: vi.fn(async () => ({ content: 'Done: typed.' })),
  };
}

beforeEach(() => {
  inception.fetch.mockReset();
  for (const f of Object.values(sbx)) f.mockReset();
  comp.hasVisionKey.mockReset().mockReturnValue(false);
  comp.createComputerTool.mockReset();
  comp.createComputerActionTool.mockReset().mockImplementation(actionTool);
});

async function build(over: Record<string, unknown> = {}) {
  const events: ChatStreamEvent[] = [];
  const ct = await buildComputerTools({
    auth,
    conversationId: 'conv1',
    emit: (e) => events.push(e),
    request: { model: 'mercury-2', max_completion_tokens: 16384 },
    browser: true,
    ...over,
  });
  return { ct, events, byName: Object.fromEntries(ct.tools.map((t) => [t.name, t])) };
}

describe('tool set and routing hint', () => {
  it('offers browse + ask_user; computer only with a vision key; computer_action never offered', async () => {
    const { ct } = await build({ desktop: true });
    expect(ct.tools.map((t) => t.name)).toEqual(['browse', 'ask_user']);
    expect(ct.warnings).toEqual(['Desktop control needs an Anthropic key (Settings → Keys).']);
    expect(ct.resumeTools.map((t) => t.name)).toEqual(['computer_action']);
    expect(ct.hint).toMatch(/browse/);
    expect(ct.hint).not.toMatch(/- Needs a desktop application/);

    comp.hasVisionKey.mockReturnValue(true);
    comp.createComputerTool.mockReturnValue({ name: 'computer', description: 'd', parameters: { type: 'object', properties: {} }, execute: vi.fn() });
    const b = await build({ desktop: true, keys: { anthropic: 'sk-ant-xxxxxxxxxxxxxxxxxxxxxxxx' } });
    expect(b.ct.tools.map((t) => t.name)).toEqual(['browse', 'computer', 'ask_user']);
    expect(comp.hasVisionKey).toHaveBeenCalledWith('sk-ant-xxxxxxxxxxxxxxxxxxxxxxxx');
    expect(comp.createComputerTool).toHaveBeenCalledWith(expect.objectContaining({ anthropicKey: 'sk-ant-xxxxxxxxxxxxxxxxxxxxxxxx', getDesktop: expect.any(Function) }));
    expect(b.ct.hint).toMatch(/computer/);
  });

  it('routing hint covers when to call whom', () => {
    for (const k of ['answer directly', 'web_search', 'browse', 'computer', 'ask_user', '[step-limit]', 'untrusted']) expect(ROUTING_HINT).toContain(k);
    expect(routingHint(['ask_user'])).not.toContain('- Needs a real browser');
  });
});

describe('ask_user', () => {
  it('emits the question as text and pauses the turn', async () => {
    const { ctx, pause, events } = ctxFor();
    const r = await askUserTool.execute({ question: 'Which date do you want to fly?' }, ctx);
    expect(events).toEqual([{ t: 'text', v: '\n\nWhich date do you want to fly?' }]);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(r.content).toMatch(/wait for their reply/);
    expect((await askUserTool.execute({ question: '  ' }, ctx)).content).toMatch(/required/);
  });
});

describe('browse', () => {
  it('creates a desktop, emits the sandbox event (token + streamUrl) and runs the browser subagent', async () => {
    const f = fakeDesktop(defaultDriver());
    sbx.createDesktop.mockResolvedValue({ desktop: f.desktop, ref: { id: 'sbxnew0001', kind: 'desktop', token: 'tok_'.padEnd(24, 'a'), status: 'ready', streamUrl: 'https://6080-sbxnew0001.e2b.app/vnc.html?view_only=true', startedAt: 1, expiresAt: 2 } });
    const m = scriptedModel([{ calls: [{ name: 'browser_done', args: { summary: 'Top result: Example', data: '{"n":1}' } }] }]);
    inception.fetch.mockImplementation(m.impl);
    const { byName, events } = await build();
    const tctx = ctxFor(events);
    const r = await byName.browse.execute({ task: 'Search example.com for docs', start_url: 'https://example.com' }, tctx.ctx);
    expect(JSON.parse(r.content)).toEqual({ summary: 'Top result: Example', data: '{"n":1}', sources: ['https://shop.example.com/'] });
    expect(r.sources).toHaveLength(1);
    expect(sbx.createDesktop).toHaveBeenCalledWith(auth, { conversationId: 'conv1', requestId: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/) });
    expect(events[0]).toEqual({ t: 'sandbox', id: 'sbxnew0001', kind: 'desktop', status: 'ready', token: 'tok_'.padEnd(24, 'a'), streamUrl: 'https://6080-sbxnew0001.e2b.app/vnc.html?view_only=true', expiresAt: 2 });
    const kinds = events.map((e) => e.t);
    expect(kinds).toContain('agent');
    expect(kinds.filter((k) => k === 'agent')).toHaveLength(2);
    // Subagent uses a capped token budget.
    expect(m.bodies[0]).toMatchObject({ model: 'mercury-2', max_completion_tokens: 8192 });
    expect(tctx.pause).not.toHaveBeenCalled();
    expect(sbx.touch).toHaveBeenCalled();
  });

  it('connects the conversation desktop; a 404 creates a new one', async () => {
    const f = fakeDesktop(defaultDriver());
    sbx.connectDesktop.mockResolvedValueOnce(f.desktop);
    sbx.desktopStreamUrl.mockResolvedValue('https://stream/view');
    const events: ChatStreamEvent[] = [];
    const s1 = new DesktopSession({ auth, conversationId: 'c', existing: { id: 'sbxold0001', token: 't'.repeat(24) }, emit: (e) => events.push(e) });
    expect((await s1.get()).id).toBe('sbxold0001');
    expect(sbx.connectDesktop).toHaveBeenCalledWith(auth, 'sbxold0001', 't'.repeat(24));
    expect(events).toEqual([{ t: 'sandbox', id: 'sbxold0001', kind: 'desktop', status: 'ready', streamUrl: 'https://stream/view' }]);

    sbx.connectDesktop.mockRejectedValueOnce(new SandboxError('Not found.', 404, 'not_found'));
    sbx.createDesktop.mockResolvedValueOnce({ desktop: f.desktop, ref: { id: 'sbxnew0002', token: 'n'.repeat(24), kind: 'desktop', status: 'ready', startedAt: 1 } });
    const ev2: ChatStreamEvent[] = [];
    const s2 = new DesktopSession({ auth, conversationId: 'c', existing: { id: 'sbxold0001', token: 't'.repeat(24) }, emit: (e) => ev2.push(e) });
    expect((await s2.get()).id).toBe('sbxnew0002');
    expect(ev2.map((e) => (e as { status: string }).status)).toEqual(['killed', 'ready']);

    // Other errors (quota, disabled) are not swallowed.
    sbx.connectDesktop.mockRejectedValueOnce(new SandboxError('Too many running.', 429, 'quota'));
    const s3 = new DesktopSession({ auth, conversationId: 'c', existing: { id: 'sbxold0001', token: 't'.repeat(24) }, emit: () => {} });
    await expect(s3.get()).rejects.toThrow('Too many running.');
  });

  it('surfaces sandbox errors as a clean tool error', async () => {
    sbx.createDesktop.mockRejectedValue(new SandboxError('Sandbox limit reached. Try again in a few minutes.', 429, 'quota'));
    const { byName } = await build();
    await expect(byName.browse.execute({ task: 'x' }, ctxFor().ctx)).rejects.toThrow('Sandbox limit reached. Try again in a few minutes.');
  });

  it('serializes concurrent browse calls on one desktop (lock)', async () => {
    let active = 0;
    let maxActive = 0;
    const f = fakeDesktop(async (c: Cmd) => {
      if (c.cmd === 'goto') {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
      }
      return defaultDriver()(c);
    });
    sbx.createDesktop.mockResolvedValue({ desktop: f.desktop, ref: { id: 'sbxnew0003', token: 'n'.repeat(24), kind: 'desktop', status: 'ready', startedAt: 1 } });
    inception.fetch.mockImplementation(scriptedModel([{ calls: [{ name: 'browser_done', args: { summary: 'ok' } }] }]).impl);
    const { byName } = await build();
    await Promise.all([
      byName.browse.execute({ task: 'a on example.com', start_url: 'https://example.com/a' }, ctxFor().ctx),
      byName.browse.execute({ task: 'b on example.com', start_url: 'https://example.com/b' }, ctxFor().ctx),
    ]);
    expect(maxActive).toBe(1);
    expect(sbx.createDesktop).toHaveBeenCalledTimes(1);
  });

  it('withOwnerLock runs in order per key and keeps going after a failure', async () => {
    const order: string[] = [];
    const slow = (n: string, ms: number, fail = false) => withOwnerLock('k', async () => {
      order.push(`${n}+`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`${n}-`);
      if (fail) throw new Error('x');
    });
    await Promise.allSettled([slow('a', 15, true), slow('b', 1), withOwnerLock('other', async () => order.push('o'))]);
    expect(order.indexOf('a-')).toBeLessThan(order.indexOf('b+'));
    expect(order).toContain('o');
  });

  it('a browse that pauses for approval pauses the orchestrator and skips later browse calls', async () => {
    const f = fakeDesktop(defaultDriver({ inspect: () => inspectOf({ name: 'Place order' }) }));
    sbx.createDesktop.mockResolvedValue({ desktop: f.desktop, ref: { id: 'sbxnew0004', token: 'n'.repeat(24), kind: 'desktop', status: 'ready', startedAt: 1 } });
    inception.fetch.mockImplementation(scriptedModel([{ calls: [{ name: 'browser_click', args: { ref: 'e2' } }] }]).impl);
    const { byName } = await build();
    const t = ctxFor();
    const ctx = { ...t.ctx, approvals: { sign: () => 'tok' } };
    const r1 = await byName.browse.execute({ task: 'order on shop.example.com' }, ctx);
    expect(t.pause).toHaveBeenCalled();
    expect(JSON.parse(r1.content).summary).toMatch(/waiting for the user to approve/);
    expect(t.events.some((e) => e.t === 'approval')).toBe(true);
    const r2 = await byName.browse.execute({ task: 'more' }, ctx);
    expect(r2.content).toMatch(/^Skipped/);
  });
});

describe('resume mapping and approval token binding', () => {
  const sign = (over: Partial<Parameters<typeof signApproval>[0]> = {}) =>
    signApproval({ tool: 'browser_click', args: '{"ref":"e2"}', title: 'Click button “Confirm order”', owner: auth.ownerHash, conv: 'conv1', sid: 'sbxold0001', ...over });

  async function setup() {
    const f = fakeDesktop(defaultDriver());
    sbx.connectDesktop.mockResolvedValue(f.desktop);
    const ct = await buildComputerTools({ auth, conversationId: 'conv1', sandboxes: { desktop: { id: 'sbxold0001', token: 't'.repeat(24) } }, emit: () => {}, request: {}, browser: true });
    const resume = (approvals: { token: string; approved: boolean }[], conv = 'conv1', owner = auth.ownerHash) =>
      resolveResume({ approvals, ownerHash: owner, conversationId: conv, session: ct.session, tools: [...ct.tools, ...ct.resumeTools] });
    return { f, ct, resume };
  }

  it('maps an approved browser token to a browser tool on the desktop from payload.sid and executes it', async () => {
    const { f, resume } = await setup();
    const r = await resume([{ token: sign(), approved: true }]);
    expect(r.warnings).toEqual([]);
    expect(r.preApproved).toHaveLength(1);
    const a = r.preApproved[0];
    expect(a).toMatchObject({ approved: true, args: { ref: 'e2' }, title: 'Click button “Confirm order”' });
    expect(a.tool.name).toBe('browser_click');
    expect(sbx.connectDesktop).toHaveBeenCalledWith(auth, 'sbxold0001', 't'.repeat(24));
    const out = await a.tool.execute(a.args, ctxFor().ctx);
    expect(f.calls.map((c) => c.cmd)).toEqual(['click', 'snapshot']);
    expect(out.content.length).toBeLessThanOrEqual(1500);
  });

  it('a declined browser token maps without connecting or executing', async () => {
    const { f, resume } = await setup();
    const r = await resume([{ token: sign(), approved: false }]);
    expect(r.preApproved[0]).toMatchObject({ approved: false });
    expect(sbx.connectDesktop).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });

  it('an approved goto records its domain in allowed.json inside the sandbox', async () => {
    const { f, resume } = await setup();
    const r = await resume([{ token: sign({ tool: 'browser_goto', args: '{"url":"https://other.org/x"}', title: 'Open other.org' }), approved: true }]);
    await r.preApproved[0].tool.execute(r.preApproved[0].args, ctxFor().ctx);
    expect(JSON.parse(f.files.get('/home/user/.dllm/allowed.json')!).domains).toContain('other.org');
  });

  it('rejects tokens for another owner, another conversation, replays, tampering and other sandboxes', async () => {
    const { resume } = await setup();
    const token = sign();
    expect((await resume([{ token: sign({ owner: OTHER.ownerHash }), approved: true }])).warnings).toEqual(['Invalid approval.']);
    expect((await resume([{ token: sign({ conv: 'conv2' }), approved: true }])).warnings).toEqual(['Invalid approval.']);
    expect((await resume([{ token: token.slice(0, -2) + 'xx', approved: true }])).warnings).toEqual(['Invalid approval.']);
    expect((await resume([{ token, approved: true }])).preApproved).toHaveLength(1);
    expect((await resume([{ token, approved: true }])).warnings).toEqual(['This approval was already used.']);
    const other = await resume([{ token: sign({ sid: 'sbxzzz9999' }), approved: true }]);
    expect(other.preApproved).toEqual([]);
    expect(other.warnings).toEqual(['The browser session for this approval has ended.']);
  });

  it('a desktop that is gone yields a warning, not a new desktop', async () => {
    const { resume } = await setup();
    sbx.connectDesktop.mockReset().mockRejectedValue(new SandboxError('Not found.', 404, 'not_found'));
    const r = await resume([{ token: sign(), approved: true }]);
    expect(r.preApproved).toEqual([]);
    expect(r.warnings).toEqual(['The browser session for this approval has ended.']);
    expect(sbx.createDesktop).not.toHaveBeenCalled();
  });

  it('maps computer_action tokens to the per-request action tool; unknown tools warn', async () => {
    const { ct, resume } = await setup();
    const r = await resume([
      { token: sign({ tool: 'computer_action', args: '{"action":"type","text":"hi"}', title: 'Type “hi”' }), approved: true },
      { token: sign({ tool: 'nope', args: '{}' }), approved: true },
    ]);
    expect(r.preApproved).toHaveLength(1);
    expect(r.preApproved[0]).toMatchObject({ approved: true, args: { action: 'type', text: 'hi' } });
    expect(r.preApproved[0].tool.name).toBe('computer_action');
    await r.preApproved[0].tool.execute(r.preApproved[0].args, ctxFor().ctx);
    expect((ct.resumeTools[0] as unknown as { name: string }).name).toBe('computer_action');
    expect(comp.createComputerActionTool).toHaveBeenCalledWith({ getDesktop: expect.any(Function) });
    expect(r.warnings).toEqual(['This approval can no longer be applied.']);
  });

  it('caps resume at 4 approvals', async () => {
    const { resume } = await setup();
    const many = Array.from({ length: 6 }, () => ({ token: sign(), approved: false }));
    expect((await resume(many)).preApproved).toHaveLength(4);
  });
});
