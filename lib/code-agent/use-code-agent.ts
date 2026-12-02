'use client';

// Client controller for the coding agent. Mirrors lib/chat/use-chat-controller:
// appends the user + assistant messages to the active code conversation, calls
// /api/code with the recent messages and the current project files, streams the
// reply text, records tool calls, applies `file` events to the project live and
// snapshots a version when the turn changed files.
//
// v3: projects with engine 'vite' run in the owner's E2B sandbox. Requests
// then carry the sandbox headers, the conversation id, the project's sandbox
// ref and approval resumes; `sandbox`, `log` and `approval` events update the
// project ref, the Logs tab and the approval cards.
import { useCallback } from 'react';
import { nanoid } from 'nanoid';
import { toast } from 'sonner';
import { createNdjsonDecoder, LOG_EVENTS_MAX, type ChatStreamEvent } from '@/lib/chat/protocol';
import { maybeGenerateTitle } from '@/lib/chat/title';
import { beaconRelease, sandboxHeaders } from '@/lib/sandbox/client-api';
import { useChatStore } from '@/lib/store/chat-store';
import { useKeysStore } from '@/lib/store/keys-store';
import { flushPersist } from '@/lib/store/persist-storage';
import type {
  ApiErrorBody,
  ChatMessage,
  CodeProject,
  CodeRequestBody,
  MessageUsage,
  PendingApproval,
  ResumeRequest,
  SourceRef,
  ToolCallRecord,
  ToolRequestConfig,
} from '@/lib/types';
import { useActivityStore } from './activity';
import { useVersionsStore } from './versions';
import { useWorkspaceStore } from './workspace-store';

const MAX_CONTEXT_MESSAGES = 24;
const MAX_CONTEXT_CHARS = 120_000;

export type CodeEngine = 'html' | 'vite' | 'android';

export const ENGINE_LABEL: Record<CodeEngine, string> = {
  html: 'In-browser (HTML)',
  vite: 'Sandbox (React + Vite)',
  android: 'Android (Kotlin + Compose)',
};

/** Engines that run in E2B sandboxes (send sandbox headers, have Logs). */
export const isSandboxEngine = (e: CodeEngine | undefined): e is 'vite' | 'android' => e === 'vite' || e === 'android';

export function projectEngine(project: CodeProject | undefined): CodeEngine {
  return project?.engine === 'vite' || project?.engine === 'android' ? project.engine : 'html';
}

/** Follow-up turns sent automatically when the server stops at its time budget. */
export const MAX_AUTO_CONTINUES = 4;
export const CONTINUE_PROMPT = 'Continue where you left off.';

export interface CodeTurnResult {
  content: string;
  filesChanged: string[];
  error?: string;
  aborted?: boolean;
  /** The server stopped at its time budget; send a follow-up to continue. */
  continued?: boolean;
}

type LogLine = { stream: 'stdout' | 'stderr'; v: string };

/** Web tools for the coding agent, from the user's tool settings. */
function codeToolConfig(): ToolRequestConfig | undefined {
  const { tools } = useChatStore.getState().settings;
  if (!tools.enabled || (!tools.webSearch && !tools.utilities)) return undefined;
  const keys = useKeysStore.getState().keys;
  return {
    webSearch: tools.webSearch,
    utilities: tools.utilities,
    keys: keys.tavily ? { tavily: keys.tavily } : undefined,
  };
}

/** Recent turns. Assistant turns mention which files they changed. */
export function buildCodeContext(messages: ChatMessage[]): CodeRequestBody['messages'] {
  const usable = messages.filter((m) => !m.pending && (m.content.trim() || m.filesChanged?.length) && !(m.error && !m.filesChanged?.length));
  const out: CodeRequestBody['messages'] = [];
  let total = 0;
  for (let i = usable.length - 1; i >= 0 && out.length < MAX_CONTEXT_MESSAGES; i--) {
    const m = usable[i];
    let content = m.content.trim();
    if (m.role === 'assistant' && m.filesChanged?.length) {
      content = `${content}\n\n[Files changed in this turn: ${m.filesChanged.join(', ')}]`.trim();
    }
    total += content.length;
    if (total > MAX_CONTEXT_CHARS && out.length > 0) break;
    out.unshift({ role: m.role, content: content.slice(0, 100_000) });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

/** File contents live in the project; keep only the path in the tool record (localStorage budget). */
export function compactArgs(name: string, args: string): string {
  if (name === 'write_file' || name === 'edit_file') {
    try {
      const a = JSON.parse(args) as { path?: unknown };
      return JSON.stringify({ path: typeof a.path === 'string' ? a.path : undefined });
    } catch {
      return '{}';
    }
  }
  return args.length > 2000 ? args.slice(0, 2000) : args;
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

const abortRef: { current: AbortController | null } = { current: null };

/** Make sure a code conversation is active; returns its id. */
export function ensureCodeConversation(): string {
  const s = useChatStore.getState();
  const active = s.activeId ? s.conversations[s.activeId] : undefined;
  if (active && active.kind === 'code') return active.id;
  return s.createConversation('code');
}

export function useCodeAgent() {
  const runTurn = useCallback(async (conversationId: string, opts: { resume?: ResumeRequest } = {}): Promise<CodeTurnResult> => {
    const store = useChatStore.getState();
    const conv = store.conversations[conversationId];
    if (!conv) return { content: '', filesChanged: [], error: 'Conversation not found.' };
    const { settings } = store;
    const context = buildCodeContext(conv.messages);
    if (!context.length) return { content: '', filesChanged: [], error: 'Nothing to send.' };
    const files = { ...(conv.project?.files ?? {}) };
    const engine: CodeEngine = projectEngine(conv.project);

    const assistantId = store.appendMessage(conversationId, {
      role: 'assistant',
      content: '',
      pending: true,
      model: settings.model,
      mode: 'streaming',
    });
    store.setStreaming({ conversationId, messageId: assistantId });
    const activity = useActivityStore.getState();
    activity.start(conversationId, assistantId);
    if (engine === 'vite') activity.set(conversationId, 'Connecting to your sandbox', 'sandbox');
    if (engine === 'android') activity.set(conversationId, 'Starting the Android build machine', 'sandbox');

    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;

    const started = performance.now();
    let content = '';
    let usage: MessageUsage | undefined;
    let finishReason: string | null = null;
    let streamError: string | undefined;
    let toolCalls: ToolCallRecord[] = [];
    let sources: SourceRef[] = [];
    let approvals: PendingApproval[] = [];
    let logs: LogLine[] = [];
    const filesChanged: string[] = [];
    let needsSeparator = false;

    const patch = (p: Partial<ChatMessage>) => useChatStore.getState().patchMessage(conversationId, assistantId, p);
    let rafId: number | null = null;
    const scheduleWrite = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        patch({ content });
      });
    };
    const writeAgent = () =>
      patch({
        toolCalls: toolCalls.length ? toolCalls : undefined,
        sources: sources.length ? sources : undefined,
        filesChanged: filesChanged.length ? [...filesChanged] : undefined,
        approvals: approvals.length ? approvals : undefined,
        logs: logs.length ? logs : undefined,
      });

    try {
      const base = {
        messages: context,
        model: settings.model,
        reasoningEffort: settings.reasoningEffort,
        files,
        tools: codeToolConfig(),
      } satisfies CodeRequestBody;
      const res = await fetch('/api/code', {
        method: 'POST',
        headers: isSandboxEngine(engine) ? { 'Content-Type': 'application/json', ...sandboxHeaders() } : { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          engine === 'vite'
            ? viteBody(conversationId, conv.project, base, opts.resume)
            : engine === 'android'
              ? androidBody(conversationId, conv.project, base)
              : base,
        ),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(await readError(res));

      const decoder = createNdjsonDecoder((e) => {
        activity.event(conversationId, e);
        switch (e.t) {
          case 'text':
            if (needsSeparator && content.trim()) content += '\n\n';
            needsSeparator = false;
            content += e.v;
            scheduleWrite();
            break;
          case 'frame':
            content = e.v;
            scheduleWrite();
            break;
          case 'step':
            if (e.step > 1) needsSeparator = true;
            break;
          case 'tool_start':
            toolCalls = [
              ...toolCalls,
              { id: e.id, name: e.name, label: e.label, source: e.source, args: compactArgs(e.name, e.args), status: 'running', startedAt: Date.now() },
            ];
            writeAgent();
            break;
          case 'tool_end':
            toolCalls = toolCalls.map((tc) =>
              tc.id === e.id ? { ...tc, status: e.ok ? 'done' : 'error', result: e.result, error: e.error, endedAt: Date.now() } : tc,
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
            useChatStore.getState().applyFileChange(conversationId, e.path, e.deleted ? null : (e.content ?? ''));
            if (!e.deleted) useChatStore.getState().setActiveFile(conversationId, e.path);
            if (!filesChanged.includes(e.path)) filesChanged.push(e.path);
            writeAgent();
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
            toast.warning(e.message);
            break;
          case 'sandbox':
            applySandboxEvent(conversationId, e);
            break;
          case 'artifact':
            setProjectApk(conversationId, { url: e.url, name: e.name, bytes: e.bytes, expiresAt: e.expiresAt });
            break;
          case 'log':
            logs = [...logs, { stream: e.stream, v: e.v }].slice(-LOG_EVENTS_MAX);
            writeAgent();
            break;
          case 'approval':
            approvals = [
              ...approvals.filter((a) => a.id !== e.id),
              {
                id: e.id,
                toolName: e.toolName,
                title: e.title,
                detail: e.detail,
                risk: e.risk,
                screenshot: e.screenshot,
                approvalToken: e.approvalToken,
                status: 'pending',
              },
            ];
            writeAgent();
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
    } catch (err) {
      const aborted = (err as Error)?.name === 'AbortError';
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (toolCalls.some((t) => t.status === 'running')) {
        toolCalls = toolCalls.map((t) =>
          t.status === 'running' ? { ...t, status: 'error', error: aborted ? 'Stopped' : 'Interrupted', endedAt: Date.now() } : t,
        );
        writeAgent();
      }
      if (aborted) {
        patch({
          content,
          pending: false,
          finishReason: 'stopped',
          durationMs: Math.round(performance.now() - started),
          ...(content || filesChanged.length ? {} : { error: 'Stopped before any output.' }),
        });
        finish(conversationId, assistantId, filesChanged);
        return { content, filesChanged, aborted: true };
      }
      streamError = (err as Error)?.message || 'Something went wrong.';
    }

    if (rafId !== null) cancelAnimationFrame(rafId);
    if (!streamError && !content.trim() && !filesChanged.length && !approvals.length) {
      streamError =
        finishReason === 'length'
          ? 'The model used its whole token budget. Try a lower reasoning effort or a smaller change.'
          : 'The model returned an empty response.';
    }
    if (!content.trim() && filesChanged.length && !streamError) {
      content = `Updated ${filesChanged.join(', ')}.`;
    }
    if (!content.trim() && approvals.length && !streamError) {
      content = 'I need your approval to continue.';
    }

    patch({
      content,
      pending: false,
      finishReason,
      usage,
      durationMs: Math.round(performance.now() - started),
      error: streamError,
    });
    finish(conversationId, assistantId, filesChanged);
    if (streamError) toast.error(streamError);
    else void maybeGenerateTitle(conversationId);
    return { content, filesChanged, error: streamError, continued: finishReason === 'continue' && !streamError };
  }, []);

  /** Run a turn, then keep going while the server reports its time budget was used. */
  const runWithContinue = useCallback(
    async (conversationId: string, opts: { resume?: ResumeRequest } = {}): Promise<CodeTurnResult> => {
      let result = await runTurn(conversationId, opts);
      for (let i = 0; i < MAX_AUTO_CONTINUES && result.continued; i++) {
        if (useChatStore.getState().activeId !== conversationId && !useChatStore.getState().conversations[conversationId]) break;
        useChatStore.getState().appendMessage(conversationId, { role: 'user', content: CONTINUE_PROMPT });
        flushPersist();
        result = await runTurn(conversationId);
      }
      return result;
    },
    [runTurn],
  );

  const send = useCallback(
    async (text: string): Promise<CodeTurnResult> => {
      const trimmed = text.trim();
      if (!trimmed) return { content: '', filesChanged: [], error: 'Empty message.' };
      if (useChatStore.getState().streaming) return { content: '', filesChanged: [], error: 'A response is already in progress.' };
      const conversationId = ensureCodeConversation();
      useChatStore.getState().appendMessage(conversationId, { role: 'user', content: trimmed });
      flushPersist();
      return runWithContinue(conversationId);
    },
    [runWithContinue],
  );

  /** Re-run the reply for an assistant message, restoring the files from before it. */
  const regenerate = useCallback(
    async (messageId: string) => {
      const store = useChatStore.getState();
      const conversationId = store.activeId;
      if (!conversationId || store.streaming) return;
      const conv = store.conversations[conversationId];
      const idx = conv?.messages.findIndex((m) => m.id === messageId) ?? -1;
      if (!conv || idx === -1) return;
      rollbackFrom(conversationId, idx);
      store.truncateFrom(conversationId, messageId);
      return runWithContinue(conversationId);
    },
    [runWithContinue],
  );

  /** Approve or decline an approval card; resumes the run with the signed token. */
  const decide = useCallback(
    async (messageId: string, approvalId: string, approved: boolean) => {
      const store = useChatStore.getState();
      const conversationId = store.activeId;
      if (!conversationId || store.streaming) return;
      const msg = store.conversations[conversationId]?.messages.find((m) => m.id === messageId);
      const card = msg?.approvals?.find((a) => a.id === approvalId);
      if (!msg?.approvals || !card || card.status !== 'pending' || !card.approvalToken) return;
      store.patchMessage(conversationId, messageId, {
        approvals: msg.approvals.map((a) => (a.id === approvalId ? { ...a, status: approved ? 'approved' : 'declined', screenshot: undefined } : a)),
      });
      store.appendMessage(conversationId, { role: 'user', content: `${approved ? 'Approved' : 'Declined'}: ${card.title}` });
      flushPersist();
      return runWithContinue(conversationId, { resume: { approvals: [{ token: card.approvalToken, approved }] } });
    },
    [runWithContinue],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  return { send, regenerate, stop, decide };
}

/** After a turn: snapshot a version when files changed, clear the streaming marker. */
function finish(conversationId: string, messageId: string, filesChanged: string[]) {
  const a = useActivityStore.getState();
  if (a.byConversation[conversationId]?.messageId === messageId) a.end(conversationId);
  const s = useChatStore.getState();
  if (filesChanged.length) {
    const files = s.conversations[conversationId]?.project?.files ?? {};
    useVersionsStore.getState().addVersion(conversationId, { messageId, files });
  }
  if (s.streaming?.conversationId === conversationId && s.streaming.messageId === messageId) s.setStreaming(null);
  flushPersist();
}

/**
 * Before removing messages from index `idx` on: if any of them changed files,
 * restore the project to the version before them and drop their versions.
 */
function rollbackFrom(conversationId: string, idx: number) {
  const conv = useChatStore.getState().conversations[conversationId];
  if (!conv) return;
  const removed = conv.messages.slice(idx);
  if (!removed.some((m) => m.filesChanged?.length)) return;
  const removedIds = new Set(removed.map((m) => m.id));
  const versions = useVersionsStore.getState().byConversation[conversationId] ?? [];
  const keptIds = new Set(conv.messages.slice(0, idx).map((m) => m.id));
  const previous = [...versions].reverse().find((v) => keptIds.has(v.messageId));
  useChatStore.getState().setProject(conversationId, {
    // Keep the engine and the sandbox ref.
    ...conv.project,
    files: previous ? { ...previous.files } : {},
    activeFile: undefined,
    version: 0,
  });
  useVersionsStore.getState().removeForMessages(conversationId, [...removedIds]);
}

/* --------------------------------------------------------- vite engine */

function viteBody(conversationId: string, project: CodeProject | undefined, base: CodeRequestBody, resume?: ResumeRequest) {
  return {
    ...base,
    engine: 'vite' as const,
    conversationId,
    requestId: nanoid(21),
    ...(project?.sandbox ? { sandboxes: { code: project.sandbox } } : {}),
    ...(resume ? { resume } : {}),
  };
}

function androidBody(conversationId: string, project: CodeProject | undefined, base: CodeRequestBody) {
  const sandboxes = {
    ...(project?.sandbox ? { android: project.sandbox } : {}),
    ...(project?.device ? { device: project.device } : {}),
  };
  return {
    messages: base.messages,
    model: base.model,
    reasoningEffort: base.reasoningEffort,
    files: base.files,
    tools: base.tools,
    engine: 'android' as const,
    conversationId,
    requestId: nanoid(21),
    ...(Object.keys(sandboxes).length ? { sandboxes } : {}),
  };
}

/** Store (or forget) the Android device ref. */
export function setProjectDevice(conversationId: string, device: { id: string; token: string } | undefined) {
  const s = useChatStore.getState();
  const project = s.conversations[conversationId]?.project;
  if (!project) return;
  if (project.device?.id === device?.id && project.device?.token === device?.token) return;
  const rest: CodeProject = { ...project };
  delete rest.device;
  s.setProject(conversationId, device ? { ...rest, device } : rest);
}

export function setProjectApk(conversationId: string, apk: NonNullable<CodeProject['apk']>) {
  const s = useChatStore.getState();
  const project = s.conversations[conversationId]?.project;
  if (!project || !/^https:\/\/[a-z0-9.-]+\.e2b\.app\/files\?/.test(apk.url)) return;
  s.setProject(conversationId, { ...project, apk });
}

/** Store (or forget) the project's sandbox ref, keeping files and engine. */
export function setProjectSandbox(conversationId: string, sandbox: { id: string; token: string } | undefined) {
  const s = useChatStore.getState();
  const project = s.conversations[conversationId]?.project;
  if (!project && !sandbox) return;
  const cur: CodeProject = project ?? { files: {}, version: 0 };
  if (cur.sandbox?.id === sandbox?.id && cur.sandbox?.token === sandbox?.token) return;
  const rest: CodeProject = { ...cur };
  delete rest.sandbox;
  s.setProject(conversationId, sandbox ? { ...rest, sandbox } : rest);
}

/** Apply a `sandbox` event: persist id + token, update the live preview state. */
export function applySandboxEvent(conversationId: string, e: Extract<ChatStreamEvent, { t: 'sandbox' }>) {
  if (e.kind === 'device') return applyDeviceEvent(conversationId, e);
  if (e.kind !== 'code' && e.kind !== 'android') return;
  const chat = useChatStore.getState();
  const project = chat.conversations[conversationId]?.project;
  const isActive = chat.activeId === conversationId;
  const ws = useWorkspaceStore.getState();
  if (e.status === 'killed' || e.status === 'error') {
    if (project?.sandbox?.id === e.id) setProjectSandbox(conversationId, undefined);
    if (isActive && (!ws.sandbox.id || ws.sandbox.id === e.id)) {
      ws.setSandbox({ status: e.status === 'killed' ? 'gone' : 'error', id: e.id, message: e.message });
    }
    return;
  }
  const token = e.token ?? (project?.sandbox?.id === e.id ? project.sandbox.token : undefined);
  if (token) setProjectSandbox(conversationId, { id: e.id, token });
  if (isActive) {
    ws.setSandbox({
      status: e.status === 'paused' ? 'paused' : e.status === 'starting' ? 'starting' : 'ready',
      id: e.id,
      previewUrl: e.previewUrl ?? (ws.sandbox.id === e.id ? ws.sandbox.previewUrl : undefined),
      message: e.message,
    });
  }
}

function applyDeviceEvent(conversationId: string, e: Extract<ChatStreamEvent, { t: 'sandbox' }>) {
  const chat = useChatStore.getState();
  const project = chat.conversations[conversationId]?.project;
  const isActive = chat.activeId === conversationId;
  const ws = useWorkspaceStore.getState();
  if (e.status === 'killed' || e.status === 'error' || e.status === 'paused') {
    if (project?.device?.id === e.id) setProjectDevice(conversationId, undefined);
    if (isActive && (!ws.phone.id || ws.phone.id === e.id)) ws.setPhone({ status: e.status === 'error' ? 'error' : 'gone', id: e.id, message: e.message });
    return;
  }
  const token = e.token ?? (project?.device?.id === e.id ? project.device.token : undefined);
  if (token) setProjectDevice(conversationId, { id: e.id, token });
  if (isActive) {
    const same = ws.phone.id === e.id;
    ws.setPhone({
      status: e.status === 'starting' ? 'starting' : 'ready',
      id: e.id,
      streamUrl: e.streamUrl ?? (same ? ws.phone.streamUrl : undefined),
      inputUrl: e.inputUrl ?? (same ? ws.phone.inputUrl : undefined),
      message: e.message,
    });
  }
}

/**
 * Restore: connect or create the project's sandbox and write the browser's
 * files into it, without a model call (POST /api/code with syncOnly).
 */
export async function syncSandbox(conversationId: string, signal?: AbortSignal): Promise<{ error?: string }> {
  const s = useChatStore.getState();
  const conv = s.conversations[conversationId];
  const engine = projectEngine(conv?.project);
  if (!conv || !isSandboxEngine(engine)) return { error: 'Not a sandbox project.' };
  const active = () => useChatStore.getState().activeId === conversationId;
  if (active()) useWorkspaceStore.getState().patchSandbox({ status: 'starting', message: undefined });
  let error: string | undefined;
  try {
    const res = await fetch('/api/code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sandboxHeaders() },
      body: JSON.stringify({
        ...(engine === 'android' ? androidBody : viteBody)(conversationId, conv.project, {
          messages: [],
          model: s.settings.model,
          reasoningEffort: s.settings.reasoningEffort,
          files: { ...(conv.project?.files ?? {}) },
        }),
        syncOnly: true,
      }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(await readError(res));
    const decoder = createNdjsonDecoder((e) => {
      if (e.t === 'sandbox') applySandboxEvent(conversationId, e);
      else if (e.t === 'file') useChatStore.getState().applyFileChange(conversationId, e.path, e.deleted ? null : (e.content ?? ''));
      else if (e.t === 'error') error = e.message;
      else if (e.t === 'warning') toast.warning(e.message);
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
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') return {};
    error = (err as Error)?.message || 'Could not restore the sandbox.';
  }
  if (error && active()) useWorkspaceStore.getState().patchSandbox({ status: 'error', message: error });
  flushPersist();
  return { error };
}

/** Switch an empty project's engine in place. */
export function setProjectEngine(conversationId: string, engine: CodeEngine) {
  const s = useChatStore.getState();
  const project: CodeProject = s.conversations[conversationId]?.project ?? { files: {}, version: 0 };
  if ((project.engine ?? 'html') === engine) return;
  if (project.sandbox) beaconRelease(project.sandbox.id, project.sandbox.token);
  if (project.device) beaconRelease(project.device.id, project.device.token, true);
  const rest: CodeProject = { ...project };
  delete rest.sandbox;
  delete rest.device;
  delete rest.apk;
  s.setProject(conversationId, { ...rest, engine });
  useWorkspaceStore.getState().reset();
}

/**
 * Start a new, empty project with `engine`; the current one stays in the
 * sidebar. (An unused project without messages may be reused and cleared.)
 */
export function startProjectWithEngine(engine: CodeEngine): string {
  const id = useChatStore.getState().createConversation('code');
  const project = useChatStore.getState().conversations[id]?.project;
  if (project?.sandbox) beaconRelease(project.sandbox.id, project.sandbox.token);
  useChatStore.getState().setProject(id, { files: {}, version: 0, engine });
  useWorkspaceStore.getState().reset();
  return id;
}
