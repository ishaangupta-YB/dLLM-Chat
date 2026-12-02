import 'server-only';
import type { ApprovalRisk, ChatStreamEvent } from '@/lib/chat/protocol';
import type { SourceRef } from '@/lib/types';

/** JSON Schema object for tool parameters (OpenAI function-calling subset). */
export type JsonSchema = {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [k: string]: unknown;
};

export interface ToolContext {
  /** Aborted when the client disconnects or the tool times out. */
  signal: AbortSignal;
  /** Emit extra protocol events (e.g. coding agent `file` events). */
  emit: (e: ChatStreamEvent) => void;
  /**
   * v3: stop the agent loop after the current step (no further model call).
   * Used by subagent tools whose own run paused for an approval.
   */
  pause: () => void;
  /** v3: approval signing context for nested runs (undefined when approvals are off). */
  approvals?: ApprovalContext;
}

/** v3: what a tool asks the user before it runs. */
export interface ApprovalRequest {
  title: string;
  detail: string;
  risk: ApprovalRisk;
  /** data:image/... URL (<= 200 KB). */
  screenshot?: string;
  /** Sandbox the action targets. */
  sandboxId?: string;
}

/** v3: decision of a tool's approval policy for one call. */
export type ApprovalDecision =
  | null
  | { kind: 'approve'; request: ApprovalRequest }
  /** Never allowed for the agent; message goes back to the model and the UI. */
  | { kind: 'block'; message: string };

/** v3: signs approval tokens for the current owner/conversation. */
export interface ApprovalContext {
  sign: (tool: string, args: string, request: ApprovalRequest) => string;
}

export interface ToolResult {
  /** What the model sees. Truncated by the runtime to MAX_TOOL_RESULT_CHARS. */
  content: string;
  /** Short preview shown in the UI (defaults to a truncated `content`). */
  display?: string;
  sources?: SourceRef[];
}

export interface AgentTool {
  /** ^[a-zA-Z0-9_-]{1,64}$ (OpenAI function name rules). */
  name: string;
  description: string;
  parameters: JsonSchema;
  /** 'builtin' or 'mcp:<serverId>' (shown in the UI). */
  source?: string;
  /** Human label for the UI, e.g. "Searching the web for “x”". */
  label?: (args: Record<string, unknown>) => string;
  /** Per-tool timeout (ms). Default 25s. */
  timeoutMs?: number;
  /**
   * Changes state (files, processes, a shared browser) or depends on earlier
   * changes. When the model asks for several tools in one turn, read-only tools
   * run in parallel; a sequential tool waits for every call before it and
   * blocks the calls after it, so the model's order is kept.
   */
  sequential?: boolean;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
  /**
   * v3: approval policy, enforced in code by the runtime (plan.md 6.4).
   * Return null to run, approve to pause the run for the user, block to refuse.
   */
  approval?: (args: Record<string, unknown>) => ApprovalDecision | Promise<ApprovalDecision>;
}

/** Upstream chat message (OpenAI format) used inside the agent loop. */
export type AgentMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };
