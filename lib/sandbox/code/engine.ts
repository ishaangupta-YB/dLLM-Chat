import 'server-only';
// POST /api/code with engine:'vite': run the code agent against the owner's
// E2B sandbox (template dllm-vite-react). Called by app/api/code/route.ts
// after the shared guard and body-size checks.
//
//   authorizeOptional -> connectOwned(sandboxes.code) | createSandbox
//   -> sandbox event (token, previewUrl) -> mirror sync (+ template snapshot)
//   -> verify resume approvals -> runAgent(code tools, STEPS.code)
import type { NextRequest } from 'next/server';
import type { Sandbox } from 'e2b';
import { nanoid } from 'nanoid';
import { encodeEvent, type ChatStreamEvent } from '@/lib/chat/protocol';
import { getModel } from '@/lib/models';
import { runAgent, type PreApprovedAction } from '@/lib/agent/runtime';
import { signApproval, verifyApproval } from '@/lib/agent/approval';
import { resolveTools } from '@/lib/agent/tools';
import type { AgentTool, ApprovalContext } from '@/lib/agent/types';
import { jsonError } from '@/lib/server/guard';
import { UpstreamError } from '@/lib/server/inception';
import { checkRequestAccess, connectOwned, createSandbox, SandboxError, type SandboxAuth } from '@/lib/sandbox/server';
import { POLICY } from '@/lib/sandbox/policy';
import { isMockEnabled } from '@/lib/sandbox/mock';
import { CODE_AGENT_MAX_STEPS, createCodeAgentTools, newCodeState, VITE_SYSTEM_PROMPT, viteFilesContext } from '@/lib/agents/code-agent';
import { emitLog } from './logs';
import { ViteBodySchema, type ViteBody } from './schema';
import { emitSourceSnapshot, syncMirrorToSandbox } from './sync';

export const SANDBOX_OFF_MESSAGE =
  'The React + Vite engine needs a cloud sandbox, which is not available right now. Add your own E2B API key in Settings → Keys, or switch the engine back to "In-browser (HTML)".';

/** The specific reason access failed (access code, kill switch, budget), with the HTML fallback hint. */
function accessMessage(reason: string, message: string): string {
  if (reason === 'no_key' || reason === 'no_secret') return SANDBOX_OFF_MESSAGE;
  return `${message} You can also switch the engine back to "In-browser (HTML)".`;
}

const STREAM_HEADERS = {
  'Content-Type': 'application/x-ndjson; charset=utf-8',
  'Cache-Control': 'no-store, no-transform',
  'X-Accel-Buffering': 'no',
};

/** Message for any error thrown while talking to the sandbox. */
export function sandboxErrorMessage(err: unknown): string {
  if (err instanceof SandboxError) {
    switch (err.code) {
      case 'not_found':
        return 'The sandbox could not be found. Send your message again to start a fresh one with your files.';
      case 'quota':
      case 'rate_limited':
      case 'budget':
      case 'disabled':
        return err.message || 'Sandboxes are temporarily unavailable. Try again in a few minutes.';
      default:
        return err.message || 'The sandbox service returned an error.';
    }
  }
  return 'The response stream was interrupted.';
}

/** Public dev-server URL (SANDBOX_MOCK=1: the same-origin stand-in page, as lib/sandbox/mock.ts serves it). */
const previewUrlOf = (sandbox: Sandbox) =>
  isMockEnabled()
    ? `/sandbox-mock/preview?id=${encodeURIComponent(sandbox.sandboxId)}`
    : `https://${sandbox.getHost(POLICY.code.publicPort)}`;

export async function handleViteRequest(req: NextRequest, raw: unknown): Promise<Response> {
  const parsed = ViteBodySchema.safeParse(raw);
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? 'Invalid request.', 400, 'bad_request');
  const body = parsed.data;
  const access = await checkRequestAccess(req);
  const auth: SandboxAuth | null = access.ok ? access.auth : null;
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
      const close = () => {
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      if (!auth) {
        emit({ t: 'error', message: access.ok ? SANDBOX_OFF_MESSAGE : accessMessage(access.reason, access.message) });
        emit({ t: 'finish', reason: 'error' });
        close();
        return;
      }
      let cleanup = async () => {};
      try {
        cleanup = await runVite(req, body, auth, emit);
      } catch (err) {
        if ((err as Error)?.name !== 'AbortError' && !req.signal.aborted) {
          if (err instanceof UpstreamError) emit({ t: 'error', message: err.message });
          else {
            if (!(err instanceof SandboxError)) console.error('[api/code] vite engine error', err);
            emit({ t: 'error', message: sandboxErrorMessage(err) });
          }
        }
      } finally {
        await cleanup().catch(() => {});
        close();
      }
    },
  });
  return new Response(stream, { headers: STREAM_HEADERS });
}

/** Connect (or create) the sandbox, sync files, run the agent. Returns a cleanup. */
async function runVite(req: NextRequest, body: ViteBody, auth: SandboxAuth, emit: (e: ChatStreamEvent) => void): Promise<() => Promise<void>> {
  const { conversationId } = body;
  const ref = body.sandboxes?.code;
  const state = newCodeState();

  // 1. Sandbox: resume the owned one, or create a fresh one (Restore).
  let sandbox: Sandbox | null = null;
  let fresh = false;
  if (ref) {
    try {
      sandbox = await connectOwned(auth, ref.id, ref.token, 'code');
      emit({ t: 'sandbox', id: sandbox.sandboxId, kind: 'code', status: 'ready', token: ref.token, previewUrl: previewUrlOf(sandbox) });
    } catch (err) {
      if (!(err instanceof SandboxError && err.status === 404)) throw err;
      emit({ t: 'sandbox', id: ref.id, kind: 'code', status: 'killed', message: 'The previous sandbox is gone. Restoring your files into a new one.' });
    }
  }
  if (!sandbox) {
    const created = await createSandbox(auth, 'code', { conversationId, requestId: body.requestId ?? nanoid(21) });
    sandbox = created.sandbox;
    fresh = true;
    emit({
      t: 'sandbox',
      id: created.ref.id,
      kind: 'code',
      status: 'ready',
      token: created.ref.token,
      previewUrl: created.ref.previewUrl ?? previewUrlOf(sandbox),
      expiresAt: created.ref.expiresAt,
    });
  }

  // 2. Mirror -> sandbox (hand edits, version restores, Restore), then the
  //    template's sources -> mirror for a fresh sandbox.
  const sync = await syncMirrorToSandbox(sandbox, body.files);
  if (sync.written.length) emitLog(state.logs, emit, 'stdout', `Synced ${sync.written.length} file${sync.written.length === 1 ? '' : 's'} into the sandbox.\n`);
  const skipped = sync.skipped.filter((p) => !/(^|\/)(package-lock\.json|node_modules\/)/.test(p));
  if (skipped.length) emit({ t: 'warning', message: `Skipped ${skipped.length} file(s) that cannot be written to the sandbox: ${skipped.slice(0, 5).join(', ')}` });
  if (fresh) await emitSourceSnapshot(sandbox, body.files, emit);
  if (body.syncOnly) {
    emit({ t: 'finish', reason: 'sync' });
    return async () => {};
  }

  // 3. Tools, approvals and resume.
  const codeTools = createCodeAgentTools(sandbox, state);
  const sid = sandbox.sandboxId;
  const approvals: ApprovalContext = {
    sign: (tool, args, request) => signApproval({ tool, args, title: request.title, owner: auth.ownerHash, conv: conversationId, sid }),
  };
  const byName = new Map(codeTools.map((t) => [t.name, t]));
  const preApproved: PreApprovedAction[] = [];
  for (const a of body.resume?.approvals ?? []) {
    const v = verifyApproval(a.token, { owner: auth.ownerHash, conv: conversationId }, { consume: true });
    if (!v.ok) {
      emit({ t: 'warning', message: v.error });
      continue;
    }
    const tool = byName.get(v.payload.tool);
    if (!tool) {
      emit({ t: 'warning', message: 'That approval is for a tool that is not available here.' });
      continue;
    }
    if (v.payload.sid && v.payload.sid !== sid) {
      emit({ t: 'warning', message: `"${v.payload.title}" was approved for a sandbox that no longer exists. Ask again if it is still needed.` });
      continue;
    }
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(v.payload.args) as Record<string, unknown>;
    } catch {
      continue;
    }
    preApproved.push({ tool, args, approved: a.approved, title: v.payload.title });
  }

  // Optional web tools, as in the HTML engine.
  const toolConfig = body.tools;
  const extraConfig = toolConfig ? { webSearch: toolConfig.webSearch, utilities: toolConfig.utilities, keys: toolConfig.keys } : undefined;
  const resolved =
    extraConfig && (extraConfig.webSearch || extraConfig.utilities)
      ? await resolveTools(extraConfig, req.signal).catch((err) => {
          console.error('[api/code] tool resolution failed', err);
          return { tools: [] as AgentTool[], close: async () => {}, warnings: ['Web tools are unavailable right now.'], systemHint: undefined };
        })
      : { tools: [] as AgentTool[], close: async () => {}, warnings: [] as string[], systemHint: undefined };
  for (const w of resolved.warnings) emit({ t: 'warning', message: w });
  const extra = resolved.tools.filter((t) => !byName.has(t.name));

  const info = getModel(body.model);
  const system = [VITE_SYSTEM_PROMPT, extra.length && resolved.systemHint ? resolved.systemHint : undefined, viteFilesContext(body.files)]
    .filter(Boolean)
    .join('\n\n');

  try {
    await runAgent({
      request: {
        model: body.model,
        reasoning_effort: body.reasoningEffort,
        max_completion_tokens: Math.min(info?.maxOutputTokens ?? 32_768, 32_768),
      },
      messages: [{ role: 'system', content: system }, ...body.messages.filter((m) => m.content.trim() !== '')],
      tools: [...codeTools, ...extra],
      maxSteps: CODE_AGENT_MAX_STEPS,
      emit,
      signal: req.signal,
      approvals,
      preApproved,
    });
  } catch (err) {
    await resolved.close().catch(() => {});
    throw err;
  }
  return resolved.close;
}
