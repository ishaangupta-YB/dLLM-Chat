'use client';
// Shared logic for the live card, side panel and header badge: what the agent
// is doing right now (from tool events), and the session actions (stop, take
// over, hand back). Components pass in the chat controller's stop/send.
import { toast } from 'sonner';
import { sandboxFetch, SandboxApiError } from '@/lib/sandbox/client-api';
import type { SandboxInfoResponse, SandboxRef } from '@/lib/sandbox/types';
import { isRunning, useSandboxStore } from '@/lib/store/sandbox-store';
import { useChatStore } from '@/lib/store/chat-store';
import type { AgentRunRecord, ToolCallRecord } from '@/lib/types';

/** Browser / desktop subagent tools (browser_goto, browser_click, computer_*...). */
const COMPUTER_TOOL_RE = /^(browser|computer|desktop)[_-]/;

export function isComputerTool(name: string): boolean {
  return COMPUTER_TOOL_RE.test(name);
}

function hostOf(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

/** Domain a computer tool call touched: its url argument, else a url in its result. */
export function domainOfCall(call: Pick<ToolCallRecord, 'args' | 'result'>): string | null {
  try {
    const args = JSON.parse(call.args || '{}') as Record<string, unknown>;
    for (const k of ['url', 'start_url', 'href']) {
      const v = args[k];
      if (typeof v === 'string') {
        const h = hostOf(v);
        if (h) return h;
      }
    }
  } catch {
    /* not JSON */
  }
  if (call.result) {
    try {
      const r = JSON.parse(call.result) as Record<string, unknown>;
      if (typeof r.url === 'string') {
        const h = hostOf(r.url);
        if (h) return h;
      }
    } catch {
      /* preview text */
    }
    const m = /https?:\/\/[^\s"'<>)]+/.exec(call.result);
    if (m) return hostOf(m[0]);
  }
  return null;
}

export interface ActivitySummary {
  /** Number of computer tool steps so far. */
  steps: number;
  /** Most recent domain seen, if any. */
  domain: string | null;
  /** A computer step is running right now. */
  active: boolean;
  /** Which kind of agent is driving ('computer' uses the desktop with vision). */
  driver: 'browser' | 'computer';
}

export function summarizeActivity(toolCalls: ToolCallRecord[] = [], runs: AgentRunRecord[] = []): ActivitySummary {
  let steps = 0;
  let domain: string | null = null;
  let active = false;
  let driver: 'browser' | 'computer' = 'browser';
  for (const c of toolCalls) {
    if (!isComputerTool(c.name)) {
      // The orchestrator's browse(task, start_url) call names the first site.
      if (c.name === 'browse') domain = domainOfCall(c) ?? domain;
      continue;
    }
    steps++;
    if (c.status === 'running') active = true;
    if (!c.name.startsWith('browser')) driver = 'computer';
    domain = domainOfCall(c) ?? domain;
  }
  const lastRun = runs.at(-1);
  if (lastRun?.name === 'computer') driver = 'computer';
  return { steps, domain, active, driver };
}

/** "Browsing booking.com · step 4", "Using the desktop · step 2", "Starting the browser…". */
export function statusLine(a: ActivitySummary, ref: SandboxRef | undefined, running: boolean): string {
  if (!running) return a.steps ? `Session ended after ${a.steps} step${a.steps === 1 ? '' : 's'}` : 'Session ended';
  if (ref?.status === 'starting' && !a.steps) return a.driver === 'computer' ? 'Starting the desktop…' : 'Starting the browser…';
  const what = a.driver === 'computer' ? 'Using the desktop' : a.domain ? `Browsing ${a.domain}` : 'Browsing';
  return a.steps ? `${what} · step ${a.steps}` : what;
}

/** Only https URLs or this origin (the e2e mock) may be framed. */
export function safeStreamUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url, window.location.href);
    if (u.protocol === 'https:' || u.origin === window.location.origin) return u.href;
  } catch {
    /* ignore */
  }
  return undefined;
}

export function desktopRef(conversationId: string): SandboxRef | undefined {
  return useSandboxStore.getState().byConversation[conversationId]?.desktop;
}

/** Stop the agent and kill the desktop. */
export async function stopSession(conversationId: string, stop: () => void): Promise<void> {
  stop();
  const ref = desktopRef(conversationId);
  if (!ref) return;
  const sb = useSandboxStore.getState();
  sb.markEnded(ref.id, 'killed');
  try {
    await sandboxFetch('kill', { sandboxId: ref.id, token: ref.token });
  } catch (err) {
    if (!(err instanceof SandboxApiError && err.status === 404)) {
      toast.error((err as Error)?.message || 'Could not stop the sandbox. It stops by itself when idle.');
    }
  }
}

/** Pause the agent and switch the stream to an interactive one. */
export async function takeOver(conversationId: string, stop: () => void): Promise<void> {
  const ref = desktopRef(conversationId);
  const sb = useSandboxStore.getState();
  if (!isRunning(ref)) return;
  sb.openPanel(conversationId);
  if (sb.takeover?.sandboxId === ref.id && sb.takeover.phase !== 'error') return;
  sb.setTakeover({ conversationId, sandboxId: ref.id, phase: 'connecting' });
  // The agent must not act while the user drives.
  if (useChatStore.getState().streaming?.conversationId === conversationId) stop();
  try {
    const r = await sandboxFetch<SandboxInfoResponse>('connect', { sandboxId: ref.id, token: ref.token, interactive: true });
    const url = safeStreamUrl(r.sandbox.streamUrl);
    if (!url) throw new Error('The sandbox did not return a stream.');
    if (useSandboxStore.getState().takeover?.sandboxId !== ref.id) return; // handed back meanwhile
    sb.setTakeover({ conversationId, sandboxId: ref.id, phase: 'active', url });
    if (r.sandbox.expiresAt) sb.updateById(ref.id, { expiresAt: r.sandbox.expiresAt });
  } catch (err) {
    if (err instanceof SandboxApiError && err.status === 404) {
      sb.markEnded(ref.id, 'killed');
      toast.error('The sandbox is gone.');
      return;
    }
    sb.setTakeover({
      conversationId,
      sandboxId: ref.id,
      phase: 'error',
      error: (err as Error)?.message || 'Could not take over.',
    });
  }
}

/** Give control back to the agent: drop the interactive stream and continue. */
export function handBack(send: (text: string) => unknown): void {
  const sb = useSandboxStore.getState();
  if (!sb.takeover) return;
  sb.setTakeover(null);
  void send('Continue');
}
