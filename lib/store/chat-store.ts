'use client';

// Single source of truth for conversations and settings. Persisted as JSON in
// localStorage under STORAGE_KEY. Hydration is manual (skipHydration) so the
// server render and the first client render match; call
// useChatStore.persist.rehydrate() once on mount (see useHydrated()).
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { nanoid } from 'nanoid';
import { DEFAULT_MODEL, isChatModelId, isReasoningEffort } from '@/lib/models';
import { replaceCodeBlock } from '@/lib/chat/segments';
import type {
  AppMode,
  ChatMessage,
  ChatSettings,
  CodeProject,
  Conversation,
  CustomMcpServer,
  PendingApproval,
  ToolSettings,
} from '@/lib/types';
import type { KbRunView } from '@/lib/kb/contracts';
import { debouncedLocalStorage, flushPersist } from './persist-storage';

export const STORAGE_KEY = 'dllm-chat:v2';
const SCHEMA_VERSION = 1;

export const DEFAULT_SETTINGS: ChatSettings = {
  model: DEFAULT_MODEL,
  mode: 'streaming',
  reasoningEffort: 'low',
  fimEnabled: true,
  voiceAutoSpeak: true,
  appMode: 'chat',
  tools: {
    enabled: true,
    webSearch: true,
    utilities: true,
    mcp: { deepwiki: true, context7: true },
    customMcp: [],
  },
  aiTitles: true,
  voiceEngine: 'browser',
  agentPreset: 'general',
};

export const NEW_CHAT_TITLE = 'New chat';

export interface StreamingRef {
  conversationId: string;
  messageId: string;
}

interface ChatState {
  conversations: Record<string, Conversation>;
  activeId: string | null;
  settings: ChatSettings;
  /** Transient (not persisted): the message currently receiving tokens. */
  streaming: StreamingRef | null;

  // conversations
  /** Create (or reuse an empty) conversation of the given kind (default: current appMode). */
  createConversation: (kind?: AppMode) => string;
  /** Set a title from a given source. 'ai' titles never overwrite 'user' titles. */
  setConversationTitle: (id: string, title: string, source: 'auto' | 'ai' | 'user') => void;
  /** Coding agent: write (content) or delete (null) a file in the conversation's project. */
  applyFileChange: (conversationId: string, path: string, content: string | null) => void;
  setActiveFile: (conversationId: string, path: string) => void;
  /** Replace the whole project (e.g. restore a version). */
  setProject: (conversationId: string, project: CodeProject) => void;
  selectConversation: (id: string | null) => void;
  deleteConversation: (id: string) => void;
  renameConversation: (id: string, title: string) => void;
  togglePin: (id: string) => void;
  clearAll: () => void;
  importConversations: (list: Conversation[]) => number;

  // messages
  appendMessage: (conversationId: string, message: Omit<ChatMessage, 'id' | 'createdAt'> & Partial<Pick<ChatMessage, 'id' | 'createdAt'>>) => string;
  patchMessage: (conversationId: string, messageId: string, patch: Partial<ChatMessage>) => void;
  /** Remove a message and everything after it (used by regenerate / edit). */
  truncateFrom: (conversationId: string, messageId: string) => void;
  updateCodeBlock: (conversationId: string, messageId: string, blockIndex: number, code: string) => void;
  /** v3: patch one approval card of a message (status after the user decides or it expires). */
  updateApproval: (conversationId: string, messageId: string, approvalId: string, patch: Partial<PendingApproval>) => void;
  /** KB: set (or clear with null / no collections) the knowledge-base scope of a conversation. */
  setConversationKb: (conversationId: string, kb: Conversation['kb'] | null) => void;

  // settings / transient
  setSettings: (patch: Partial<ChatSettings>) => void;
  setStreaming: (ref: StreamingRef | null) => void;
}

const now = () => Date.now();

function touch(c: Conversation, patch: Partial<Conversation> = {}): Conversation {
  return { ...c, ...patch, updatedAt: now() };
}

export function deriveTitle(text: string): string {
  const firstLine = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/[#>*_`~\[\]()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!firstLine) return NEW_CHAT_TITLE;
  return firstLine.length > 60 ? firstLine.slice(0, 57).trimEnd() + '…' : firstLine;
}

export const useChatStore = create<ChatState>()(
  persist(
    (set, get) => ({
      conversations: {},
      activeId: null,
      settings: DEFAULT_SETTINGS,
      streaming: null,

      createConversation: (kindArg) => {
        // Reuse an existing empty chat of the same kind (the active one first)
        // rather than piling up blank ones.
        const { conversations, activeId, settings } = get();
        const kind: AppMode = kindArg ?? settings.appMode;
        const kindOf = (c: Conversation) => c.kind ?? 'chat';
        const active = activeId ? conversations[activeId] : undefined;
        if (active && active.messages.length === 0 && kindOf(active) === kind) return active.id;
        const empty = Object.values(conversations).find((c) => c.messages.length === 0 && kindOf(c) === kind);
        if (empty) {
          set((s) => ({
            conversations: { ...s.conversations, [empty.id]: touch(empty) },
            activeId: empty.id,
          }));
          return empty.id;
        }
        const id = nanoid(12);
        const t = now();
        set((s) => ({
          conversations: {
            ...s.conversations,
            [id]: {
              id,
              title: NEW_CHAT_TITLE,
              createdAt: t,
              updatedAt: t,
              messages: [],
              titleSource: 'auto',
              kind,
              ...(kind === 'code' ? { project: { files: {}, version: 0 } } : {}),
            },
          },
          activeId: id,
        }));
        return id;
      },

      selectConversation: (id) => set({ activeId: id }),

      deleteConversation: (id) => {
        set((s) => {
          const rest = { ...s.conversations };
          delete rest[id];
          let activeId = s.activeId;
          if (activeId === id) {
            const next = Object.values(rest).sort((a, b) => b.updatedAt - a.updatedAt)[0];
            activeId = next?.id ?? null;
          }
          return { conversations: rest, activeId };
        });
        flushPersist();
      },

      renameConversation: (id, title) => {
        const t = title.trim().slice(0, 120);
        if (!t) return;
        set((s) =>
          s.conversations[id]
            ? { conversations: { ...s.conversations, [id]: { ...s.conversations[id], title: t, titleSource: 'user' } } }
            : s,
        );
        flushPersist();
      },

      setConversationTitle: (id, title, source) => {
        const t = title.trim().replace(/\s+/g, ' ').slice(0, 120);
        if (!t) return;
        set((s) => {
          const c = s.conversations[id];
          if (!c) return s;
          if (source === 'ai' && c.titleSource === 'user') return s;
          return { conversations: { ...s.conversations, [id]: { ...c, title: t, titleSource: source } } };
        });
        flushPersist();
      },

      applyFileChange: (conversationId, path, content) =>
        set((s) => {
          const c = s.conversations[conversationId];
          if (!c) return s;
          const project = c.project ?? { files: {}, version: 0 };
          const files = { ...project.files };
          if (content === null) delete files[path];
          else files[path] = content;
          const activeFile =
            content === null && project.activeFile === path ? Object.keys(files)[0] : project.activeFile ?? path;
          return {
            conversations: {
              ...s.conversations,
              [conversationId]: touch(c, { project: { ...project, files, activeFile, version: project.version + 1 } }),
            },
          };
        }),

      setActiveFile: (conversationId, path) =>
        set((s) => {
          const c = s.conversations[conversationId];
          if (!c?.project) return s;
          return {
            conversations: { ...s.conversations, [conversationId]: { ...c, project: { ...c.project, activeFile: path } } },
          };
        }),

      setProject: (conversationId, project) => {
        set((s) => {
          const c = s.conversations[conversationId];
          if (!c) return s;
          return {
            conversations: {
              ...s.conversations,
              [conversationId]: touch(c, { project: { ...project, version: (c.project?.version ?? 0) + 1 } }),
            },
          };
        });
        flushPersist();
      },

      togglePin: (id) =>
        set((s) =>
          s.conversations[id]
            ? {
                conversations: {
                  ...s.conversations,
                  [id]: { ...s.conversations[id], pinned: !s.conversations[id].pinned },
                },
              }
            : s,
        ),

      clearAll: () => {
        set({ conversations: {}, activeId: null, streaming: null });
        flushPersist();
      },

      importConversations: (list) => {
        let added = 0;
        set((s) => {
          const next = { ...s.conversations };
          for (const raw of list) {
            const c = sanitizeConversation(raw);
            if (!c) continue;
            next[c.id] = c;
            added++;
          }
          return { conversations: next };
        });
        flushPersist();
        return added;
      },

      appendMessage: (conversationId, message) => {
        const id = message.id ?? nanoid(12);
        set((s) => {
          const c = s.conversations[conversationId];
          if (!c) return s;
          const msg: ChatMessage = { ...message, id, createdAt: message.createdAt ?? now() };
          const title =
            c.title === NEW_CHAT_TITLE && msg.role === 'user' ? deriveTitle(msg.content) : c.title;
          return {
            conversations: {
              ...s.conversations,
              [conversationId]: touch(c, { messages: [...c.messages, msg], title }),
            },
          };
        });
        return id;
      },

      patchMessage: (conversationId, messageId, patch) =>
        set((s) => {
          const c = s.conversations[conversationId];
          if (!c) return s;
          const idx = c.messages.findIndex((m) => m.id === messageId);
          if (idx === -1) return s;
          const messages = c.messages.slice();
          messages[idx] = { ...messages[idx], ...patch };
          return { conversations: { ...s.conversations, [conversationId]: { ...c, messages } } };
        }),

      truncateFrom: (conversationId, messageId) =>
        set((s) => {
          const c = s.conversations[conversationId];
          if (!c) return s;
          const idx = c.messages.findIndex((m) => m.id === messageId);
          if (idx === -1) return s;
          return {
            conversations: {
              ...s.conversations,
              [conversationId]: touch(c, { messages: c.messages.slice(0, idx) }),
            },
          };
        }),

      updateCodeBlock: (conversationId, messageId, blockIndex, code) => {
        const c = get().conversations[conversationId];
        const msg = c?.messages.find((m) => m.id === messageId);
        if (!c || !msg) return;
        const content = replaceCodeBlock(msg.content, blockIndex, code);
        if (content === msg.content) return;
        get().patchMessage(conversationId, messageId, { content });
        set((s) => ({
          conversations: { ...s.conversations, [conversationId]: touch(s.conversations[conversationId]) },
        }));
        flushPersist();
      },

      updateApproval: (conversationId, messageId, approvalId, patch) => {
        set((s) => {
          const c = s.conversations[conversationId];
          if (!c) return s;
          const idx = c.messages.findIndex((m) => m.id === messageId);
          const msg = c.messages[idx];
          if (!msg?.approvals?.some((a) => a.id === approvalId)) return s;
          const messages = c.messages.slice();
          messages[idx] = {
            ...msg,
            approvals: msg.approvals.map((a) => (a.id === approvalId ? { ...a, ...patch, id: a.id } : a)),
          };
          return { conversations: { ...s.conversations, [conversationId]: { ...c, messages } } };
        });
        flushPersist();
      },

      setConversationKb: (conversationId, kb) => {
        set((s) => {
          const c = s.conversations[conversationId];
          if (!c) return s;
          const next = sanitizeConversationKb(kb);
          const updated: Conversation = { ...c };
          if (next) updated.kb = next;
          else delete updated.kb;
          return { conversations: { ...s.conversations, [conversationId]: updated } };
        });
        flushPersist();
      },

      setSettings: (patch) => set((s) => ({ settings: sanitizeSettings({ ...s.settings, ...patch }) })),

      setStreaming: (ref) => set({ streaming: ref }),
    }),
    {
      name: STORAGE_KEY,
      version: SCHEMA_VERSION,
      storage: createJSONStorage(() => debouncedLocalStorage),
      skipHydration: true,
      partialize: (s) => ({ conversations: capKbForPersist(s.conversations), activeId: s.activeId, settings: s.settings }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<ChatState>;
        const conversations: Record<string, Conversation> = {};
        for (const raw of Object.values(p.conversations ?? {})) {
          const c = sanitizeConversation(raw);
          if (c) conversations[c.id] = c;
        }
        const activeId = p.activeId && conversations[p.activeId] ? p.activeId : null;
        return {
          ...current,
          conversations,
          activeId,
          settings: sanitizeSettings({ ...DEFAULT_SETTINGS, ...(p.settings ?? {}) }),
        };
      },
    },
  ),
);

function sanitizeSettings(s: ChatSettings): ChatSettings {
  return {
    model: isChatModelId(s.model) ? s.model : DEFAULT_SETTINGS.model,
    mode: s.mode === 'diffusing' ? 'diffusing' : 'streaming',
    reasoningEffort: isReasoningEffort(s.reasoningEffort) ? s.reasoningEffort : DEFAULT_SETTINGS.reasoningEffort,
    fimEnabled: typeof s.fimEnabled === 'boolean' ? s.fimEnabled : true,
    voiceAutoSpeak: typeof s.voiceAutoSpeak === 'boolean' ? s.voiceAutoSpeak : true,
    appMode: s.appMode === 'code' ? 'code' : 'chat',
    tools: sanitizeTools(s.tools),
    aiTitles: typeof s.aiTitles === 'boolean' ? s.aiTitles : true,
    voiceEngine: s.voiceEngine === 'elevenlabs' ? 'elevenlabs' : 'browser',
    agentPreset: typeof s.agentPreset === 'string' && /^[a-z0-9-]{1,30}$/.test(s.agentPreset) ? s.agentPreset : 'general',
  };
}

function sanitizeTools(raw: unknown): ToolSettings {
  const d = DEFAULT_SETTINGS.tools;
  if (!raw || typeof raw !== 'object') return { ...d, mcp: { ...d.mcp }, customMcp: [] };
  const t = raw as Partial<ToolSettings>;
  const mcp: Record<string, boolean> = { ...d.mcp };
  if (t.mcp && typeof t.mcp === 'object') {
    for (const [k, v] of Object.entries(t.mcp)) if (typeof v === 'boolean' && /^[a-z0-9-]{1,40}$/.test(k)) mcp[k] = v;
  }
  const customMcp: CustomMcpServer[] = Array.isArray(t.customMcp)
    ? t.customMcp
        .filter(
          (x): x is CustomMcpServer =>
            !!x && typeof x.id === 'string' && typeof x.name === 'string' && typeof x.url === 'string',
        )
        .slice(0, 10)
        .map((x) => ({
          id: x.id.slice(0, 40),
          name: x.name.slice(0, 60),
          url: x.url.slice(0, 500),
          authHeader: typeof x.authHeader === 'string' ? x.authHeader.slice(0, 2000) : undefined,
          enabled: x.enabled === true,
        }))
    : [];
  return {
    enabled: typeof t.enabled === 'boolean' ? t.enabled : d.enabled,
    webSearch: typeof t.webSearch === 'boolean' ? t.webSearch : d.webSearch,
    utilities: typeof t.utilities === 'boolean' ? t.utilities : d.utilities,
    mcp,
    customMcp,
    browser: t.browser === true,
    desktop: t.desktop === true,
  };
}

/** Validates untrusted JSON (localStorage or an imported file). */
function sanitizeConversation(raw: unknown): Conversation | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Partial<Conversation>;
  if (typeof c.id !== 'string' || !Array.isArray(c.messages)) return null;
  const messages: ChatMessage[] = [];
  for (const m of c.messages) {
    if (!m || typeof m !== 'object') continue;
    if ((m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') continue;
    const msg: ChatMessage = {
      ...m,
      id: typeof m.id === 'string' ? m.id : nanoid(12),
      createdAt: typeof m.createdAt === 'number' ? m.createdAt : now(),
    };
    sanitizeV3Fields(msg);
    if (msg.kb !== undefined) {
      const kb = sanitizeKbView(msg.kb);
      if (kb) msg.kb = kb;
      else delete msg.kb;
    }
    // A message still marked pending was interrupted by a reload.
    if (msg.pending) {
      msg.pending = false;
      if (!msg.content) msg.error = msg.error ?? 'Response was interrupted.';
      else msg.finishReason = msg.finishReason ?? 'interrupted';
    }
    messages.push(msg);
  }
  const t = now();
  const kb = c.kind === 'code' ? undefined : sanitizeConversationKb(c.kb);
  return {
    id: c.id,
    title: typeof c.title === 'string' && c.title.trim() ? c.title : NEW_CHAT_TITLE,
    createdAt: typeof c.createdAt === 'number' ? c.createdAt : t,
    updatedAt: typeof c.updatedAt === 'number' ? c.updatedAt : t,
    messages,
    pinned: c.pinned === true,
    titleSource: c.titleSource === 'ai' || c.titleSource === 'user' ? c.titleSource : 'auto',
    kind: c.kind === 'code' ? 'code' : 'chat',
    ...(c.kind === 'code' ? { project: sanitizeProject(c.project) } : {}),
    ...(kb ? { kb } : {}),
  };
}

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : undefined);

/** v3 message fields from untrusted JSON: shape-check, cap, drop screenshots and stale approvals. */
function sanitizeV3Fields(msg: ChatMessage): void {
  const m = msg as unknown as Record<string, unknown>;
  const approvals = Array.isArray(m.approvals) ? m.approvals : [];
  msg.approvals = approvals
    .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object' && typeof (a as { id?: unknown }).id === 'string')
    .slice(0, 10)
    .map((a) => {
      const status = a.status === 'approved' || a.status === 'declined' ? a.status : 'expired';
      return {
        id: str(a.id, 80)!,
        toolName: str(a.toolName, 64) ?? 'tool',
        title: str(a.title, 200) ?? 'Action',
        detail: str(a.detail, 2000) ?? '',
        risk: a.risk === 'high' || a.risk === 'medium' ? a.risk : 'low',
        // Tokens expire after 10 minutes; a reloaded pending card can no longer resume.
        approvalToken: '',
        status,
      };
    });
  if (!msg.approvals.length) delete msg.approvals;
  const runs = Array.isArray(m.agentRuns) ? m.agentRuns : [];
  msg.agentRuns = runs
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string')
    .slice(0, 20)
    .map((r) => ({
      id: str(r.id, 80)!,
      name: r.name === 'computer' || r.name === 'code' ? r.name : 'browser',
      task: str(r.task, 300),
      status: 'done',
      summary: str(r.summary, 2000),
      startedAt: typeof r.startedAt === 'number' ? r.startedAt : now(),
      endedAt: typeof r.endedAt === 'number' ? r.endedAt : undefined,
    }));
  if (!msg.agentRuns.length) delete msg.agentRuns;
  msg.sandboxId = typeof m.sandboxId === 'string' && /^[a-z0-9]{8,40}$/.test(m.sandboxId) ? m.sandboxId : undefined;
  if (!msg.sandboxId) delete msg.sandboxId;
  const logs = Array.isArray(m.logs) ? m.logs : [];
  msg.logs = logs
    .filter((l): l is { stream: unknown; v: unknown } => !!l && typeof l === 'object')
    .slice(-200)
    .map((l) => ({ stream: l.stream === 'stderr' ? ('stderr' as const) : ('stdout' as const), v: str(l.v, 4096) ?? '' }));
  if (!msg.logs.length) delete msg.logs;
}

function sanitizeProject(raw: unknown): CodeProject {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Partial<CodeProject>;
  const files: Record<string, string> = {};
  if (p.files && typeof p.files === 'object') {
    for (const [k, v] of Object.entries(p.files).slice(0, 200)) {
      if (typeof v === 'string' && /^[\w.\-/@]{1,160}$/.test(k) && !k.includes('..')) files[k] = v;
    }
  }
  const ref = (v: unknown) => {
    const r = v as { id?: unknown; token?: unknown } | undefined;
    return r && typeof r.id === 'string' && /^[a-z0-9]{8,40}$/.test(r.id) && typeof r.token === 'string' && /^[A-Za-z0-9_-]{20,128}$/.test(r.token)
      ? { id: r.id, token: r.token }
      : undefined;
  };
  const sandbox = ref(p.sandbox);
  const device = ref(p.device);
  const a = p.apk as Partial<NonNullable<CodeProject['apk']>> | undefined;
  const apk =
    a && typeof a.url === 'string' && /^https:\/\/[a-z0-9.-]+\.e2b\.app\/files\?/.test(a.url) && a.url.length < 4000 && typeof a.expiresAt === 'number'
      ? { url: a.url, name: typeof a.name === 'string' ? a.name.slice(0, 80) : 'app-debug.apk', bytes: typeof a.bytes === 'number' ? a.bytes : undefined, expiresAt: a.expiresAt }
      : undefined;
  return {
    files,
    activeFile: typeof p.activeFile === 'string' && files[p.activeFile] !== undefined ? p.activeFile : Object.keys(files)[0],
    version: typeof p.version === 'number' ? p.version : 0,
    engine: p.engine === 'vite' || p.engine === 'android' ? p.engine : 'html',
    ...(sandbox ? { sandbox } : {}),
    ...(device ? { device } : {}),
    ...(apk ? { apk } : {}),
  };
}

/* ------------------------------------------------------------------ KB */

/** Conversation KB scope from untrusted JSON: up to 20 collection ids, lookup/deep profile. */
export function sanitizeConversationKb(raw: unknown): Conversation['kb'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const k = raw as { collectionIds?: unknown; profile?: unknown };
  const ids = Array.isArray(k.collectionIds)
    ? [...new Set(k.collectionIds.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 80))].slice(0, 20)
    : [];
  if (!ids.length) return undefined;
  return { collectionIds: ids, ...(k.profile === 'deep' ? { profile: 'deep' as const } : { profile: 'lookup' as const }) };
}

/** Caps for the KB run view stored on a message (localStorage is small; the run log keeps full data). */
export const KB_PERSIST_CAPS = {
  spans: 300,
  decisions: 100,
  cells: 60,
  primitives: 300,
  citations: 100,
  evidence: 200,
  egress: 200,
  code: 2_000,
  stdout: 1_000,
  quote: 600,
  text: 300,
} as const;

const arr = <T,>(v: unknown, n: number): T[] =>
  Array.isArray(v) ? (v.filter((x) => !!x && typeof x === 'object') as T[]).slice(-n) : [];
const capStr = (v: unknown, n: number): string | undefined =>
  typeof v === 'string' ? (v.length > n ? v.slice(0, n) + '…' : v) : undefined;

/**
 * Validate and shrink a KB run view for persistence: lists are capped, code
 * cells keep at most 2,000 characters of code and 1,000 of stdout, quotes 600.
 * A run that was still going when the page closed is marked aborted.
 */
export function sanitizeKbView(raw: unknown): KbRunView | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const v = raw as Partial<KbRunView>;
  if (typeof v.runId !== 'string') return undefined;
  const C = KB_PERSIST_CAPS;
  const live = !['done', 'aborted', 'failed'].includes(String(v.state));
  const view: KbRunView = {
    runId: v.runId.slice(0, 80),
    question: capStr(v.question, 2_000) ?? '',
    state: live ? 'aborted' : (v.state as KbRunView['state']),
    ...(typeof v.provider === 'string' ? { provider: v.provider } : {}),
    ...(typeof v.model === 'string' ? { model: v.model.slice(0, 80) } : {}),
    spans: arr<KbRunView['spans'][number]>(v.spans, C.spans).map((s) => ({
      ...s,
      label: capStr(s.label, C.text) ?? '',
      detail: capStr(s.detail, C.text),
      status: live && s.status === 'running' ? 'error' : s.status,
    })),
    decisions: arr<KbRunView['decisions'][number]>(v.decisions, C.decisions).map((d) => ({
      ...d,
      choice: capStr(d.choice, C.text) ?? '',
      reason: capStr(d.reason, C.text),
    })),
    cells: arr<KbRunView['cells'][number]>(v.cells, C.cells).map((c) => ({
      ...c,
      code: capStr(c.code, C.code) ?? '',
      stdout: capStr(c.stdout, C.stdout),
      error: capStr(c.error, C.stdout),
      status: live && c.status === 'running' ? 'error' : c.status,
    })),
    primitives: arr<KbRunView['primitives'][number]>(v.primitives, C.primitives).map((p) => ({
      ...p,
      args: capStr(p.args, C.text) ?? '',
      summary: capStr(p.summary, C.text),
      status: live && p.status === 'running' ? 'error' : p.status,
    })),
    citations: arr<KbRunView['citations'][number]>(v.citations, C.citations)
      .filter((c) => typeof c.n === 'number' && typeof c.docId === 'string')
      .map((c) => ({ ...c, quote: capStr(c.quote, C.quote) ?? '', bboxes: Array.isArray(c.bboxes) ? c.bboxes.slice(0, 20) : undefined })),
    evidence: arr<KbRunView['evidence'][number]>(v.evidence, C.evidence).map((e) => ({
      ...e,
      quote: capStr(e.quote, C.quote) ?? '',
      claim: capStr(e.claim, C.text),
    })),
    egress: arr<KbRunView['egress'][number]>(v.egress, C.egress).map((e) => ({
      ...e,
      purpose: capStr(e.purpose, 120) ?? '',
      docIds: Array.isArray(e.docIds) ? e.docIds.slice(0, 50) : [],
    })),
    ...(v.usage && typeof v.usage === 'object' ? { usage: v.usage } : {}),
    ...(v.budgets && typeof v.budgets === 'object' ? { budgets: v.budgets } : {}),
    ...(typeof v.status === 'string' ? { status: v.status } : live ? { status: 'partial' as const } : {}),
    ...(typeof v.stoppedBy === 'string' ? { stoppedBy: v.stoppedBy } : live ? { stoppedBy: 'user-abort' as const } : {}),
    ...(Array.isArray(v.unanswered) ? { unanswered: v.unanswered.filter((x) => typeof x === 'string').slice(0, 20).map((x) => x.slice(0, C.text)) } : {}),
    ...(typeof v.error === 'string' ? { error: v.error.slice(0, 2_000) } : {}),
    startedAt: typeof v.startedAt === 'number' ? v.startedAt : now(),
    ...(typeof v.finishedAt === 'number' ? { finishedAt: v.finishedAt } : {}),
  };
  // A pending approval cannot be answered after a reload: its promise is gone.
  return view;
}

const kbCapCache = new WeakMap<KbRunView, KbRunView | undefined>();

/** Conversations with every message's KB run view capped (persisted copy only; memory keeps the full view). */
export function capKbForPersist(conversations: Record<string, Conversation>): Record<string, Conversation> {
  let out: Record<string, Conversation> | null = null;
  for (const [id, c] of Object.entries(conversations)) {
    if (!c.messages.some((m) => m.kb)) continue;
    out ??= { ...conversations };
    out[id] = {
      ...c,
      messages: c.messages.map((m) => {
        if (!m.kb) return m;
        if (!kbCapCache.has(m.kb)) kbCapCache.set(m.kb, sanitizeKbView(m.kb));
        const kb = kbCapCache.get(m.kb);
        const copy = { ...m };
        if (kb) copy.kb = kb;
        else delete copy.kb;
        return copy;
      }),
    };
  }
  return out ?? conversations;
}

/** Conversations sorted for the sidebar: pinned first, then most recent. */
export function sortConversations(list: Conversation[]): Conversation[] {
  return list.slice().sort((a, b) => {
    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
}
