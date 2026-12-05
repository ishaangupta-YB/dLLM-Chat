'use client';

// Browser-side KB turn: runs the KB agent (lib/kb/agent/run.ts) against the
// KB worker and the /api/kb/* gateway, folding its events into the assistant
// message (message.kb via applyKbEvent, message.content from text/frame
// events). Called by lib/chat/use-chat-controller.ts when the conversation is
// scoped to collections; approvals are resolved by the UI through
// respondKbApproval().
import { useSyncExternalStore } from 'react';
import { nanoid } from 'nanoid';
import { createFramePlayer } from '@/lib/chat/frame-player';
import { getModel } from '@/lib/models';
import { useChatStore } from '@/lib/store/chat-store';
import type { ChatMessage, ChatSettings, MessageUsage, ResponseMode } from '@/lib/types';
import type { ProviderId } from '@/lib/ai/types';
import { getKbClient } from '../client';
import type { KbAgentEvent, KbApprovalRequest, KbApprovalResponse, KbRunView } from '../contracts';
import { strictestEgress, collectionsByIds, useKbUiStore } from '../ui-store';
import { applyKbEvent, emptyRunView } from './apply-event';

/* ------------------------------------------------------------ approvals */

interface PendingEntry {
  request: KbApprovalRequest;
  messageId: string;
  resolve: (r: KbApprovalResponse) => void;
}

const pending = new Map<string, PendingEntry>();
const listeners = new Set<() => void>();
let pendingVersion = 0;
const notify = () => {
  pendingVersion++;
  for (const l of listeners) l();
};

/** Answer a KB approval request (clarify, deep scan, sensitive egress, over budget). Returns false when it is no longer pending. */
export function respondKbApproval(response: KbApprovalResponse): boolean {
  const entry = pending.get(response.id);
  if (!entry) return false;
  pending.delete(response.id);
  entry.resolve(response);
  notify();
  return true;
}

/** True while the approval with this id can still be answered (its run is alive). */
export function isKbApprovalLive(id: string): boolean {
  return pending.has(id);
}

function denyAll(messageId: string, reason: string) {
  for (const [id, e] of pending) {
    if (e.messageId !== messageId) continue;
    pending.delete(id);
    e.resolve({ id, type: 'denied', reason });
  }
  notify();
}

/** React binding: re-renders when the set of answerable approvals changes. */
export function useKbAgent() {
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => pendingVersion,
    () => 0,
  );
  return { respond: respondKbApproval, isLive: isKbApprovalLive };
}

/* --------------------------------------------------------------- the turn */

export interface KbTurnParams {
  conversationId: string;
  assistantId: string;
  settings: ChatSettings;
  mode: ResponseMode;
  signal: AbortSignal;
  onText?: (fullText: string) => void;
}

export interface KbTurnResult {
  content: string;
  error?: string;
  aborted?: boolean;
}

const HISTORY_MESSAGES = 8;
const HISTORY_CHARS = 4_000;

/** Prior turns (before the question), flattened and capped, for follow-ups. */
export function kbHistory(messages: ChatMessage[]): { role: 'user' | 'assistant'; content: string }[] {
  const usable = messages.filter((m) => !m.pending && !m.error && m.content.trim());
  return usable.slice(-HISTORY_MESSAGES).map((m) => ({
    role: m.role,
    content: m.content.length > HISTORY_CHARS ? m.content.slice(0, HISTORY_CHARS) + '…' : m.content,
  }));
}

/** The agent and its HTTP gateway, loaded on the first KB turn. Tests may inject `window.__kbTestAgent`. */
async function loadAgent(): Promise<{
  runKbAgent: (opts: import('../contracts').KbRunOptions) => Promise<KbRunView | undefined>;
  createHttpGateway: () => import('../contracts').ModelGateway;
}> {
  const hook = (globalThis as { __kbTestAgent?: Awaited<ReturnType<typeof loadAgent>> }).__kbTestAgent;
  if (hook) return hook;
  const [{ runKbAgent }, { createHttpGateway }] = await Promise.all([import('./run'), import('../rlm/gateway')]);
  return { runKbAgent, createHttpGateway: () => createHttpGateway() };
}

type ModelMeta = { provider?: ProviderId; supportsDiffusion?: boolean };

export async function runKbTurn(p: KbTurnParams): Promise<KbTurnResult> {
  const { conversationId, assistantId, settings, signal } = p;
  const store = useChatStore.getState();
  const conv = store.conversations[conversationId];
  const scope = conv?.kb;
  const kb = getKbClient();
  if (!conv || !scope?.collectionIds.length || !kb) return { content: '', error: 'This chat has no knowledge base.' };

  const idx = conv.messages.findIndex((m) => m.id === assistantId);
  const before = conv.messages.slice(0, idx < 0 ? conv.messages.length : idx);
  const lastUser = [...before].reverse().find((m) => m.role === 'user');
  const question = lastUser?.content.trim() ?? '';
  if (!question) return { content: '', error: 'Nothing to ask.' };
  const history = kbHistory(before.slice(0, before.lastIndexOf(lastUser!)));

  const ui = useKbUiStore.getState();
  if (!ui.loaded) await ui.refresh();
  const scoped = collectionsByIds(useKbUiStore.getState().collections, scope.collectionIds);
  if (!scoped.length) return { content: '', error: 'The collections of this chat were deleted. Pick a collection from the + menu.' };
  const egressMode = strictestEgress(scoped);

  const meta = (getModel(settings.model) ?? {}) as ModelMeta;
  const diffusing = p.mode === 'diffusing' && meta.supportsDiffusion !== false;

  const runId = `kbr_${nanoid(10)}`;
  let view: KbRunView = emptyRunView(runId, question);
  let content = '';
  let finalAnswer: string | null = null;

  // Batch store writes to one per animation frame.
  let raf: number | null = null;
  let dirtyKb = false;
  let dirtyText = false;
  const flush = () => {
    raf = null;
    const patch: Partial<ChatMessage> = {};
    if (dirtyKb) patch.kb = view;
    if (dirtyText) patch.content = content;
    dirtyKb = dirtyText = false;
    useChatStore.getState().patchMessage(conversationId, assistantId, patch);
  };
  const schedule = () => {
    if (raf === null) raf = requestAnimationFrame(flush);
  };
  const setView = (next: KbRunView) => {
    view = next;
    dirtyKb = true;
    schedule();
  };
  const setText = (t: string) => {
    content = t;
    dirtyText = true;
    schedule();
    p.onText?.(content);
  };

  const player = diffusing ? createFramePlayer({ onFrame: (t) => setText(t) }) : null;
  let lastFrame = '';

  const emit = (e: KbAgentEvent) => {
    switch (e.t) {
      case 'text':
        setText(content + e.v);
        return;
      case 'frame':
        lastFrame = e.v;
        // The canvas resolves on finish (player.end below), not when a p=1 frame arrives.
        player?.push(e.v, e.p);
        if (!player) setText(e.v);
        return;
      case 'answer':
        finalAnswer = e.text;
        setView(applyKbEvent(view, e));
        return;
      default:
        setView(applyKbEvent(view, e));
    }
  };

  const approve = (request: KbApprovalRequest) =>
    new Promise<KbApprovalResponse>((resolve) => {
      if (signal.aborted) return resolve({ id: request.id, type: 'denied', reason: 'Stopped' });
      if (view.pendingApproval?.id !== request.id) setView(applyKbEvent(view, { t: 'approval', request }));
      pending.set(request.id, {
        request,
        messageId: assistantId,
        resolve: (r) => {
          setView(applyKbEvent(view, { t: 'approval_resolved', response: r }));
          resolve(r);
        },
      });
      notify();
    });
  const onAbort = () => denyAll(assistantId, 'Stopped');
  signal.addEventListener('abort', onAbort, { once: true });

  useChatStore.getState().patchMessage(conversationId, assistantId, { kb: view });

  let error: string | undefined;
  let aborted = false;
  try {
    const { runKbAgent, createHttpGateway } = await loadAgent();
    const result = await runKbAgent({
      runId,
      chatId: conversationId,
      question,
      history,
      collectionIds: scoped.map((c) => c.id),
      provider: meta.provider,
      model: settings.model,
      effort: settings.reasoningEffort,
      diffusing,
      profile: scope.profile ?? 'lookup',
      egressMode,
      service: kb.service,
      gateway: createHttpGateway(),
      emit,
      approve,
      signal,
    });
    if (result?.runId === runId) view = { ...view, ...result };
    aborted = signal.aborted || view.stoppedBy === 'user-abort';
    if (view.status === 'failed') error = view.error || 'The knowledge base agent failed.';
  } catch (err) {
    aborted = signal.aborted || (err as Error)?.name === 'AbortError';
    if (!aborted) error = (err as Error)?.message || 'The knowledge base agent failed.';
    if (!view.finishedAt) {
      view = applyKbEvent(view, aborted ? { t: 'finish', status: 'partial', stoppedBy: 'user-abort' } : { t: 'finish', status: 'failed', stoppedBy: 'error' });
      if (error) view = { ...view, error };
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    denyAll(assistantId, aborted ? 'Stopped' : 'Run ended');
  }

  const answerText = finalAnswer as string | null;
  if (player) {
    if (aborted) player.flush();
    else {
      player.end(answerText ?? (lastFrame || undefined));
      await player.done;
    }
  }
  if (raf !== null) cancelAnimationFrame(raf);
  if (answerText?.trim()) content = answerText;
  if (!error && !aborted && !content.trim()) error = view.error || 'The agent returned no answer.';
  if (aborted && !content.trim() && !view.citations.length) error = 'Stopped before any answer.';

  const usage: MessageUsage | undefined = view.usage
    ? { promptTokens: view.usage.tokensIn, completionTokens: view.usage.tokensOut }
    : undefined;
  useChatStore.getState().patchMessage(conversationId, assistantId, {
    content,
    kb: view,
    pending: false,
    finishReason: aborted ? 'stopped' : view.status === 'partial' ? 'partial' : 'stop',
    ...(usage ? { usage } : {}),
    error,
  });
  return { content, error, aborted };
}
