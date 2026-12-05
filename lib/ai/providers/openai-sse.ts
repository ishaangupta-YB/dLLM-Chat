// OpenAI chat-completions wire format → ModelDelta. Shared by the Mercury and
// the OpenAI-compatible (Cloudflare) adapters, so both providers present the
// same normalised stream to the rest of the app.
//
// Behaviour carried over unchanged from the old inline parser in runAgent:
//   - content appends (text), or replaces the whole canvas (frame) when the
//     caller asked for diffusion; progress comes from diffusion_meta at the
//     chunk or choice level;
//   - tool-call fragments concatenate by index; a NEW id at a known index
//     starts a new call (Mercury can reuse index 0 for parallel calls), and a
//     fragment without an index starts a new call;
//   - `error` chunks become error deltas and the stream continues;
//   - finish_reason is reported as-is: callers must detect tool calls by
//     presence, not by finish_reason (Mercury reports "stop" for forced calls).
// New: `reasoning_content` / `reasoning` (gpt-oss, GLM) are dropped so hidden
// reasoning never leaks into the answer text.
import { createSseParser } from '@/lib/sse';
import type { MessageUsage } from '@/lib/types';
import type { CompletionResult, ModelDelta, ToolCall } from '../types';

interface WireToolCallDelta {
  index?: number;
  id?: string | null;
  function?: { name?: string | null; arguments?: string | null };
}

interface WireUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
  completion_tokens_details?: { reasoning_tokens?: number } | null;
}

export interface WireChunk {
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: WireToolCallDelta[] | null;
    };
    finish_reason?: string | null;
    diffusion_meta?: { diffusion_progress?: number };
  }[];
  diffusion_meta?: { diffusion_progress?: number };
  usage?: WireUsage | null;
  server_timing?: { server_latency_ms?: number };
  warning?: string | null;
  error?: unknown;
}

function errorText(err: unknown): string {
  if (typeof err === 'string') return err;
  const m = (err as { message?: unknown })?.message;
  return typeof m === 'string' ? m : 'The model returned an error.';
}

export function toUsage(u: WireUsage | null | undefined, serverLatencyMs?: number): MessageUsage {
  return {
    promptTokens: u?.prompt_tokens ?? 0,
    completionTokens: u?.completion_tokens ?? 0,
    reasoningTokens: u?.completion_tokens_details?.reasoning_tokens ?? 0,
    cachedTokens: u?.prompt_tokens_details?.cached_tokens ?? 0,
    serverLatencyMs: serverLatencyMs ?? 0,
  };
}

export interface ChunkMapperOptions {
  /** Emit content as whole-canvas frames instead of appended text. */
  diffusing: boolean;
}

/**
 * Stateful chunk → deltas mapper. Re-numbers tool-call indices so consumers
 * can simply concatenate fragments by `index` (see the quirk above).
 */
export function createChunkMapper(opts: ChunkMapperOptions) {
  // upstream index → { our index, id }
  const slots = new Map<number, { index: number; id?: string }>();
  let nextIndex = 0;

  return function map(chunk: WireChunk): ModelDelta[] {
    const out: ModelDelta[] = [];
    if (chunk.error) {
      out.push({ type: 'error', message: errorText(chunk.error) });
      return out;
    }
    if (typeof chunk.warning === 'string' && chunk.warning) out.push({ type: 'warning', message: chunk.warning });
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta;
      const content = delta?.content;
      if (typeof content === 'string' && content !== '') {
        if (opts.diffusing) {
          const p = Number(chunk.diffusion_meta?.diffusion_progress ?? choice.diffusion_meta?.diffusion_progress ?? 0);
          out.push({ type: 'frame', v: content, p: Number.isFinite(p) ? p : 0 });
        } else {
          out.push({ type: 'text', v: content });
        }
      }
      for (const tc of delta?.tool_calls ?? []) {
        const upstream = typeof tc.index === 'number' ? tc.index : undefined;
        let slot = upstream === undefined ? undefined : slots.get(upstream);
        const id = tc.id || undefined;
        if (!slot || (id && slot.id && id !== slot.id)) {
          slot = { index: nextIndex++, id };
          if (upstream !== undefined) slots.set(upstream, slot);
        } else if (id && !slot.id) {
          slot.id = id;
        }
        const d: Extract<ModelDelta, { type: 'tool_call' }> = { type: 'tool_call', index: slot.index };
        if (id) d.id = id;
        if (tc.function?.name) d.name = tc.function.name;
        if (tc.function?.arguments) d.args = tc.function.arguments;
        out.push(d);
      }
      if (choice.finish_reason) out.push({ type: 'finish', reason: choice.finish_reason });
    }
    if (chunk.usage) out.push({ type: 'usage', usage: toUsage(chunk.usage, chunk.server_timing?.server_latency_ms) });
    return out;
  };
}

/**
 * Parse an OpenAI-format SSE body into deltas. Handles events split across
 * reads (diffusion frames exceed 4 KB) via the shared incremental parser.
 */
export async function* parseOpenAiStream(body: ReadableStream<Uint8Array>, opts: ChunkMapperOptions): AsyncGenerator<ModelDelta> {
  const map = createChunkMapper(opts);
  const queue: ModelDelta[] = [];
  const parser = createSseParser((data) => {
    if (data === '[DONE]') return;
    let chunk: WireChunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk && typeof chunk === 'object') queue.push(...map(chunk));
  });
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
      while (queue.length) yield queue.shift()!;
    }
    parser.push(decoder.decode());
    parser.end();
    while (queue.length) yield queue.shift()!;
  } finally {
    // Cancel (not just release) so an early consumer exit closes the upstream connection.
    await reader.cancel().catch(() => {});
  }
}

interface WireCompletion {
  choices?: {
    message?: {
      content?: string | null;
      tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] | null;
    };
    finish_reason?: string | null;
  }[];
  usage?: WireUsage | null;
  server_timing?: { server_latency_ms?: number };
  warning?: string | null;
  /** Cloudflare v4 envelope / native Workers AI shapes. */
  result?: unknown;
}

/**
 * Parse a non-streamed chat.completion. Final tool calls are keyed by id, not
 * index (Mercury returns index 0 for every parallel call when not streaming).
 * Also accepts the Cloudflare `{ result: ... }` envelope and the native
 * Workers AI `{ response }` shape, defensively.
 */
export function parseCompletion(json: unknown): CompletionResult & { warning?: string } {
  let data = (json ?? {}) as WireCompletion;
  if (!data.choices && data.result && typeof data.result === 'object') data = data.result as WireCompletion;
  const native = (data as { response?: unknown }).response;
  const choice = data.choices?.[0];
  const text = typeof choice?.message?.content === 'string' ? choice.message.content : typeof native === 'string' ? native : '';
  const seen = new Set<string>();
  const toolCalls: ToolCall[] = [];
  (choice?.message?.tool_calls ?? []).forEach((tc, i) => {
    const name = tc.function?.name;
    if (!name) return;
    let id = tc.id || `call_${i}`;
    while (seen.has(id)) id = `${id}_${i}`;
    seen.add(id);
    const args = tc.function?.arguments;
    toolCalls.push({ id, name, args: typeof args === 'string' ? args : args ? JSON.stringify(args) : '{}' });
  });
  return {
    text,
    toolCalls,
    usage: toUsage(data.usage, data.server_timing?.server_latency_ms),
    finishReason: choice?.finish_reason ?? null,
    ...(typeof data.warning === 'string' && data.warning ? { warning: data.warning } : {}),
  };
}

/** Replay a completed result as deltas (used when a provider cannot stream a request). */
export function* completionToDeltas(r: CompletionResult & { warning?: string }): Generator<ModelDelta> {
  if (r.warning) yield { type: 'warning', message: r.warning };
  if (r.text) yield { type: 'text', v: r.text };
  for (const [index, c] of r.toolCalls.entries()) yield { type: 'tool_call', index, id: c.id, name: c.name, args: c.args };
  yield { type: 'finish', reason: r.finishReason };
  yield { type: 'usage', usage: r.usage };
}
