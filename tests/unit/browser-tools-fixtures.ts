// Shared fakes for the browser unit tests (not a test file itself).
import { vi } from 'vitest';
import type { ChatStreamEvent } from '@/lib/chat/protocol';

export type Cmd = { cmd: string; [k: string]: unknown };

/** A fake desktop whose `bdrv` answers via handler(cmd). Records every decoded command. */
export function fakeDesktop(handler: (cmd: Cmd) => unknown, opts: { files?: Record<string, string> } = {}) {
  const calls: Cmd[] = [];
  const lines: string[] = [];
  const files = new Map<string, string>(Object.entries(opts.files ?? {}));
  const desktop = {
    sandboxId: 'sbxtest0001',
    commands: {
      run: vi.fn(async (line: string, ...rest: [{ timeoutMs?: number }?]) => {
        void rest;
        lines.push(line);
        if (!/^bdrv [A-Za-z0-9_-]+$/.test(line)) throw new Error(`unsafe command line: ${line}`);
        const cmd = JSON.parse(Buffer.from(line.slice(5), 'base64url').toString('utf8')) as Cmd;
        calls.push(cmd);
        const r = await handler(cmd);
        return { stdout: typeof r === 'string' ? r : JSON.stringify(r) + '\n', stderr: '', exitCode: 0 };
      }),
    },
    files: {
      read: vi.fn(async (p: string) => {
        if (!files.has(p)) throw new Error('not found');
        return files.get(p)!;
      }),
      write: vi.fn(async (p: string, d: string) => {
        files.set(p, d);
        return { path: p };
      }),
    },
  };
  return { desktop, calls, lines, files };
}

export const page = (url = 'https://shop.example.com/', title = 'Shop') => ({
  ok: true,
  url,
  title,
  snapshot: `- heading "${title}"\n- textbox "Search" [ref=e1]\n- button "Confirm order" [ref=e2]\n- link "Docs" [ref=e3]`,
  refs: 3,
  truncated: false,
});

export const inspectOf = (over: Record<string, unknown> = {}) => ({
  ok: true,
  url: 'https://shop.example.com/',
  title: 'Shop',
  role: 'button',
  name: 'Next',
  tag: 'button',
  sensitive: false,
  isSubmit: false,
  formHasPassword: false,
  formHasPayment: false,
  text: 'Next',
  domain: 'shop.example.com',
  ...over,
});

/** A simple default driver: every action ok, snapshot = page(). */
export function defaultDriver(over: Partial<Record<string, (c: Cmd) => unknown>> = {}) {
  return (c: Cmd) => {
    const f = over[c.cmd];
    if (f) return f(c);
    switch (c.cmd) {
      case 'snapshot':
        return page();
      case 'inspect':
        return inspectOf();
      case 'screenshot':
        return { ok: true, data: Buffer.from('jpeg').toString('base64') };
      case 'text':
        return { ok: true, url: 'https://shop.example.com/', title: 'Shop', text: 'Row 1\nRow 2' };
      case 'tabs':
        return { ok: true, tabs: [{ index: 0, title: 'Shop', url: 'https://shop.example.com/', active: true }] };
      case 'goto':
        return { ok: true, url: c.url, title: 'Page' };
      default:
        return { ok: true, url: 'https://shop.example.com/', title: 'Shop' };
    }
  };
}

export function ctxFor(events: ChatStreamEvent[] = []) {
  const pause = vi.fn();
  return { events, pause, ctx: { signal: new AbortController().signal, emit: (e: ChatStreamEvent) => events.push(e), pause } };
}

// ---- fake Mercury streams (OpenAI-compatible SSE) -------------------------

export type Step = { text?: string; calls?: { name: string; args: Record<string, unknown> }[] };

export function sseResponse(step: Step): Response {
  const chunks: string[] = [];
  if (step.text) chunks.push(JSON.stringify({ choices: [{ delta: { content: step.text } }] }));
  (step.calls ?? []).forEach((c, i) => {
    chunks.push(
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: i, id: `call_${Math.random().toString(36).slice(2)}`, function: { name: c.name, arguments: JSON.stringify(c.args) } }] } }],
      }),
    );
  });
  chunks.push(JSON.stringify({ choices: [{ delta: {}, finish_reason: step.calls?.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  const body = chunks.map((c) => `data: ${c}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

/** inceptionFetch mock implementation that plays a script of steps (repeats the last). */
export function scriptedModel(steps: Step[] | ((body: { messages: unknown[]; tools?: unknown[] }, n: number) => Step)) {
  const bodies: { messages: { role: string; content: string | null }[]; tools?: { function: { name: string } }[]; tool_choice?: string }[] = [];
  const impl = async (_path: string, body: unknown) => {
    bodies.push(JSON.parse(JSON.stringify(body)));
    const n = bodies.length - 1;
    const step = typeof steps === 'function' ? steps(body as never, n) : steps[Math.min(n, steps.length - 1)];
    return sseResponse(step);
  };
  return { impl, bodies };
}
