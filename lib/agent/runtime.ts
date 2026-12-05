import 'server-only';

// Server-side agent loop (OpenAI-compatible tool calling).
//
//   step 1..maxSteps:
//     streamModelStep (lib/ai/model-client.ts)  ->  text / diffusion frames to the client
//     if the model asked for tools: run them (in parallel), append results, repeat
//     else: done
//
// Without tools this is a single streamed call, so /api/chat always uses it.
// The provider layer owns the wire format, retries and failover; once a step
// fails over, the remaining steps stay on the provider that answered.
import type { ChatStreamEvent } from '@/lib/chat/protocol';
import { fromLegacyRequest, streamModelStep } from '@/lib/ai/model-client';
import type { ModelDelta, ProviderId, WireTool } from '@/lib/ai/types';
import type { MessageUsage, SourceRef } from '@/lib/types';
import type { AgentMessage, AgentTool, ApprovalContext } from './types';

export const MAX_TOOL_RESULT_CHARS = 12_000;
const DISPLAY_CHARS = 1_200;
const DEFAULT_TOOL_TIMEOUT_MS = 25_000;

export interface RunAgentOptions {
  /** Upstream request fields except messages/tools/stream (model, reasoning_effort, ...). */
  request: Record<string, unknown>;
  messages: AgentMessage[];
  tools?: AgentTool[];
  /** Max model calls. The last one is forced to answer without tools. */
  maxSteps?: number;
  diffusing?: boolean;
  emit: (e: ChatStreamEvent) => void;
  signal: AbortSignal;
  /**
   * v3: when set, tools with an `approval` policy may pause the run. Without
   * it, any tool that asks for approval is refused (fail closed).
   */
  approvals?: ApprovalContext;
  /**
   * v3: actions the user already approved or declined (verified by the
   * route). Executed before the first model call; outcomes are appended to
   * the last user message so the model can continue.
   */
  preApproved?: PreApprovedAction[];
  /**
   * v3: rewrite the history before each model call (prepareStep). Used by the
   * browser subagent to keep only the latest page snapshot. Must not drop the
   * system message or break assistant/tool pairing.
   */
  prepareMessages?: (messages: AgentMessage[], step: number) => AgentMessage[];
  /** v3: emit finish/usage at the end (default true; subagents pass false). */
  emitFinish?: boolean;
  /**
   * Epoch ms. No new model step starts after it; the run finishes with reason
   * "continue" so the client can send a follow-up request (serverless limits).
   */
  deadline?: number;
}

export interface PreApprovedAction {
  tool: AgentTool;
  args: Record<string, unknown>;
  approved: boolean;
  title: string;
}

export interface RunAgentResult {
  /** Text of the final model step (subagent summaries). */
  text: string;
  /** true when the run stopped to wait for an approval. */
  paused: boolean;
  usage: MessageUsage;
  sources: SourceRef[];
  /** The deadline stopped the run between steps. */
  outOfTime: boolean;
}

/** A complete tool call from one model step (same shape as lib/ai ToolCall). */
export interface StreamedCall {
  id: string;
  name: string;
  args: string;
}

function addInto(total: MessageUsage, u: MessageUsage): void {
  total.promptTokens += u.promptTokens;
  total.completionTokens += u.completionTokens;
  total.reasoningTokens = (total.reasoningTokens ?? 0) + (u.reasoningTokens ?? 0);
  total.cachedTokens = (total.cachedTokens ?? 0) + (u.cachedTokens ?? 0);
  total.serverLatencyMs = (total.serverLatencyMs ?? 0) + (u.serverLatencyMs ?? 0);
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + `\n…[truncated ${s.length - n} chars]` : s;
}

/** Run the agent loop, emitting protocol events. Resolves when finished. */
export async function runAgent(opts: RunAgentOptions): Promise<RunAgentResult> {
  const { emit, signal, diffusing = false, approvals, emitFinish = true } = opts;
  const tools = opts.tools ?? [];
  const maxSteps = tools.length ? Math.max(1, opts.maxSteps ?? 6) : 1;
  const byName = new Map(tools.map((t) => [t.name, t]));
  const messages: AgentMessage[] = [...opts.messages];
  const usage: MessageUsage = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, serverLatencyMs: 0 };
  const allSources: SourceRef[] = [];
  let finishReason: string | null = null;
  let lastText = '';
  let paused = false;
  let outOfTime = false;
  const pause = () => {
    paused = true;
  };
  const base = fromLegacyRequest(opts.request);
  let sticky: { provider: ProviderId; model: string } | undefined;
  const forward = (d: ModelDelta) => {
    if (d.type === 'text') emit({ t: 'text', v: d.v });
    else if (d.type === 'frame') emit({ t: 'frame', v: d.v, p: d.p });
    else if (d.type === 'warning') emit({ t: 'warning', message: d.message });
    else if (d.type === 'error') emit({ t: 'error', message: d.message });
  };

  // Resume: run what the user approved, tell the model what happened.
  if (opts.preApproved?.length) {
    const notes: string[] = [];
    for (const [i, a] of opts.preApproved.entries()) {
      if (signal.aborted) break;
      if (!a.approved) {
        notes.push(`The user DECLINED: ${a.title}. Do not retry it; continue another way or ask the user.`);
        continue;
      }
      const call: StreamedCall = { id: `approved_${i}_${Date.now().toString(36)}`, name: a.tool.name, args: JSON.stringify(a.args) };
      const r = await runTool(call, new Map([[a.tool.name, a.tool]]), emit, signal, { approvals, pause, skipApproval: true });
      notes.push(`The user APPROVED: ${a.title}. It was executed. Result:\n${r.content}`);
      for (const src of r.sources) if (!allSources.some((x) => x.url === src.url)) allSources.push(src);
    }
    const lastUser = [...messages].reverse().find((m) => m.role === 'user') as { content: string } | undefined;
    if (lastUser && notes.length) lastUser.content = `${lastUser.content}\n\n[Approval outcome]\n${notes.join('\n\n')}`;
  }

  for (let step = 1; step <= maxSteps && !paused; step++) {
    if (signal.aborted) break;
    // Serverless time budget: stop between steps and let the client continue.
    if (opts.deadline && step > 1 && Date.now() > opts.deadline) {
      finishReason = 'continue';
      outOfTime = true;
      break;
    }
    if (tools.length) emit({ t: 'step', step });
    const lastStep = step === maxSteps;

    if (opts.prepareMessages) {
      const next = opts.prepareMessages(messages, step);
      if (next !== messages) messages.splice(0, messages.length, ...next);
    }
    const wireTools: WireTool[] | undefined = tools.length
      ? tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
      : undefined;
    const result = await streamModelStep({
      ...base,
      ...(sticky ? { model: sticky.model, provider: sticky.provider } : {}),
      messages,
      tools: wireTools,
      toolChoice: wireTools ? (lastStep ? 'none' : 'auto') : undefined,
      diffusing,
      signal,
      onDelta: forward,
    });
    // Later steps run where this one ran: after a failover the history (tool
    // call ids) belongs to that provider, and a substitution note is shown once.
    sticky = { provider: result.provider, model: result.model };
    addInto(usage, result.usage);
    const calls = result.toolCalls;
    const stepText = result.text;
    finishReason = result.finishReason;
    lastText = stepText;

    // Tool calls are detected by presence, not finish_reason (Mercury can
    // report "stop" for forced tool calls).
    const runnable = calls.filter((c) => c.name);
    if (!runnable.length || lastStep) break;

    messages.push({
      role: 'assistant',
      content: stepText || null,
      tool_calls: runnable.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.args || '{}' },
      })),
    });

    const results = await runBatch(runnable, byName, (c) => runTool(c, byName, emit, signal, { approvals, pause }));
    for (const r of results) {
      messages.push({ role: 'tool', tool_call_id: r.id, content: r.content });
      for (const s of r.sources) {
        if (!allSources.some((x) => x.url === s.url)) allSources.push(s);
      }
    }
    const fresh = results.flatMap((r) => r.sources);
    if (fresh.length) emit({ t: 'sources', sources: fresh });
  }

  if (paused) finishReason = 'approval';
  if (emitFinish) {
    emit({ t: 'finish', reason: finishReason });
    emit({ t: 'usage', usage });
  }
  return { text: lastText, paused, usage, sources: allSources, outOfTime };
}

/**
 * Runs one turn's tool calls: consecutive read-only calls in parallel,
 * sequential calls alone and in order. Results keep the call order.
 */
export async function runBatch<T>(
  calls: StreamedCall[],
  byName: Map<string, AgentTool>,
  run: (call: StreamedCall) => Promise<T>,
): Promise<T[]> {
  const out: T[] = new Array(calls.length);
  let group: number[] = [];
  const flush = async () => {
    const idx = group;
    group = [];
    const rs = await Promise.all(idx.map((i) => run(calls[i])));
    idx.forEach((i, k) => (out[i] = rs[k]));
  };
  for (let i = 0; i < calls.length; i++) {
    if (byName.get(calls[i].name)?.sequential) {
      await flush();
      out[i] = await run(calls[i]);
    } else {
      group.push(i);
    }
  }
  await flush();
  return out;
}

async function runTool(
  call: StreamedCall,
  byName: Map<string, AgentTool>,
  emit: (e: ChatStreamEvent) => void,
  signal: AbortSignal,
  run: { approvals?: ApprovalContext; pause: () => void; skipApproval?: boolean },
): Promise<{ id: string; content: string; sources: SourceRef[] }> {
  const tool = byName.get(call.name);
  let args: Record<string, unknown> = {};
  try {
    const parsed = call.args.trim() ? JSON.parse(call.args) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
  } catch {
    /* handled below */
  }
  let label: string | undefined;
  try {
    label = tool?.label?.(args);
  } catch {
    label = undefined;
  }
  emit({ t: 'tool_start', id: call.id, name: call.name, label, source: tool?.source, args: call.args || '{}' });

  if (!tool) {
    const error = `Unknown tool "${call.name}".`;
    emit({ t: 'tool_end', id: call.id, ok: false, error });
    return { id: call.id, content: `Error: ${error}`, sources: [] };
  }

  // v3: approval policy, enforced here so prompts cannot bypass it.
  if (tool.approval && !run.skipApproval) {
    let decision;
    try {
      decision = await tool.approval(args);
    } catch {
      decision = { kind: 'block' as const, message: 'Could not check whether this action is safe.' };
    }
    if (decision?.kind === 'block') {
      emit({ t: 'tool_end', id: call.id, ok: false, error: decision.message });
      return { id: call.id, content: `Blocked: ${decision.message}`, sources: [] };
    }
    if (decision?.kind === 'approve') {
      if (!run.approvals) {
        const error = 'This action needs user approval, which is not available here.';
        emit({ t: 'tool_end', id: call.id, ok: false, error });
        return { id: call.id, content: `Blocked: ${error}`, sources: [] };
      }
      const { request } = decision;
      const approvalToken = run.approvals.sign(tool.name, JSON.stringify(args), request);
      emit({
        t: 'approval',
        id: call.id,
        toolName: tool.name,
        title: request.title,
        detail: request.detail,
        risk: request.risk,
        screenshot: request.screenshot,
        approvalToken,
      });
      emit({ t: 'tool_end', id: call.id, ok: true, result: 'Waiting for your approval.' });
      run.pause();
      return { id: call.id, content: 'Paused: waiting for the user to approve this action.', sources: [] };
    }
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS);
  try {
    const result = await tool.execute(args, { signal: controller.signal, emit, pause: run.pause, approvals: run.approvals });
    const content = truncate(result.content || '(empty result)', MAX_TOOL_RESULT_CHARS);
    emit({
      t: 'tool_end',
      id: call.id,
      ok: true,
      result: truncate(result.display ?? result.content ?? '', DISPLAY_CHARS),
    });
    return { id: call.id, content, sources: result.sources ?? [] };
  } catch (err) {
    const timedOut = controller.signal.aborted && !signal.aborted;
    const error = timedOut ? 'Tool timed out.' : (err as Error)?.message || 'Tool failed.';
    emit({ t: 'tool_end', id: call.id, ok: false, error });
    return { id: call.id, content: `Error: ${error}`, sources: [] };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}
