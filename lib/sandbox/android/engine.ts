import 'server-only';
// POST /api/code with engine:'android': build a native Android app with the
// code agent. The builder sandbox (dllm-android-builder, paused when idle)
// holds the Gradle project; the device sandbox (android-16, killed when idle)
// runs it and streams its screen to the owner.
//
//   access -> connect/create builder -> mirror sync (+ starter snapshot)
//   -> connect device if the client has one (else started by run_app)
//   -> runAgent(android tools + docs tools, deadline) -> finish ("continue"
//      when the serverless time budget is used, the client sends a follow-up)
import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import type { Sandbox } from 'e2b';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { encodeEvent, type ChatStreamEvent } from '@/lib/chat/protocol';
import { CHAT_MODEL_IDS, codeAgentRequest } from '@/lib/models';
import { runAgent } from '@/lib/agent/runtime';
import { ToolConfigSchema } from '@/lib/agent/schema';
import { resolveTools } from '@/lib/agent/tools';
import type { AgentTool } from '@/lib/agent/types';
import { jsonError } from '@/lib/server/guard';
import { UpstreamError } from '@/lib/server/inception';
import { checkRequestAccess, connectOwned, createSandbox, SandboxError, type SandboxAuth } from '@/lib/sandbox/server';
import { SandboxIdSchema, TokenSchema } from '@/lib/sandbox/types';
import { ANDROID_AGENT_MAX_STEPS, ANDROID_SYSTEM_PROMPT, androidFilesContext } from '@/lib/agents/android-agent';
import { emitLog } from '@/lib/sandbox/code/logs';
import { sandboxErrorMessage } from '@/lib/sandbox/code/engine';
import { bootDevice, deviceUrls, q } from './device';
import { absAndroidPath, ANDROID_APP_DIR, ANDROID_EXCLUDED_DIRS, ANDROID_EXTENSIONS, checkAndroidFiles, validateAndroidPath } from './paths';
import { createAndroidTools, newAndroidState } from './tools';

/** Leave room under maxDuration (300 s) for the last step's tools and model call. */
export const ANDROID_TURN_BUDGET_MS = 170_000;
const SNAPSHOT_MAX_FILES = 60;
const SNAPSHOT_MAX_BYTES = 300 * 1024;

const RefSchema = z.object({ id: SandboxIdSchema, token: TokenSchema });

export const AndroidBodySchema = z
  .object({
    engine: z.literal('android'),
    messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(100_000) })).max(60),
    model: z.enum(CHAT_MODEL_IDS as [string, ...string[]]),
    reasoningEffort: z.enum(['instant', 'low', 'medium', 'high']),
    files: z.record(z.string(), z.string()).superRefine((files, ctx) => {
      const err = checkAndroidFiles(files);
      if (err) ctx.addIssue({ code: 'custom', message: err });
    }),
    tools: ToolConfigSchema,
    conversationId: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
    sandboxes: z.object({ android: RefSchema.optional(), device: RefSchema.optional() }).optional(),
    syncOnly: z.boolean().optional(),
  })
  .superRefine((b, ctx) => {
    if (b.syncOnly) return;
    if (!b.messages.length) ctx.addIssue({ code: 'custom', message: 'At least one message is required.' });
    else if (b.messages[b.messages.length - 1].role !== 'user') ctx.addIssue({ code: 'custom', message: 'The last message must come from the user.' });
  });

export type AndroidBody = z.infer<typeof AndroidBodySchema>;

const STREAM_HEADERS = {
  'Content-Type': 'application/x-ndjson; charset=utf-8',
  'Cache-Control': 'no-store, no-transform',
  'X-Accel-Buffering': 'no',
};

export const ANDROID_OFF_MESSAGE =
  'The Android engine needs cloud sandboxes, which are not available right now. Add your own E2B API key in Settings → Keys, or switch the engine back.';

export async function handleAndroidRequest(req: NextRequest, raw: unknown): Promise<Response> {
  const started = Date.now();
  const parsed = AndroidBodySchema.safeParse(raw);
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? 'Invalid request.', 400, 'bad_request');
  const body = parsed.data;
  const access = await checkRequestAccess(req);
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
      if (!access.ok) {
        const msg = access.reason === 'no_key' || access.reason === 'no_secret' ? ANDROID_OFF_MESSAGE : access.message;
        emit({ t: 'error', message: msg });
        emit({ t: 'finish', reason: 'error' });
        close();
        return;
      }
      let cleanup = async () => {};
      try {
        cleanup = await runAndroid(req, body, access.auth, emit, started);
      } catch (err) {
        if ((err as Error)?.name !== 'AbortError' && !req.signal.aborted) {
          if (err instanceof UpstreamError) emit({ t: 'error', message: err.message });
          else {
            if (!(err instanceof SandboxError)) console.error('[api/code] android engine error', err);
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

const sha1 = (s: string) => createHash('sha1').update(s, 'utf8').digest('hex');

/** Write mirror files whose content differs in the builder. */
async function syncMirror(builder: Sandbox, files: Record<string, string>): Promise<string[]> {
  const paths = Object.keys(files);
  if (!paths.length) return [];
  const r = await builder.commands.run(`cd ${q(ANDROID_APP_DIR)} && sha1sum -- ${paths.map(q).join(' ')} 2>/dev/null || true`, { timeoutMs: 30_000 });
  const have = new Map<string, string>();
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^([0-9a-f]{40})\s+\*?(.+)$/);
    if (m) have.set(m[2], m[1]);
  }
  const entries = paths.filter((p) => have.get(p) !== sha1(files[p])).map((p) => ({ path: absAndroidPath(p), data: files[p] }));
  if (entries.length) await builder.files.write(entries);
  return entries.map((e) => e.path);
}

/** Starter sources -> mirror (fresh builder, empty mirror). */
async function emitStarter(builder: Sandbox, mirror: Record<string, string>, emit: (e: ChatStreamEvent) => void) {
  const prune = ANDROID_EXCLUDED_DIRS.map((d) => `-name ${q(d)}`).join(' -o ');
  const exts = ANDROID_EXTENSIONS.map((e) => `-name ${q(`*.${e}`)}`).join(' -o ');
  const r = await builder.commands.run(`cd ${q(ANDROID_APP_DIR)} && find . \\( ${prune} \\) -prune -o -type f \\( ${exts} \\) -printf '%P\\n' | sort`, { timeoutMs: 20_000 });
  let total = 0;
  for (const p of r.stdout.split('\n').filter(Boolean).slice(0, SNAPSHOT_MAX_FILES)) {
    if (Object.hasOwn(mirror, p) || !validateAndroidPath(p).ok) continue;
    let content: string;
    try {
      content = await builder.files.read(absAndroidPath(p));
    } catch {
      continue;
    }
    total += content.length;
    if (total > SNAPSHOT_MAX_BYTES) break;
    emit({ t: 'file', path: p, content });
  }
}

async function runAndroid(
  req: NextRequest,
  body: AndroidBody,
  auth: SandboxAuth,
  emit: (e: ChatStreamEvent) => void,
  started: number,
): Promise<() => Promise<void>> {
  const { conversationId } = body;
  const requestId = body.requestId ?? nanoid(21);
  const state = newAndroidState();

  // 1. Builder: resume the owned one or create a fresh one.
  let builder: Sandbox | null = null;
  let fresh = false;
  const ref = body.sandboxes?.android;
  if (ref) {
    try {
      builder = await connectOwned(auth, ref.id, ref.token, 'android');
      emit({ t: 'sandbox', id: builder.sandboxId, kind: 'android', status: 'ready', token: ref.token });
    } catch (err) {
      if (!(err instanceof SandboxError && err.status === 404)) throw err;
      emit({ t: 'sandbox', id: ref.id, kind: 'android', status: 'killed', message: 'The previous build machine is gone. Restoring your files into a new one.' });
    }
  }
  if (!builder) {
    const created = await createSandbox(auth, 'android', { conversationId, requestId });
    builder = created.sandbox;
    fresh = true;
    emit({ t: 'sandbox', id: created.ref.id, kind: 'android', status: 'ready', token: created.ref.token, expiresAt: created.ref.expiresAt });
  }

  // 2. Mirror -> builder; starter -> mirror for a fresh project.
  const written = await syncMirror(builder, body.files);
  if (written.length) emitLog(state.logs, emit, 'stdout', `Synced ${written.length} file${written.length === 1 ? '' : 's'} into the build machine.\n`);
  if (fresh && !Object.keys(body.files).length) await emitStarter(builder, body.files, emit);
  if (body.syncOnly) {
    emit({ t: 'finish', reason: 'sync' });
    return async () => {};
  }

  // 3. Device: reuse the client's (if still alive), else start it on first use.
  let devicePromise: Promise<Sandbox> | null = null;
  const devRef = body.sandboxes?.device;
  const announce = (device: Sandbox, token: string) => {
    const urls = deviceUrls(device);
    emit({ t: 'sandbox', id: device.sandboxId, kind: 'device', status: 'ready', token, streamUrl: urls.streamUrl, inputUrl: urls.inputUrl });
  };
  const getDevice = (): Promise<Sandbox> => {
    devicePromise ??= (async () => {
      if (devRef) {
        try {
          const d = await connectOwned(auth, devRef.id, devRef.token, 'device');
          await bootDevice(d);
          announce(d, devRef.token);
          return d;
        } catch (err) {
          if (!(err instanceof SandboxError && err.status === 404)) throw err;
        }
      }
      const created = await createSandbox(auth, 'device', { conversationId, requestId: `${requestId}-dev`.slice(0, 64) });
      await bootDevice(created.sandbox);
      announce(created.sandbox, created.ref.token);
      return created.sandbox;
    })().catch((err) => {
      devicePromise = null;
      throw err instanceof SandboxError ? new Error(err.message) : err;
    });
    return devicePromise;
  };
  // Start a device the client already has in the background (its live view comes back at once).
  if (devRef) void getDevice().catch(() => {});

  // 4. Tools: Android + docs (DeepWiki, Context7) + optional web tools.
  const androidTools = createAndroidTools({ builder, state, device: getDevice, emit });
  const names = new Set(androidTools.map((t) => t.name));
  const cfg = body.tools;
  const resolved = await resolveTools(
    { webSearch: !!cfg?.webSearch, utilities: true, mcp: ['deepwiki', 'context7'], keys: cfg?.keys },
    req.signal,
  ).catch((err) => {
    console.error('[api/code] android tool resolution failed', err);
    return { tools: [] as AgentTool[], close: async () => {}, warnings: [] as string[], systemHint: undefined };
  });
  const extra = resolved.tools.filter((t) => !names.has(t.name) && t.name !== 'get_current_time' && t.name !== 'calculate');
  const system = [ANDROID_SYSTEM_PROMPT, extra.length && resolved.systemHint ? resolved.systemHint : undefined, androidFilesContext(body.files)]
    .filter(Boolean)
    .join('\n\n');

  try {
    await runAgent({
      request: codeAgentRequest(),
      messages: [{ role: 'system', content: system }, ...body.messages.filter((m) => m.content.trim() !== '')],
      tools: [...androidTools, ...extra],
      maxSteps: ANDROID_AGENT_MAX_STEPS,
      emit,
      signal: req.signal,
      deadline: started + ANDROID_TURN_BUDGET_MS,
    });
  } catch (err) {
    await resolved.close().catch(() => {});
    throw err;
  }
  return resolved.close;
}
