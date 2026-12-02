import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { CHAT_MODEL_IDS, getModel } from '@/lib/models';
import { encodeEvent, type ChatStreamEvent } from '@/lib/chat/protocol';
import { runAgent, type PreApprovedAction } from '@/lib/agent/runtime';
import { ToolConfigSchema } from '@/lib/agent/schema';
import { resolveTools } from '@/lib/agent/tools';
import type { AgentTool, ApprovalContext } from '@/lib/agent/types';
import { guard, jsonError, readJson } from '@/lib/server/guard';
import { UpstreamError } from '@/lib/server/inception';
import { STEPS } from '@/lib/sandbox/policy';
import { SandboxIdSchema, TokenSchema } from '@/lib/sandbox/types';
// Namespace import: the 1A implementation replaces the Phase 0 `declare` stubs.
import * as sandboxServer from '@/lib/sandbox/server';
import { signApproval } from '@/lib/agent/approval';
import { buildComputerTools, resolveResume, type ComputerTools } from '@/lib/agents/orchestrator';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const MAX_BODY_BYTES = 2_000_000;
const MAX_MESSAGES = 200;
const MAX_CONTENT_CHARS = 200_000;

const BodySchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().max(MAX_CONTENT_CHARS),
      }),
    )
    .min(1)
    .max(MAX_MESSAGES),
  model: z.enum(CHAT_MODEL_IDS as [string, ...string[]]),
  mode: z.enum(['streaming', 'diffusing']),
  reasoningEffort: z.enum(['instant', 'low', 'medium', 'high']),
  voice: z.boolean().optional(),
  tools: ToolConfigSchema,
  /** v3: conversation id (binds approvals, tags sandboxes). Optional for older clients. */
  conversationId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  /** v3: resume after approval cards (CONTRACTS.md "Resume"). */
  resume: z
    .object({
      approvals: z
        .array(z.object({ token: z.string().min(1).max(12_000), approved: z.boolean() }))
        .max(4),
    })
    .optional(),
  /** v3: sandboxes this conversation already owns (ownership re-verified server-side). */
  sandboxes: z
    .object({
      desktop: z.object({ id: SandboxIdSchema, token: TokenSchema }).optional(),
      code: z.object({ id: SandboxIdSchema, token: TokenSchema }).optional(),
    })
    .optional(),
});

const SANDBOX_NEEDED = 'Browser use needs sandbox access (Settings → Sandbox).';

const SYSTEM_PROMPT = `You are Mercury, a fast and helpful assistant inside dLLM Chat.
Format answers in GitHub-flavored Markdown. Always put code in fenced code blocks with a language tag (for example \`\`\`python). When asked for a coding problem or program, give one complete, runnable code block per file rather than many fragments.`;

const VOICE_PROMPT = `You are Mercury, a friendly voice assistant. Your reply will be read aloud.
NEVER use markdown, bullet points, code blocks, tables, emojis or URLs. Speak in short, natural sentences. Keep every response as short as possible while still being helpful, and ask for one thing at a time.`;

export async function POST(req: NextRequest) {
  const blocked = guard(req, 'chat', 40);
  if (blocked) return blocked;

  const raw = await readJson(req, MAX_BODY_BYTES);
  if (raw === null) return jsonError('Invalid or oversized JSON body.', 400, 'bad_request');
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? 'Invalid request.', 400, 'bad_request');
  }
  const { messages, mode, voice, conversationId, resume, sandboxes } = parsed.data;
  const wantsComputer = !!(parsed.data.tools?.browser || parsed.data.tools?.desktop);
  if (messages[messages.length - 1].role !== 'user') {
    return jsonError('The last message must come from the user.', 400, 'bad_request');
  }

  // Voice turns: Mercury Voice is enterprise-only. When an id is configured we
  // use it; otherwise the documented self-serve path is mercury-3 + realtime.
  const voiceModel = process.env.MERCURY_VOICE_MODEL?.trim();
  let model: string = parsed.data.model;
  let reasoningEffort: string = parsed.data.reasoningEffort;
  if (voice) {
    model = voiceModel || 'mercury-3';
    // Mercury Voice rejects "instant"; low is the documented lowest-TTFT setting.
    reasoningEffort = 'low';
  }
  const info = getModel(model);

  const request: Record<string, unknown> = {
    model,
    reasoning_effort: reasoningEffort,
    // Reasoning tokens count against this budget; small budgets can yield an
    // empty answer with finish_reason "length".
    max_completion_tokens: voice ? 4096 : (info?.defaultMaxTokens ?? 16_384),
  };
  if (voice) {
    request.realtime = true;
    request.temperature = 0.75;
  }
  const diffusing = mode === 'diffusing' && !voice;
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const emit = (e: ChatStreamEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(encodeEvent(e)));
        } catch {
          closed = true;
        }
      };
      const resolved = await resolveTools(parsed.data.tools, req.signal).catch((err) => {
        console.error('[api/chat] tool resolution failed', err);
        return { tools: [], close: async () => {}, warnings: ['Tools are unavailable right now.'] as string[], systemHint: undefined };
      });
      for (const w of resolved.warnings) emit({ t: 'warning', message: w });

      // v3: computer tools (browse, computer, ask_user), approvals and resume.
      let tools: AgentTool[] = resolved.tools;
      let computer: ComputerTools | null = null;
      let approvals: ApprovalContext | undefined;
      let preApproved: PreApprovedAction[] | undefined;
      if (wantsComputer) {
        const auth = conversationId ? await authorizeOptionalSafe(req) : null;
        if (!conversationId) {
          emit({ t: 'warning', message: 'Browser use needs a conversation id. Reload the app and try again.' });
        } else if (!auth) {
          emit({ t: 'warning', message: SANDBOX_NEEDED });
        } else {
          try {
            computer = await buildComputerTools({
              auth,
              conversationId: conversationId!,
              sandboxes,
              emit,
              request,
              keys: { anthropic: parsed.data.tools?.keys?.anthropic },
              browser: !!parsed.data.tools?.browser,
              desktop: !!parsed.data.tools?.desktop,
            });
            for (const w of computer.warnings) emit({ t: 'warning', message: w });
            tools = [...resolved.tools, ...computer.tools.filter((t) => !resolved.tools.some((r) => r.name === t.name))];
            const owner = auth.ownerHash;
            const conv = conversationId!;
            approvals = {
              sign: (tool, args, r) => signApproval({ tool, args, title: r.title, owner, conv, sid: r.sandboxId }),
            };
            if (resume?.approvals.length) {
              const r = await resolveResume({
                approvals: resume.approvals,
                ownerHash: owner,
                conversationId: conv,
                session: computer.session,
                tools: [...tools, ...computer.resumeTools],
              });
              for (const w of r.warnings) emit({ t: 'warning', message: w });
              preApproved = r.preApproved;
            }
          } catch (err) {
            console.error('[api/chat] computer tools unavailable', err);
            emit({ t: 'warning', message: 'Browser use is unavailable right now.' });
            computer = null;
          }
        }
      } else if (resume?.approvals.length) {
        emit({ t: 'warning', message: 'The approval could not be applied because browser use is off.' });
      }

      const system = [
        voice ? VOICE_PROMPT : SYSTEM_PROMPT,
        resolved.tools.length ? resolved.systemHint : undefined,
        tools.length
          ? 'When you need several tool calls that do not depend on each other (e.g. searches on different subtopics, or fetching several URLs), request them all in the same turn: they run in parallel. Only wait for a result when the next call needs it.'
          : undefined,
        computer
          ? `${resolved.tools.length ? '' : 'You can call tools. Use them when they help; answer directly when they are not needed.\n'}${computer.hint}`
          : undefined,
      ]
        .filter(Boolean)
        .join('\n\n');
      try {
        await runAgent({
          request,
          messages: [{ role: 'system', content: system }, ...messages.filter((m) => m.content.trim() !== '')],
          tools,
          diffusing,
          emit,
          signal: req.signal,
          ...(computer ? { maxSteps: STEPS.orchestrator, approvals, preApproved } : {}),
        });
      } catch (err) {
        if ((err as Error)?.name !== 'AbortError' && !req.signal.aborted) {
          if (!(err instanceof UpstreamError)) console.error('[api/chat] agent error', err);
          emit({
            t: 'error',
            message: err instanceof UpstreamError ? err.message : 'The response stream was interrupted.',
          });
        }
      } finally {
        await resolved.close().catch(() => {});
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}

/** authorizeOptional, tolerant of a build where the sandbox platform is not wired yet. */
async function authorizeOptionalSafe(req: NextRequest) {
  const fn = sandboxServer.authorizeOptional;
  if (typeof fn !== 'function') return null;
  try {
    return await fn(req);
  } catch (err) {
    console.error('[api/chat] sandbox authorization failed', err);
    return null;
  }
}
