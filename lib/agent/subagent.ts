import 'server-only';
import type { ChatStreamEvent, SubAgentName } from '@/lib/chat/protocol';
import { runAgent, type RunAgentOptions } from './runtime';
import type { AgentTool, ToolContext } from './types';

// A subagent is a tool whose execute runs another agent loop with its own
// system prompt, tools and a fresh context (plan.md section 8). Only the
// task goes in; only a summary comes out, so the orchestrator's context grows
// by one message, not by every page snapshot.

export interface SubAgentRun {
  name: SubAgentName;
  task: string;
  system: string;
  tools: AgentTool[];
  maxSteps: number;
  /** Upstream request fields (model, reasoning_effort, max_completion_tokens). */
  request: Record<string, unknown>;
  ctx: ToolContext;
  /** Event id for the agent start/end pair. */
  id?: string;
  /** Per-step history rewrite (snapshot hygiene), see RunAgentOptions.prepareMessages. */
  prepareMessages?: RunAgentOptions['prepareMessages'];
  /** Epoch ms: no new step after it (see RunAgentOptions.deadline). */
  deadline?: number;
}

/** Events a subagent may surface to the user; text/frames/usage stay private. */
const PASS: ReadonlySet<ChatStreamEvent['t']> = new Set(['tool_start', 'tool_end', 'sandbox', 'approval', 'log', 'warning', 'file']);

export async function runSubAgent(run: SubAgentRun): Promise<{ summary: string; paused: boolean; outOfTime: boolean }> {
  const id = run.id ?? `${run.name}_${Date.now().toString(36)}`;
  const emit = (e: ChatStreamEvent) => {
    if (PASS.has(e.t)) run.ctx.emit(e);
  };
  run.ctx.emit({ t: 'agent', id, name: run.name, status: 'start', task: run.task.slice(0, 300) });
  let summary = '';
  let paused = false;
  let outOfTime = false;
  try {
    const r = await runAgent({
      request: run.request,
      messages: [
        { role: 'system', content: run.system },
        { role: 'user', content: run.task },
      ],
      tools: run.tools,
      maxSteps: run.maxSteps,
      emit,
      signal: run.ctx.signal,
      approvals: run.ctx.approvals,
      emitFinish: false,
      prepareMessages: run.prepareMessages,
      deadline: run.deadline,
    });
    paused = r.paused;
    outOfTime = r.outOfTime;
    summary = r.text.trim() || (paused ? 'Paused for the user’s approval.' : 'Finished without a summary.');
    if (paused) run.ctx.pause();
  } finally {
    run.ctx.emit({ t: 'agent', id, name: run.name, status: 'end', summary: summary.slice(0, 600) });
  }
  return { summary, paused, outOfTime };
}
