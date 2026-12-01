import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@/lib/agent/types';
import type { ChatStreamEvent } from '@/lib/chat/protocol';
import { ctxFor, defaultDriver, fakeDesktop, inspectOf, page, scriptedModel, type Step } from './browser-tools-fixtures';

vi.mock('server-only', () => ({}));
const inception = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/server/inception', () => ({
  inceptionFetch: inception.fetch,
  UpstreamError: class UpstreamError extends Error {},
}));

const { prepareBrowserMessages, runBrowserAgent, STEP_LIMIT_PREFIX, BROWSER_SYSTEM_PROMPT } = await import('@/lib/agents/browser-agent');
const { PAGE_OPEN } = await import('@/lib/sandbox/browser/tools');

const snap = (label: string, url: string) => `[${label}] ok -> ${url}\nURL: ${url}\nTitle: T\n${PAGE_OPEN}\n- big snapshot ${'x'.repeat(5000)}\n</page>`;

function history(n: number): AgentMessage[] {
  const msgs: AgentMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'Task: do it\n\nCurrent page:\nURL: https://a.com\n' + PAGE_OPEN + '\nstart\n</page>' },
  ];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'browser_click', arguments: `{"ref":"e${i}"}` } }] });
    msgs.push({ role: 'tool', tool_call_id: `c${i}`, content: snap(`click e${i}`, `https://a.com/${i}`) });
  }
  return msgs;
}

describe('prepareBrowserMessages (snapshot hygiene)', () => {
  it('keeps only the latest full snapshot; older ones become one-line action logs', () => {
    const msgs = history(5);
    const out = prepareBrowserMessages(msgs);
    const tools = out.filter((m) => m.role === 'tool') as { content: string }[];
    expect(tools.slice(0, 4).every((t) => !t.content.includes(PAGE_OPEN))).toBe(true);
    expect(tools[0].content).toBe('[click e0] ok -> https://a.com/0 (older snapshot omitted)');
    expect(tools[4].content).toBe(msgs[msgs.length - 1].content as string);
    // The start-page snapshot in the task message is dropped too.
    expect(out[1].content).not.toContain(PAGE_OPEN);
    expect(out[1].content).toMatch(/^Task: do it/);
    // Inputs are not mutated.
    expect((msgs[3] as { content: string }).content).toContain(PAGE_OPEN);
  });

  it('preserves the system message and assistant/tool pairing', () => {
    const msgs = history(6);
    const out = prepareBrowserMessages(msgs);
    expect(out).toHaveLength(msgs.length);
    expect(out[0]).toBe(msgs[0]);
    out.forEach((m, i) => {
      expect(m.role).toBe(msgs[i].role);
      if (m.role === 'tool') expect(m.tool_call_id).toBe((msgs[i] as { tool_call_id: string }).tool_call_id);
      if (m.role === 'assistant') expect(m).toBe(msgs[i]);
    });
  });

  it('keeps a long run small (25 steps stay well under ~30k tokens)', () => {
    const out = prepareBrowserMessages(history(25));
    const chars = out.reduce((n, m) => n + (m.content ?? '').length + JSON.stringify((m as { tool_calls?: unknown }).tool_calls ?? '').length, 0);
    expect(chars).toBeLessThan(30_000 * 4 * 0.25);
  });

  it('keeps the latest extract (shortened older ones) and returns the same array when nothing changes', () => {
    const msgs = history(0);
    msgs.splice(1, 1, { role: 'user', content: 'Task: only' });
    expect(prepareBrowserMessages(msgs)).toBe(msgs);
    const ex = (t: string): AgentMessage => ({ role: 'tool', tool_call_id: t, content: `[extract] https://a.com\n${PAGE_OPEN}\n${'row\n'.repeat(2000)}</page>` });
    const m2: AgentMessage[] = [
      ...msgs,
      { role: 'assistant', content: null, tool_calls: [{ id: 'x1', type: 'function', function: { name: 'browser_extract', arguments: '{}' } }] },
      ex('x1'),
      { role: 'assistant', content: null, tool_calls: [{ id: 'x2', type: 'function', function: { name: 'browser_extract', arguments: '{}' } }] },
      ex('x2'),
    ];
    const out = prepareBrowserMessages(m2);
    expect((out[3] as { content: string }).content.length).toBeLessThan(1700);
    expect(out[5]).toBe(m2[5]);
  });
});

describe('runBrowserAgent with a fake model stream', () => {
  beforeEach(() => {
    inception.fetch.mockReset();
  });

  function play(steps: Step[]) {
    const m = scriptedModel(steps);
    inception.fetch.mockImplementation(m.impl);
    return m;
  }

  it('opens the start page server-side, returns done summary/data/sources, and does not pause the orchestrator', async () => {
    const f = fakeDesktop(defaultDriver({ goto: (c) => ({ ok: true, url: c.url, title: 'Shop' }), snapshot: () => page() }));
    const m = play([
      { calls: [{ name: 'browser_type', args: { ref: 'e1', text: 'socks', submit: true } }] },
      { text: 'ok', calls: [{ name: 'browser_done', args: { summary: 'Socks cost £5 (https://shop.example.com/)', data: '[{"item":"socks","price":5}]' } }] },
    ]);
    const { ctx, pause, events } = ctxFor();
    const touch = vi.fn();
    const r = await runBrowserAgent({ task: 'Find sock prices on shop.example.com', startUrl: 'https://shop.example.com/', desktop: f.desktop, sandboxId: 'sbxtest0001', touch, request: { model: 'mercury-2' }, ctx });
    expect(r).toMatchObject({ summary: 'Socks cost £5 (https://shop.example.com/)', data: '[{"item":"socks","price":5}]', paused: false, stepLimit: false });
    expect(r.sources[0].url).toBe('https://shop.example.com/');
    expect(pause).not.toHaveBeenCalled();
    expect(touch).toHaveBeenCalled();
    expect(f.calls[0]).toEqual({ cmd: 'goto', url: 'https://shop.example.com/' });
    // First model call: system prompt + task with the start page snapshot.
    expect(m.bodies[0].messages[0].content).toBe(BROWSER_SYSTEM_PROMPT);
    expect(m.bodies[0].messages[1].content).toContain('Current page:');
    expect(m.bodies[0].tools!.map((t) => t.function.name)).toContain('browser_done');
    expect(m.bodies).toHaveLength(2);
    // agent start/end events, end carries the done summary; text stays private.
    const agent = events.filter((e) => e.t === 'agent') as Extract<ChatStreamEvent, { t: 'agent' }>[];
    expect(agent.map((e) => e.status)).toEqual(['start', 'end']);
    expect(agent[1].summary).toBe('Socks cost £5 (https://shop.example.com/)');
    expect(events.some((e) => e.t === 'text')).toBe(false);
    expect(events.filter((e) => e.t === 'tool_start').map((e) => (e as { name: string }).name)).toEqual(['browser_type', 'browser_done']);
    // allowed.json written by the server with the task domain.
    expect(JSON.parse(f.files.get('/home/user/.dllm/allowed.json')!).domains).toContain('example.com');
  });

  it('marks a run that hits the step limit with [step-limit]', async () => {
    const f = fakeDesktop(defaultDriver());
    const m = play([{ calls: [{ name: 'browser_scroll', args: { direction: 'down' } }] }]);
    inception.fetch.mockImplementation(async (p: string, body: { tool_choice?: string }) =>
      body.tool_choice === 'none' ? (await import('./browser-tools-fixtures')).sseResponse({ text: 'Scrolled a lot, found nothing yet.' }) : m.impl(p, body),
    );
    const { ctx, events } = ctxFor();
    const r = await runBrowserAgent({ task: 'Scroll forever', desktop: f.desktop, sandboxId: 'sbxtest0001', touch: () => {}, request: {}, ctx, maxSteps: 3 });
    expect(r.stepLimit).toBe(true);
    expect(r.summary.startsWith(STEP_LIMIT_PREFIX)).toBe(true);
    expect(r.summary).toMatch(/found nothing yet/);
    const end = events.find((e) => e.t === 'agent' && e.status === 'end') as { summary: string };
    expect(end.summary.startsWith(STEP_LIMIT_PREFIX)).toBe(true);
  });

  it('stops for approval on "Confirm order": approval event, paused, orchestrator paused, nothing clicked', async () => {
    const f = fakeDesktop(defaultDriver({ inspect: () => inspectOf({ name: 'Confirm order', text: 'Confirm order', isSubmit: true }) }));
    play([{ calls: [{ name: 'browser_click', args: { ref: 'e2' } }] }, { text: 'should not run' }]);
    const { ctx, pause, events } = ctxFor();
    const sign = vi.fn(() => 'signed.token');
    const r = await runBrowserAgent({
      task: 'Order socks on shop.example.com',
      desktop: f.desktop,
      sandboxId: 'sbxtest0001',
      touch: () => {},
      request: {},
      ctx: { ...ctx, approvals: { sign } },
    });
    expect(r.paused).toBe(true);
    expect(r.summary).toMatch(/waiting for the user to approve/);
    expect(pause).toHaveBeenCalled();
    expect(f.calls.some((c) => c.cmd === 'click')).toBe(false);
    expect(sign).toHaveBeenCalledWith('browser_click', '{"ref":"e2"}', expect.objectContaining({ risk: 'high', sandboxId: 'sbxtest0001' }));
    const ap = events.find((e) => e.t === 'approval') as Extract<ChatStreamEvent, { t: 'approval' }>;
    expect(ap).toMatchObject({ toolName: 'browser_click', approvalToken: 'signed.token', risk: 'high' });
    expect(ap.screenshot).toMatch(/^data:image\/jpeg;base64,/);
    expect(inception.fetch).toHaveBeenCalledTimes(1);
  });

  it('without an approvals context, risky actions are refused (fail closed)', async () => {
    const f = fakeDesktop(defaultDriver({ inspect: () => inspectOf({ name: 'Buy now' }) }));
    const m = play([
      { calls: [{ name: 'browser_click', args: { ref: 'e2' } }] },
      { calls: [{ name: 'browser_done', args: { summary: 'Could not buy.' } }] },
    ]);
    const { ctx } = ctxFor();
    const r = await runBrowserAgent({ task: 't', desktop: f.desktop, sandboxId: 'sbxtest0001', touch: () => {}, request: {}, ctx });
    expect(r.summary).toBe('Could not buy.');
    expect(f.calls.some((c) => c.cmd === 'click')).toBe(false);
    const toolMsg = m.bodies[1].messages.find((x) => x.role === 'tool')!;
    expect(toolMsg.content).toMatch(/^Blocked:/);
  });

  it('a sensitive field is blocked with the take-over message', async () => {
    const f = fakeDesktop(defaultDriver({ inspect: () => inspectOf({ role: 'textbox', name: 'Password', inputType: 'password', sensitive: true }) }));
    const m = play([
      { calls: [{ name: 'browser_type', args: { ref: 'e1', text: 'hunter2' } }] },
      { calls: [{ name: 'browser_done', args: { summary: 'Login needed; take over.' } }] },
    ]);
    const { ctx } = ctxFor();
    await runBrowserAgent({ task: 't', desktop: f.desktop, sandboxId: 'sbxtest0001', touch: () => {}, request: {}, ctx: { ...ctx, approvals: { sign: () => 'x' } } });
    expect(f.calls.some((c) => c.cmd === 'type')).toBe(false);
    expect(m.bodies[1].messages.find((x) => x.role === 'tool')!.content).toBe('Blocked: Take over to type this yourself.');
  });

  it('older snapshots are compacted before later model calls', async () => {
    const f = fakeDesktop(defaultDriver());
    const m = play([
      { calls: [{ name: 'browser_scroll', args: { direction: 'down' } }] },
      { calls: [{ name: 'browser_scroll', args: { direction: 'down' } }] },
      { calls: [{ name: 'browser_done', args: { summary: 'ok' } }] },
    ]);
    const { ctx } = ctxFor();
    await runBrowserAgent({ task: 't', desktop: f.desktop, sandboxId: 'sbxtest0001', touch: () => {}, request: {}, ctx });
    const third = m.bodies[2].messages.filter((x) => x.role === 'tool');
    expect(third[0].content).toMatch(/older snapshot omitted/);
    expect(third[1].content).toContain(PAGE_OPEN);
  });
});
