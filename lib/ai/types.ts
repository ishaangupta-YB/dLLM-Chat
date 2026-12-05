// Provider-agnostic model layer (KB plan Phase 0). Everything that talks to a
// model goes through a ModelProvider; decisions go through a DecisionProvider.
// Mercury (diffusion LLM, Inception) is the primary provider; Cloudflare
// Workers AI (OpenAI-compatible) is the fallback that survives the Mercury API
// shutdown on 2026-12-28. Isomorphic: no server-only imports here.
import type { MessageUsage, ReasoningEffort } from '@/lib/types';

export type ProviderId = 'mercury' | 'cloudflare';

/** OpenAI chat-completions wire message (the subset both providers accept). */
export type WireMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface WireTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown>; strict?: boolean };
}

export type ResponseFormat =
  | { type: 'json_schema'; json_schema: { name: string; schema: Record<string, unknown>; strict?: boolean } }
  | { type: 'json_object' };

export interface ChatRequest {
  /** Provider model id, e.g. 'mercury-3' or '@cf/openai/gpt-oss-120b'. */
  model: string;
  messages: WireMessage[];
  tools?: WireTool[];
  toolChoice?: 'auto' | 'none' | 'required';
  responseFormat?: ResponseFormat;
  /** Mapped per provider (Mercury: instant|low|medium|high; gpt-oss: low|medium|high). */
  effort?: ReasoningEffort;
  maxCompletionTokens?: number;
  temperature?: number;
  /** Mercury only: stream whole-canvas diffusion frames. Ignored by providers without diffusion. */
  diffusing?: boolean;
  signal?: AbortSignal;
}

/** One streamed increment, already normalised from the provider's SSE. */
export type ModelDelta =
  | { type: 'text'; v: string }
  /** Whole-canvas replacement (diffusion). p = 1 on the final clean frame. */
  | { type: 'frame'; v: string; p: number }
  /** Tool-call fragment; fragments with the same index concatenate. */
  | { type: 'tool_call'; index: number; id?: string; name?: string; args?: string }
  | { type: 'usage'; usage: MessageUsage }
  | { type: 'finish'; reason: string | null }
  | { type: 'warning'; message: string }
  | { type: 'error'; message: string };

export interface ToolCall {
  id: string;
  name: string;
  /** JSON string. */
  args: string;
}

export interface CompletionResult {
  text: string;
  toolCalls: ToolCall[];
  usage: MessageUsage;
  finishReason: string | null;
}

export interface ModelCapabilities {
  provider: ProviderId;
  diffusion: boolean;
  /** Inception /v1/decisions available. */
  decide: boolean;
  tools: boolean;
  /** response_format json_schema honoured. */
  jsonSchema: boolean;
  /** json_schema works together with stream: true. */
  jsonSchemaStreaming: boolean;
  efforts: readonly ReasoningEffort[];
  contextWindow: number;
  maxOutputTokens: number;
  /** USD per million tokens, for the cost meter. */
  priceIn: number;
  priceOut: number;
}

export interface ModelProvider {
  readonly id: ProviderId;
  /** true when the provider's credentials are configured. */
  available(): boolean;
  streamChat(req: ChatRequest): AsyncIterable<ModelDelta>;
  /** Non-streamed convenience built on streamChat or a non-streamed call. */
  complete(req: ChatRequest): Promise<CompletionResult>;
}

// ---- Decisions ----------------------------------------------------------

export type DecisionQuestion =
  | { id: string; type: 'noul'; question: string }
  | { id: string; type: 'choice'; question: string; options: string[] }
  | { id: string; type: 'score'; question: string; levels?: number }
  | { id: string; type: 'extract'; question: string };

export type DecisionAnswer =
  /** p = probability of "yes". */
  | { id: string; type: 'noul'; p: number }
  | { id: string; type: 'choice'; choice: string; p: number; probs?: Record<string, number> }
  | { id: string; type: 'score'; score: number; p?: number }
  /** Offsets are UTF-16 code units into DecisionRequest.state. */
  | { id: string; type: 'extract'; spans: { start: number; end: number; text: string }[]; notStatedP?: number };

export type DecisionEngine = 'decide' | 'chat-json' | 'local';

export interface DecisionRequest {
  /** Shared context the questions are asked about (encoded once). */
  state: string;
  questions: DecisionQuestion[];
  signal?: AbortSignal;
}

export interface DecisionResult {
  engine: DecisionEngine;
  answers: DecisionAnswer[];
  usage?: MessageUsage;
  ms: number;
}

export interface DecisionProvider {
  readonly engine: DecisionEngine;
  ask(req: DecisionRequest): Promise<DecisionResult>;
}
