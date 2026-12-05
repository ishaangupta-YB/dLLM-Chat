'use client';

// Orchestrates a chat turn: writes the user message, calls /api/chat, renders
// streamed text (rAF-throttled) or paced diffusion frames into the assistant
// message, and persists the final result. UI components only call these
// functions; they never talk to the network directly.
import { useActivityStore } from '@/lib/code-agent/activity';
import { useCallback } from 'react';
import { toast } from 'sonner';
import { createNdjsonDecoder, type ChatStreamEvent } from './protocol';
import { createFramePlayer } from './frame-player';
import { useChatStore } from '@/lib/store/chat-store';
import { useKeysStore } from '@/lib/store/keys-store';
import { sandboxHeaders } from '@/lib/sandbox/client-api';
import { desktopForRequest, isApprovalExpired, noteApprovalSeen, useSandboxStore } from '@/lib/store/sandbox-store';
import { flushPersist } from '@/lib/store/persist-storage';
import { formatWithAttachments } from '@/lib/attachments/format';
import { maybeGenerateTitle } from './title';
import { runKbTurn } from '@/lib/kb/agent/use-kb-agent';
import type {
  AgentRunRecord,
  ApiErrorBody,
  Attachment,
  ChatMessage,
  ChatRequestBody,
  MessageUsage,
  PendingApproval,
  ResumeRequest,
  SourceRef,
  ToolCallRecord,
  ToolRequestConfig,
  ToolSettings,
} from '@/lib/types';

const MAX_CONTEXT_CHARS = 400_000;

export interface SendOptions {
  /** Voice turn: spoken-style answer, low latency, no diffusion. */
  voice?: boolean;
  /** Called with the full text so far whenever it changes. */
  onText?: (fullText: string) => void;
  /** Files attached to the user message (text already extracted). */
  attachments?: Attachment[];
  /** Turn the browser tool on for this request only (browser example chips). */
  browser?: boolean;
  /** Resume a run that stopped at an approval card. */
  resume?: ResumeRequest;
}

/**
 * Tools config for a request from the user's settings (+ BYOK keys). The
 * Computer tools (browser, desktop) have their own composer pill, so they
 * apply even when the Tools master switch is off.
 */
export function buildToolConfig(
  tools: ToolSettings,
  preset = 'general',
  sessionId?: string,
  override: { browser?: boolean } = {},
): ToolRequestConfig | undefined {
  const base = buildBaseToolConfig(tools, preset, sessionId);
  const browser = !!(tools.browser || override.browser);
  const desktop = !!tools.desktop;
  if (!browser && !desktop) return base;
  const anthropic = desktop ? useKeysStore.getState().keys.anthropic : undefined;
  const keys = anthropic ? { ...base?.keys, anthropic } : base?.keys;
  return {
    ...base,
    ...(browser ? { browser: true } : {}),
    ...(desktop ? { desktop: true } : {}),
    ...(keys ? { keys } : {}),
  };
}

function buildBaseToolConfig(tools: ToolSettings, preset: string, sessionId?: string): ToolRequestConfig | undefined {
  const keys = useKeysStore.getState().keys;
  const byok = keys.tavily ? { tavily: keys.tavily } : undefined;
  // Non-general presets (research, clinic, sql) always run with their tools.
  if (!tools.enabled && preset === 'general') return { preset, sessionId };
  if (!tools.enabled) return { preset, sessionId, webSearch: preset === 'research', keys: byok };
  const mcp = Object.entries(tools.mcp)
    .filter(([, on]) => on)
    .map(([id]) => id);
  const customMcp = tools.customMcp
    .filter((s) => s.enabled)
    .map(({ id, name, url, authHeader }) => ({ id, name, url, authHeader }));
  return {
    preset,
    sessionId,
    webSearch: tools.webSearch,
    utilities: tools.utilities,
    mcp,
    customMcp,
    keys: byok,
  };
}

export interface TurnResult {
  content: string;
  error?: string;
  aborted?: boolean;
}

function buildContext(messages: ChatMessage[]): ChatRequestBody['messages'] {
  const usable = messages.filter(
    (m) => !m.pending && !m.error && (m.content.trim() !== '' || (m.attachments?.length ?? 0) > 0),
  );
  const out: ChatRequestBody['messages'] = [];
  let total = 0;
  for (let i = usable.length - 1; i >= 0; i--) {
    const m = usable[i];
    const content = m.role === 'user' ? formatWithAttachments(m.content, m.attachments) : m.content;
    total += content.length;
    if (total > MAX_CONTEXT_CHARS && out.length > 0) break;
    out.unshift({ role: m.role, content });
  }
  // The API expects the history to start with a user turn.
  while (out.length && out[0].role !== 'user') out.shift();
  return out.slice(-200);
}

async function readError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as Partial<ApiErrorBody>;
    if (body?.error?.message) return body.error.message;
  } catch {
    /* fall through */
  }
  if (res.status === 429) return 'Rate limit reached. Please wait a moment and try again.';
  return `Request failed (${res.status}).`;
}

/** Clears the streaming marker for this message and flushes persistence. */
function finalize(conversationId: string, messageId: string) {
  const a = useActivityStore.getState();
  if (a.byConversation[conversationId]?.messageId === messageId) a.end(conversationId);
  const s = useChatStore.getState();
  if (s.streaming?.conversationId === conversationId && s.streaming.messageId === messageId) {
    s.setStreaming(null);
  }
  flushPersist();
}

const SANDBOX_ID_RE = /^[a-z0-9]{8,40}$/;

/** Store the sandbox ref from a `sandbox` event and link it to the reply. */
function handleSandboxEvent(
  conversationId: string,
  messageId: string,
  e: Extract<ChatStreamEvent, { t: 'sandbox' }>,
) {
  if (!SANDBOX_ID_RE.test(e.id)) return;
  // Chat holds only browser/computer desktops (and code refs); Android kinds belong to Code mode.
  if (e.kind !== 'code' && e.kind !== 'desktop') return;
  const sb = useSandboxStore.getState();
  const prev = sb.byConversation[conversationId]?.[e.kind];
  const running = e.status === 'starting' || e.status === 'ready';
  if (e.status === 'killed' || e.status === 'error') {
    sb.markEnded(e.id, e.status);
  } else if (prev?.id === e.id) {
    const wasRunning = prev.status === 'starting' || prev.status === 'ready';
    sb.updateById(e.id, {
      status: e.status,
      ...(e.token ? { token: e.token } : {}),
      ...(e.previewUrl ? { previewUrl: e.previewUrl } : {}),
      ...(e.streamUrl ? { streamUrl: e.streamUrl } : {}),
      ...(e.expiresAt ? { expiresAt: e.expiresAt } : {}),
      ...(running && !wasRunning ? { startedAt: Date.now() } : {}),
    });
  } else if (e.token) {
    sb.setRef(conversationId, {
      id: e.id,
      kind: e.kind,
      token: e.token,
      status: e.status,
      previewUrl: e.previewUrl,
      streamUrl: e.streamUrl,
      expiresAt: e.expiresAt,
      startedAt: Date.now(),
    });
  }
  const msg = useChatStore.getState().conversations[conversationId]?.messages.find((m) => m.id === messageId);
  if (msg && msg.sandboxId !== e.id) useChatStore.getState().patchMessage(conversationId, messageId, { sandboxId: e.id });
}

// Module-level so every component using the hook (chat input, voice overlay)
// controls the same in-flight request.
const abortRef: { current: AbortController | null } = { current: null };

export function useChatController() {

  /** Stream an assistant reply into a fresh message after the current history. */
  const runTurn = useCallback(async (conversationId: string, opts: SendOptions = {}): Promise<TurnResult> => {
    const store = useChatStore.getState();
    const conv = store.conversations[conversationId];
    if (!conv) return { content: '', error: 'Conversation not found.' };
    const { settings } = store;
    const mode = opts.voice ? 'streaming' : settings.mode;

    const context = buildContext(conv.messages);
    if (!context.length) return { content: '', error: 'Nothing to send.' };

    const assistantId = store.appendMessage(conversationId, {
      role: 'assistant',
      content: '',
      pending: true,
      model: settings.model,
      mode,
      voice: opts.voice || undefined,
    });
    store.setStreaming({ conversationId, messageId: assistantId });
    useActivityStore.getState().start(conversationId, assistantId);

    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;

    // Chats scoped to a knowledge base run the KB agent in the browser
    // (documents stay local; only metered snippets go to /api/kb/*).
    if (conv.kb?.collectionIds.length && !opts.voice) {
      const kbStarted = performance.now();
      let result: TurnResult;
      try {
        result = await runKbTurn({ conversationId, assistantId, settings, mode, signal: controller.signal, onText: opts.onText });
      } catch (err) {
        const message = (err as Error)?.message || 'Something went wrong.';
        useChatStore.getState().patchMessage(conversationId, assistantId, { pending: false, error: message });
        result = { content: '', error: message };
      }
      useChatStore.getState().patchMessage(conversationId, assistantId, {
        durationMs: Math.round(performance.now() - kbStarted),
      });
      if (abortRef.current === controller) abortRef.current = null;
      finalize(conversationId, assistantId);
      if (result.error && !result.aborted) toast.error(result.error);
      if (!result.error) void maybeGenerateTitle(conversationId);
      return result;
    }

    const started = performance.now();
    let content = '';
    let usage: MessageUsage | undefined;
    let finishReason: string | null = null;
    let streamError: string | undefined;

    // rAF-throttled writes for append streaming.
    let rafId: number | null = null;
    const scheduleWrite = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        useChatStore.getState().patchMessage(conversationId, assistantId, { content });
      });
    };

    // Agent state: tool calls and sources shown above the answer.
    let toolCalls: ToolCallRecord[] = [];
    let sources: SourceRef[] = [];
    let approvals: PendingApproval[] = [];
    let agentRuns: AgentRunRecord[] = [];
    const writeAgent = () =>
      useChatStore.getState().patchMessage(conversationId, assistantId, {
        toolCalls: toolCalls.length ? toolCalls : undefined,
        sources: sources.length ? sources : undefined,
        approvals: approvals.length ? approvals : undefined,
        agentRuns: agentRuns.length ? agentRuns : undefined,
      });

    // Diffusing frames replace only the current step's text. `prefix` holds
    // text committed by earlier agent steps.
    let prefix = '';
    const makePlayer = () =>
      createFramePlayer({
        onFrame: (text) => {
          content = prefix + text;
          useChatStore.getState().patchMessage(conversationId, assistantId, { content });
          opts.onText?.(content);
        },
      });
    let player = mode === 'diffusing' ? makePlayer() : null;
    let lastFrame = '';
    let needsSeparator = false;

    const desktop = desktopForRequest(conversationId);
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sandboxHeaders() },
        body: JSON.stringify({
          messages: context,
          model: settings.model,
          mode,
          reasoningEffort: settings.reasoningEffort,
          voice: opts.voice || undefined,
          tools: buildToolConfig(settings.tools, settings.agentPreset, conversationId, { browser: opts.browser }),
          conversationId,
          resume: opts.resume?.approvals.length ? opts.resume : undefined,
          sandboxes: desktop ? { desktop } : undefined,
        } satisfies ChatRequestBody),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) throw new Error(await readError(res));

      const decoder = createNdjsonDecoder((e) => {
        useActivityStore.getState().event(conversationId, e);
        switch (e.t) {
          case 'text':
            if (needsSeparator && content.trim()) content += '\n\n';
            needsSeparator = false;
            content += e.v;
            scheduleWrite();
            opts.onText?.(content);
            break;
          case 'frame':
            lastFrame = e.v;
            // A p=1 frame is the clean candidate (late noise never overwrites it); the
            // canvas itself only resolves on finish (player.end), so a run that ends
            // on a p<1 frame shows its last frame.
            player?.push(e.v, e.p);
            break;
          case 'step':
            if (e.step > 1) {
              if (player) {
                player.flush();
                prefix = content.trim() ? content + '\n\n' : '';
                lastFrame = '';
                player = makePlayer();
              } else {
                needsSeparator = true;
              }
            }
            break;
          case 'tool_start':
            toolCalls = [
              ...toolCalls,
              {
                id: e.id,
                name: e.name,
                label: e.label,
                source: e.source,
                args: e.args,
                status: 'running',
                startedAt: Date.now(),
              },
            ];
            writeAgent();
            break;
          case 'tool_end':
            toolCalls = toolCalls.map((tc) =>
              tc.id === e.id
                ? { ...tc, status: e.ok ? 'done' : 'error', result: e.result, error: e.error, endedAt: Date.now() }
                : tc,
            );
            writeAgent();
            break;
          case 'sources': {
            const seen = new Set(sources.map((s) => s.url));
            sources = [...sources, ...e.sources.filter((s) => !seen.has(s.url))];
            writeAgent();
            break;
          }
          case 'file':
            // Coding agent only (handled by lib/code-agent).
            break;
          case 'sandbox':
            handleSandboxEvent(conversationId, assistantId, e);
            break;
          case 'approval': {
            if (approvals.some((a) => a.id === e.id)) break;
            noteApprovalSeen(e.approvalToken);
            if (e.screenshot) useSandboxStore.getState().setScreenshot(e.id, e.screenshot);
            approvals = [
              ...approvals,
              {
                id: e.id,
                toolName: e.toolName,
                title: e.title,
                detail: e.detail,
                risk: e.risk,
                approvalToken: e.approvalToken,
                status: 'pending',
              },
            ];
            writeAgent();
            break;
          }
          case 'agent':
            if (e.status === 'start') {
              agentRuns = [
                ...agentRuns.filter((r) => r.id !== e.id),
                { id: e.id, name: e.name, task: e.task, status: 'running', startedAt: Date.now() },
              ];
            } else {
              const known = agentRuns.some((r) => r.id === e.id);
              agentRuns = known
                ? agentRuns.map((r) =>
                    r.id === e.id ? { ...r, status: 'done', summary: e.summary, endedAt: Date.now() } : r,
                  )
                : [
                    ...agentRuns,
                    { id: e.id, name: e.name, task: e.task, status: 'done', summary: e.summary, startedAt: Date.now(), endedAt: Date.now() },
                  ];
            }
            writeAgent();
            break;
          case 'log':
            // Code mode output; not shown in chat.
            break;
          case 'finish':
            finishReason = e.reason;
            break;
          case 'usage':
            usage = e.usage;
            break;
          case 'error':
            streamError = e.message;
            break;
          case 'warning':
            break;
        }
      });

      const reader = res.body.getReader();
      const td = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        decoder.push(td.decode(value, { stream: true }));
      }
      decoder.push(td.decode());
      decoder.end();

      if (player) {
        player.end(lastFrame || undefined);
        await player.done;
      }
    } catch (err) {
      const aborted = (err as Error)?.name === 'AbortError';
      if (player) player.flush();
      if (rafId !== null) cancelAnimationFrame(rafId);
      // Tools still marked running were cut off.
      if (toolCalls.some((t) => t.status === 'running') || agentRuns.some((r) => r.status === 'running')) {
        toolCalls = toolCalls.map((t) =>
          t.status === 'running' ? { ...t, status: 'error', error: aborted ? 'Stopped' : 'Interrupted', endedAt: Date.now() } : t,
        );
        agentRuns = agentRuns.map((r) =>
          r.status === 'running' ? { ...r, status: 'done', summary: r.summary ?? (aborted ? 'Stopped.' : 'Interrupted.'), endedAt: Date.now() } : r,
        );
        writeAgent();
      }
      if (aborted) {
        useChatStore.getState().patchMessage(conversationId, assistantId, {
          content,
          pending: false,
          finishReason: 'stopped',
          durationMs: Math.round(performance.now() - started),
          ...(content || agentRuns.length || approvals.length ? {} : { error: 'Stopped before any output.' }),
        });
        finalize(conversationId, assistantId);
        return { content, aborted: true };
      }
      streamError = (err as Error)?.message || 'Something went wrong.';
    }

    if (rafId !== null) cancelAnimationFrame(rafId);

    // A run that stopped at an approval card (or only ran a subagent) has no text of its own.
    const hasAgentOutput = finishReason === 'approval' || approvals.length > 0 || agentRuns.length > 0;
    if (!streamError && !content.trim() && !hasAgentOutput) {
      streamError =
        finishReason === 'length'
          ? 'The model used its whole token budget on reasoning. Try a lower reasoning effort.'
          : 'The model returned an empty response.';
    }

    useChatStore.getState().patchMessage(conversationId, assistantId, {
      content,
      pending: false,
      finishReason,
      usage,
      durationMs: Math.round(performance.now() - started),
      error: streamError,
    });
    finalize(conversationId, assistantId);
    // Voice mode shows its own error state; text turns also get a toast so a
    // failure is noticed even when the thread is scrolled away.
    if (streamError && !opts.voice) toast.error(streamError);
    if (!streamError) void maybeGenerateTitle(conversationId);
    return { content, error: streamError };
  }, []);



  /** Send a user message in the active conversation (creating one if needed). */
  const send = useCallback(
    async (text: string, opts: SendOptions = {}): Promise<TurnResult> => {
      const trimmed = text.trim();
      if (!trimmed && !opts.attachments?.length) return { content: '', error: 'Empty message.' };
      const store = useChatStore.getState();
      if (store.streaming) return { content: '', error: 'A response is already in progress.' };
      const conversationId =
        store.activeId && store.conversations[store.activeId] ? store.activeId : store.createConversation();
      store.appendMessage(conversationId, {
        role: 'user',
        content: trimmed,
        voice: opts.voice || undefined,
        attachments: opts.attachments?.length ? opts.attachments : undefined,
      });
      flushPersist();
      return runTurn(conversationId, opts);
    },
    [runTurn],
  );

  /** Re-run the assistant reply for the given assistant message. */
  const regenerate = useCallback(
    async (messageId: string) => {
      const store = useChatStore.getState();
      const conversationId = store.activeId;
      if (!conversationId || store.streaming) return;
      store.truncateFrom(conversationId, messageId);
      return runTurn(conversationId);
    },
    [runTurn],
  );

  /** Replace a user message's text and re-run from there. */
  const editAndResend = useCallback(
    async (messageId: string, text: string) => {
      const store = useChatStore.getState();
      const conversationId = store.activeId;
      const trimmed = text.trim();
      if (!conversationId || store.streaming || !trimmed) return;
      // Keep the files that were attached to the edited message.
      const original = store.conversations[conversationId]?.messages.find((m) => m.id === messageId);
      store.truncateFrom(conversationId, messageId);
      store.appendMessage(conversationId, {
        role: 'user',
        content: trimmed,
        attachments: original?.attachments,
      });
      return runTurn(conversationId);
    },
    [runTurn],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  /**
   * Answer an approval card: mark it, then send the decision as a normal user
   * message that carries the signed token so the server can resume the run.
   * Expired tokens (10 min, or emptied by a reload) cannot resume.
   */
  const decideApproval = useCallback(
    async (messageId: string, approvalId: string, approved: boolean): Promise<TurnResult | undefined> => {
      const store = useChatStore.getState();
      const conversationId = Object.values(store.conversations).find((c) => c.messages.some((m) => m.id === messageId))?.id;
      if (!conversationId) return;
      const approval = store.conversations[conversationId].messages
        .find((m) => m.id === messageId)
        ?.approvals?.find((a) => a.id === approvalId);
      if (!approval || approval.status !== 'pending') return;
      if (isApprovalExpired(approval.approvalToken)) {
        store.updateApproval(conversationId, messageId, approvalId, { status: 'expired', approvalToken: '' });
        toast.message('This approval expired. Ask again to retry the step.');
        return;
      }
      if (store.streaming) {
        toast.message('Wait for the current reply to finish, or stop it first.');
        return;
      }
      // The token is single use: drop it from the stored card once sent.
      const token = approval.approvalToken;
      store.updateApproval(conversationId, messageId, approvalId, { status: approved ? 'approved' : 'declined', approvalToken: '' });
      if (store.activeId !== conversationId) store.selectConversation(conversationId);
      return send(`${approved ? 'Approved' : 'Declined'}: ${approval.title}`, {
        resume: { approvals: [{ token, approved }] },
      });
    },
    [send],
  );

  return { send, regenerate, editAndResend, stop, decideApproval };
}
