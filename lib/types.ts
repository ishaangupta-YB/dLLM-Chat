// Shared domain types. Safe to import from both client and server code.

export type ChatModelId =
  | 'mercury-3'
  | 'mercury-2.5'
  | 'mercury-2'
  // Cloudflare Workers AI (lib/ai/registry.ts). WS-A widened this for the provider layer.
  | '@cf/openai/gpt-oss-120b'
  | '@cf/openai/gpt-oss-20b'
  | '@cf/zai-org/glm-5.3'
  | '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

/** How the response is rendered while it arrives. */
export type ResponseMode = 'streaming' | 'diffusing';

export type ReasoningEffort = 'instant' | 'low' | 'medium' | 'high';

export type Role = 'user' | 'assistant';

/** Top-level experience: normal chat, or the Lovable-style coding agent. */
export type AppMode = 'chat' | 'code';

/** A text file attached to a user message (text extracted client-side). */
export interface Attachment {
  id: string;
  name: string;
  mime: string;
  /** Original file size in bytes. */
  size: number;
  /** Extracted text sent to the model (capped, see lib/attachments). */
  text: string;
  /** true when text was cut to fit the budget. */
  truncated?: boolean;
}

/** A tool invocation made by the agent while answering. */
export interface ToolCallRecord {
  id: string;
  /** Tool function name as sent to the model, e.g. web_search or mcp__deepwiki__ask_question. */
  name: string;
  /** Human label, e.g. "Searching the web". */
  label?: string;
  /** Where the tool lives: 'builtin' or 'mcp:<serverId>'. */
  source?: string;
  /** JSON string of arguments. */
  args: string;
  status: 'running' | 'done' | 'error';
  /** Truncated result preview for display (the model saw the full result). */
  result?: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
}

export interface SourceRef {
  title: string;
  url: string;
  snippet?: string;
}

/** Files of a coding-agent project. Paths are relative, e.g. "index.html". */
export interface CodeProject {
  files: Record<string, string>;
  activeFile?: string;
  /** Monotonic counter bumped whenever the agent or the user changes files. */
  version: number;
  /** 'html' (in-browser preview, default), 'vite' (E2B sandbox, React + Vite) or 'android' (Kotlin + Compose). */
  engine?: 'html' | 'vite' | 'android';
  /** The project's build sandbox: Vite dev box or Android Gradle builder (persisted to resume after reload). */
  sandbox?: { id: string; token: string };
  /** Android: the device sandbox (killed when idle; the live view URL is never persisted). */
  device?: { id: string; token: string };
  /** Android: last debug APK (signed download URL, expires). */
  apk?: { url: string; name: string; bytes?: number; expiresAt: number };
}

export interface MessageUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  serverLatencyMs?: number;
}

export interface ChatMessage {
  id: string;
  role: Role;
  content: string;
  createdAt: number;
  /** Model that produced an assistant message. */
  model?: ChatModelId;
  mode?: ResponseMode;
  /** true while tokens are still arriving. Never persisted as true. */
  pending?: boolean;
  error?: string;
  finishReason?: string | null;
  usage?: MessageUsage;
  /** Wall-clock ms from request start to the last frame. */
  durationMs?: number;
  /** Message was produced in a voice turn. */
  voice?: boolean;
  /** User messages: attached files. */
  attachments?: Attachment[];
  /** Assistant messages: tools called while producing this reply, in order. */
  toolCalls?: ToolCallRecord[];
  /** Assistant messages: web sources cited. */
  sources?: SourceRef[];
  /** Coding agent: paths written in this turn. */
  filesChanged?: string[];
  /** v3: approvals requested in this reply (the run stopped at the last one). */
  approvals?: PendingApproval[];
  /** v3: subagent runs (browser, computer, code) in this reply. */
  agentRuns?: AgentRunRecord[];
  /** v3: sandbox this reply used (id/kind only; tokens live in the sandbox store). */
  sandboxId?: string;
  /** v3: Code mode command / dev-server output of this turn (capped). */
  logs?: { stream: 'stdout' | 'stderr'; v: string }[];
  /** KB agent run behind this reply (trace, citations, budgets). See lib/kb/contracts.ts. */
  kb?: import('@/lib/kb/contracts').KbRunView;
}

/** v3: an approval card. Persisted without the screenshot. */
export interface PendingApproval {
  id: string;
  toolName: string;
  title: string;
  detail: string;
  risk: 'low' | 'medium' | 'high';
  screenshot?: string;
  /** Signed token echoed back on resume. Expires after 10 minutes. */
  approvalToken: string;
  status: 'pending' | 'approved' | 'declined' | 'expired';
}

/** v3: one subagent run shown as a block in the message. */
export interface AgentRunRecord {
  id: string;
  name: 'browser' | 'computer' | 'code';
  task?: string;
  status: 'running' | 'done';
  summary?: string;
  startedAt: number;
  endedAt?: number;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  pinned?: boolean;
  /** 'auto' = derived from the first prompt (placeholder), 'ai' = generated, 'user' = renamed. */
  titleSource?: 'auto' | 'ai' | 'user';
  /** Which experience the conversation belongs to. Defaults to 'chat'. */
  kind?: AppMode;
  /** Coding-agent conversations only. */
  project?: CodeProject;
  /** Knowledge-base scope: answers come from these collections (browser-side KB agent). */
  kb?: { collectionIds: string[]; profile?: 'lookup' | 'deep' };
}

/** User-added remote MCP server (Streamable HTTP or SSE). */
export interface CustomMcpServer {
  id: string;
  name: string;
  url: string;
  /** Optional auth header value sent as Authorization (stored only in this browser). */
  authHeader?: string;
  enabled: boolean;
}

export interface ToolSettings {
  /** Master switch for agent tools in chat. */
  enabled: boolean;
  webSearch: boolean;
  /** Built-in helpers: current time, calculator, fetch URL. */
  utilities: boolean;
  /** Curated MCP servers by id -> enabled. */
  mcp: Record<string, boolean>;
  customMcp: CustomMcpServer[];
  /** v3: let the chat agent use a real browser (E2B desktop sandbox). */
  browser?: boolean;
  /** v3: let the chat agent use the full desktop (vision computer use, needs an Anthropic key). */
  desktop?: boolean;
}

/** Bring-your-own keys. Stored only in this browser, sent per request, never persisted server-side. */
export interface ByokKeys {
  tavily?: string;
  elevenlabs?: string;
  vapi?: string;
  /** v3: E2B key (sandboxes billed to the user). */
  e2b?: string;
  /** v3: access code for the owner's E2B key (SANDBOX_ACCESS_CODE). */
  sandboxAccess?: string;
  /** v3: Anthropic key for vision computer use. */
  anthropic?: string;
}

export interface ChatSettings {
  model: ChatModelId;
  mode: ResponseMode;
  reasoningEffort: ReasoningEffort;
  /** FIM ghost-text autocomplete in the code canvas. */
  fimEnabled: boolean;
  /** Speak assistant replies aloud in voice mode. */
  voiceAutoSpeak: boolean;
  appMode: AppMode;
  tools: ToolSettings;
  /** Generate a chat title with the model after the first reply. */
  aiTitles: boolean;
  /** Voice engine: browser Web Speech, or ElevenLabs (needs a key). */
  voiceEngine: 'browser' | 'elevenlabs';
  /** Agent preset id (cookbook agents): 'general' | 'research' | 'clinic' | 'sql'. */
  agentPreset: string;
}

/** Body accepted by POST /api/chat. */
export interface ChatRequestBody {
  messages: { role: Role; content: string }[];
  model: ChatModelId;
  mode: ResponseMode;
  reasoningEffort: ReasoningEffort;
  /** Voice turn: low latency, spoken-style answers. */
  voice?: boolean;
  /** Agent tools to enable for this request. Omitted = no tools. */
  tools?: ToolRequestConfig;
  /** v3: conversation id (approval binding, sandbox metadata). */
  conversationId?: string;
  /** v3: resume after an approval card. */
  resume?: ResumeRequest;
  /** v3: sandboxes this conversation already owns. */
  sandboxes?: { desktop?: { id: string; token: string }; code?: { id: string; token: string } };
}

/** v3: echo of approval tokens with the user's decision. */
export interface ResumeRequest {
  approvals: { token: string; approved: boolean }[];
}

/** Tools requested for one /api/chat or /api/code call. */
export interface ToolRequestConfig {
  /** Agent preset id; presets add their own tools and system prompt. */
  preset?: string;
  /** Conversation id, so stateful demo tools (clinic preset) persist across turns. */
  sessionId?: string;
  webSearch?: boolean;
  utilities?: boolean;
  /** Curated server ids (resolved server-side) */
  mcp?: string[];
  /** User-added servers (validated server-side against SSRF) */
  customMcp?: { id: string; name: string; url: string; authHeader?: string }[];
  /** BYOK keys needed by the enabled tools. */
  keys?: Pick<ByokKeys, 'tavily' | 'anthropic'>;
  /** v3: computer tools: browser (accessibility snapshots, any text model) and desktop (vision). */
  browser?: boolean;
  desktop?: boolean;
}

/** Body accepted by POST /api/code (coding agent). */
export interface CodeRequestBody {
  messages: { role: Role; content: string }[];
  model: ChatModelId;
  reasoningEffort: ReasoningEffort;
  /** Current project files sent as context. */
  files: Record<string, string>;
  tools?: ToolRequestConfig;
  /** v3: 'vite' runs the agent against the project's E2B sandbox. */
  engine?: 'html' | 'vite';
  conversationId?: string;
  resume?: ResumeRequest;
  sandboxes?: { code?: { id: string; token: string } };
}

/** Body accepted by POST /api/title. */
export interface TitleRequestBody {
  user: string;
  assistant: string;
}

/** Body accepted by POST /api/fim. */
export interface FimRequestBody {
  prompt: string;
  suffix: string;
  language?: string;
  maxTokens?: number;
  /** Upstream stop sequences, e.g. ["\n"] for single-line inline completions. */
  stop?: string[];
}

export interface FimResponseBody {
  text: string;
  latencyMs?: number;
}

/** Uniform error body returned by every API route. */
export interface ApiErrorBody {
  error: { message: string; code: string; status: number };
}
