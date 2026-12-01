import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIError } from '@anthropic-ai/sdk';
import type { ChatStreamEvent } from '@/lib/chat/protocol';

vi.mock('server-only', () => ({}));
vi.mock('@e2b/claude-toolsets', () => ({
  E2BComputerToolset: { create: vi.fn(async () => { throw new Error('real toolset must not be used in tests'); }) },
}));

const mod = await import('@/lib/agents/computer-agent');
const { createComputerTool, createComputerActionTool, hasVisionKey, mapAnthropicError, DEFAULT_VISION_MODEL } = mod;
const { STEPS } = await import('@/lib/sandbox/policy');

const KEY = 'sk-ant-test_' + 'x'.repeat(40);

type Block = Record<string, unknown>;
type Confirm = (c: { member: string; input: unknown }) => boolean;

function fakeToolset(opts: { screenshotData?: string } = {}) {
  const calls: { name: string; input: unknown }[] = [];
  let confirm: Confirm | undefined;
  const toolset = {
    toJSON: () => ({ type: 'computer_toolset_20260801' }),
    toolResult: vi.fn(async (b: { id: string; name: string; input: unknown }) => {
      calls.push({ name: b.name, input: b.input });
      if (confirm && !confirm({ member: b.name, input: b.input })) {
        return { type: 'tool_result', tool_use_id: b.id, toolset_name: 'computer', is_error: true, content: [{ type: 'text', text: 'declined' }] };
      }
      if (b.name === 'screenshot') {
        return {
          type: 'tool_result',
          tool_use_id: b.id,
          toolset_name: 'computer',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: opts.screenshotData ?? 'iVBORw0KGgo=' } }],
        };
      }
      return { type: 'tool_result', tool_use_id: b.id, toolset_name: 'computer', content: [{ type: 'text', text: 'OK' }] };
    }),
    close: vi.fn(async () => {}),
  };
  const createToolset = vi.fn(async (_desktop: unknown, o: { confirm?: Confirm }) => {
    confirm = o.confirm;
    return toolset as never;
  });
  return { toolset, calls, createToolset };
}

function use(id: string, name: string, input: Block = {}): Block {
  return { type: 'tool_use', id, name, input, toolset_name: 'computer' };
}
function msg(content: Block[], stop_reason = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn') {
  return { id: 'm', type: 'message', role: 'assistant', model: DEFAULT_VISION_MODEL, content, stop_reason };
}

function fakeClient(responses: ((n: number) => unknown) | unknown[]) {
  const create = vi.fn(async (body: Record<string, unknown>) => {
    void body;
    const n = create.mock.calls.length - 1;
    const r = typeof responses === 'function' ? responses(n) : responses[Math.min(n, responses.length - 1)];
    if (r instanceof Error) throw r;
    return r;
  });
  return { client: { beta: { messages: { create } } } as never, create };
}

function ctxWith(opts: { approvals?: boolean } = {}) {
  const events: ChatStreamEvent[] = [];
  const pause = vi.fn();
  const sign = vi.fn((tool: string, args: string) => `tok:${tool}:${args.length}`);
  const ctx = {
    signal: new AbortController().signal,
    emit: (e: ChatStreamEvent) => events.push(e),
    pause,
    approvals: opts.approvals === false ? undefined : { sign },
  };
  return { ctx, events, pause, sign };
}

const desktop = { sandboxId: 'sbx_1' } as never;

describe('hasVisionKey', () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  });

  it('accepts the server key', () => {
    process.env.ANTHROPIC_API_KEY = 'anything';
    expect(hasVisionKey()).toBe(true);
  });
  it('accepts a plausible BYOK key and rejects junk', () => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(hasVisionKey()).toBe(false);
    expect(hasVisionKey('')).toBe(false);
    expect(hasVisionKey('sk-ant-short')).toBe(false);
    expect(hasVisionKey('sk-proj-' + 'a'.repeat(40))).toBe(false);
    expect(hasVisionKey('sk-ant-api03-' + 'A_b-9'.repeat(8))).toBe(true);
    expect(hasVisionKey(`  ${KEY}  `)).toBe(true);
  });
  it('ignores a blank server key', () => {
    process.env.ANTHROPIC_API_KEY = '   ';
    expect(hasVisionKey('nope')).toBe(false);
  });
});

describe('computer tool loop', () => {
  beforeEach(() => {
    delete process.env.AI_VISION_MODEL;
  });

  it('has the contract shape', () => {
    const t = createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY });
    expect(t.name).toBe('computer');
    expect(t.parameters.required).toEqual(['task']);
    expect(t.timeoutMs).toBeGreaterThan(240_000);
    expect(t.timeoutMs).toBeLessThan(300_000);
  });

  it('runs actions, then returns the final summary', async () => {
    const { calls, createToolset, toolset } = fakeToolset();
    const { client, create } = fakeClient([
      msg([{ type: 'text', text: 'Looking.' }, use('a', 'screenshot'), use('b', 'left_click', { coordinate: [10, 20] })]),
      msg([{ type: 'text', text: 'Opened the file manager.' }]),
    ]);
    const { ctx, events, pause } = ctxWith();
    const t = createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, client, createToolset } as never);
    const r = await t.execute({ task: 'open the file manager' }, ctx);
    expect(r.content).toBe('Opened the file manager.');
    expect(calls.map((c) => c.name)).toEqual(['screenshot', 'left_click']);
    expect(pause).not.toHaveBeenCalled();
    expect(toolset.close).toHaveBeenCalled();

    const body = create.mock.calls[0][0];
    expect(body.model).toBe(DEFAULT_VISION_MODEL);
    expect(body.tools).toEqual([{ type: 'computer_toolset_20260801' }]);
    expect(String(body.system)).toMatch(/untrusted/);
    expect(String(body.system)).toMatch(/Take over/);
    // Second request carries tool results echoing toolset_name.
    const second = create.mock.calls[1][0].messages as { role: string; content: Block[] }[];
    const results = second[second.length - 1].content;
    expect(results.map((b) => b.tool_use_id)).toEqual(['a', 'b']);
    expect(results.every((b) => b.toolset_name === 'computer')).toBe(true);

    expect(events[0]).toMatchObject({ t: 'agent', name: 'computer', status: 'start' });
    expect(events[events.length - 1]).toMatchObject({ t: 'agent', name: 'computer', status: 'end', summary: 'Opened the file manager.' });
    const starts = events.filter((e) => e.t === 'tool_start');
    expect(starts.map((e) => e.t === 'tool_start' && e.label)).toEqual(['Taking a screenshot', 'Click at (10, 20)']);
    expect(JSON.stringify(events)).not.toMatch(/data:image|iVBOR/);
  });

  it('honours AI_VISION_MODEL and an explicit model', async () => {
    process.env.AI_VISION_MODEL = 'claude-from-env';
    const { createToolset } = fakeToolset();
    const a = fakeClient([msg([{ type: 'text', text: 'ok' }])]);
    await createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, client: a.client, createToolset } as never).execute({ task: 'x' }, ctxWith().ctx);
    expect(a.create.mock.calls[0][0].model).toBe('claude-from-env');
    const b = fakeClient([msg([{ type: 'text', text: 'ok' }])]);
    await createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, model: 'claude-x', client: b.client, createToolset } as never).execute({ task: 'x' }, ctxWith().ctx);
    expect(b.create.mock.calls[0][0].model).toBe('claude-x');
  });

  it('stops at the step cap with a [step-limit] prefix', async () => {
    const { calls, createToolset } = fakeToolset();
    const { client, create } = fakeClient((n) => msg([{ type: 'text', text: `step ${n}` }, use(`c${n}`, 'left_click', { coordinate: [1, 1] })]));
    const { ctx, events } = ctxWith();
    const r = await createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, client, createToolset } as never).execute({ task: 'loop' }, ctx);
    expect(r.content.startsWith('[step-limit]')).toBe(true);
    expect(create).toHaveBeenCalledTimes(STEPS.computer);
    expect(calls).toHaveLength(STEPS.computer);
    expect(events.filter((e) => e.t === 'agent')).toHaveLength(2);
  });

  it('stops at the wall-clock cap with a [time-limit] prefix', async () => {
    const { createToolset } = fakeToolset();
    let t = 0;
    const { client, create } = fakeClient((n) => {
      t += 100_000;
      return msg([use(`c${n}`, 'wait', { duration: 1 })]);
    });
    const r = await createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, client, createToolset, now: () => t } as never).execute({ task: 'slow' }, ctxWith().ctx);
    expect(r.content.startsWith('[time-limit]')).toBe(true);
    expect(create.mock.calls.length).toBeLessThan(5);
  });

  it('pauses with a signed approval when the model wants to type', async () => {
    const { calls, createToolset } = fakeToolset();
    const { client, create } = fakeClient([
      msg([use('a', 'left_click', { coordinate: [5, 5] }), use('b', 'type', { text: 'hello\n' }), use('c', 'left_click', { coordinate: [9, 9] })]),
    ]);
    const { ctx, events, pause, sign } = ctxWith();
    const r = await createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, client, createToolset } as never).execute({ task: 'write hello' }, ctx);

    expect(r.content).toMatch(/^Paused: waiting for the user to approve/);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    // The click before ran; the typing and anything after it did not (only an approval screenshot was taken).
    expect(calls.map((c) => c.name)).toEqual(['left_click', 'screenshot']);
    expect(sign).toHaveBeenCalledTimes(1);
    const [tool, args, request] = sign.mock.calls[0] as unknown as [string, string, { risk: string; sandboxId?: string; screenshot?: string }];
    expect(tool).toBe('computer_action');
    expect(JSON.parse(args)).toEqual({ action: 'type', text: 'hello\n' });
    expect(request.risk).toBe('high');
    expect(request.sandboxId).toBe('sbx_1');
    const approval = events.find((e) => e.t === 'approval');
    expect(approval).toMatchObject({ t: 'approval', toolName: 'computer_action', approvalToken: `tok:computer_action:${args.length}` });
    expect(approval && approval.t === 'approval' && approval.screenshot).toMatch(/^data:image\/png;base64,/);
    expect(events[events.length - 1]).toMatchObject({ t: 'agent', status: 'end' });
  });

  it('omits an approval screenshot larger than 200 KB', async () => {
    const { createToolset } = fakeToolset({ screenshotData: 'A'.repeat(210_000) });
    const { client } = fakeClient([msg([use('k', 'key', { text: 'ctrl+l' })])]);
    const { ctx, events, sign } = ctxWith();
    await createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, client, createToolset } as never).execute({ task: 'x' }, ctx);
    const approval = events.find((e) => e.t === 'approval');
    expect(approval).toBeDefined();
    expect(approval && approval.t === 'approval' && approval.screenshot).toBeUndefined();
    expect(JSON.parse(sign.mock.calls[0][1])).toEqual({ action: 'key', text: 'ctrl+l' });
  });

  it('fails closed without approvals: typing is refused, never executed', async () => {
    const { calls, createToolset } = fakeToolset();
    const { client, create } = fakeClient([
      msg([use('h', 'hold_key', { text: 'shift', duration: 1 }), use('t', 'type', { text: 'secret' })]),
      msg([{ type: 'text', text: 'Could not type; please take over.' }]),
    ]);
    const { ctx, events, pause } = ctxWith({ approvals: false });
    const r = await createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, client, createToolset } as never).execute({ task: 'type' }, ctx);
    expect(calls).toEqual([]);
    expect(pause).not.toHaveBeenCalled();
    expect(events.some((e) => e.t === 'approval')).toBe(false);
    const results = (create.mock.calls[1][0].messages as { content: Block[] }[]).at(-1)!.content;
    expect(results.map((b) => [b.tool_use_id, b.is_error, b.toolset_name])).toEqual([
      ['h', true, 'computer'],
      ['t', true, 'computer'],
    ]);
    expect(r.content).toBe('Could not type; please take over.');
  });

  it('defense in depth: the toolset confirm hook refuses HITL members', async () => {
    const { createToolset } = fakeToolset();
    const { client } = fakeClient([msg([{ type: 'text', text: 'done' }])]);
    await createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, client, createToolset } as never).execute({ task: 'x' }, ctxWith().ctx);
    const confirm = createToolset.mock.calls[0][1].confirm!;
    expect(confirm({ member: 'type', input: {} })).toBe(false);
    expect(confirm({ member: 'key', input: {} })).toBe(false);
    expect(confirm({ member: 'hold_key', input: {} })).toBe(false);
    expect(confirm({ member: 'left_click', input: {} })).toBe(true);
  });

  it('reports a model refusal', async () => {
    const { createToolset } = fakeToolset();
    const { client } = fakeClient([msg([], 'refusal')]);
    const r = await createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, client, createToolset } as never).execute({ task: 'x' }, ctxWith().ctx);
    expect(r.content).toMatch(/declined/);
  });

  it('requires a task', async () => {
    const t = createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY });
    expect((await t.execute({ task: '  ' }, ctxWith().ctx)).content).toMatch(/task is required/);
  });
});

describe('error mapping', () => {
  const gen = (status: number, type: string) =>
    APIError.generate(status, { type: 'error', error: { type, message: `bad key ${KEY}` } }, undefined, new Headers());

  it('maps 401, 429 and overloaded without echoing the key', async () => {
    const cases: [Error, RegExp][] = [
      [gen(401, 'authentication_error'), /rejected \(401\)/],
      [gen(429, 'rate_limit_error'), /rate limit reached \(429\)/],
      [gen(529, 'overloaded_error'), /overloaded/],
      [gen(500, 'api_error'), /server error \(500\)/],
    ];
    for (const [err, re] of cases) {
      const { createToolset } = fakeToolset();
      const { client } = fakeClient([err]);
      const { ctx, events } = ctxWith();
      const r = await createComputerTool({ getDesktop: async () => desktop, anthropicKey: KEY, client, createToolset } as never).execute({ task: 'x' }, ctx);
      expect(r.content).toMatch(re);
      expect(r.content).toMatch(/^Error: /);
      expect(JSON.stringify(events) + r.content).not.toContain(KEY);
    }
  });

  it('redacts keys from unknown errors', () => {
    expect(mapAnthropicError(new Error(`boom ${KEY}`), KEY)).toBe('boom [redacted]');
    expect(mapAnthropicError(new Error('leak sk-ant-abcdefgh1234'))).toBe('leak [redacted]');
  });

  it('maps a desktop failure', async () => {
    const t = createComputerTool({
      getDesktop: async () => {
        throw new Error('Desktop is not running.');
      },
      anthropicKey: KEY,
    });
    const r = await t.execute({ task: 'x' }, ctxWith().ctx);
    expect(r.content).toBe('Error: Desktop is not running.');
  });
});

describe('computer_action tool', () => {
  it('executes exactly one approved action', async () => {
    const { calls, createToolset, toolset } = fakeToolset();
    const t = createComputerActionTool({ getDesktop: async () => desktop, createToolset } as never);
    expect(t.name).toBe('computer_action');
    const r = await t.execute({ action: 'type', text: 'hello' }, ctxWith().ctx);
    expect(calls).toEqual([{ name: 'type', input: { text: 'hello' } }]);
    expect(r.content).toMatch(/^Done: Type “hello”/);
    expect(toolset.close).toHaveBeenCalled();
    const confirm = createToolset.mock.calls[0][1].confirm!;
    expect(confirm({ member: 'type', input: {} })).toBe(true);
    expect(confirm({ member: 'key', input: {} })).toBe(false);
  });

  it('asks for approval for typing when called directly, not for clicks', async () => {
    const t = createComputerActionTool({ getDesktop: async () => desktop });
    expect(await t.approval!({ action: 'key', text: 'Return' })).toMatchObject({ kind: 'approve', request: { title: 'Press Return' } });
    expect(await t.approval!({ action: 'hold_key', text: 'shift', duration: 2 })).toMatchObject({ kind: 'approve' });
    expect(await t.approval!({ action: 'left_click', coordinate: [1, 2] })).toBeNull();
    expect(await t.approval!({ action: 'zoom' })).toMatchObject({ kind: 'block' });
  });

  it('throws on unknown actions and failed actions', async () => {
    const { createToolset, toolset } = fakeToolset();
    const t = createComputerActionTool({ getDesktop: async () => desktop, createToolset } as never);
    await expect(t.execute({ action: 'rm_rf' }, ctxWith().ctx)).rejects.toThrow(/Unknown computer action/);
    toolset.toolResult.mockResolvedValueOnce({ type: 'tool_result', tool_use_id: 'x', is_error: true, content: [{ type: 'text', text: 'Coordinate off screen' }] } as never);
    await expect(t.execute({ action: 'left_click', coordinate: [9999, 1] }, ctxWith().ctx)).rejects.toThrow(/off screen/);
  });
});
