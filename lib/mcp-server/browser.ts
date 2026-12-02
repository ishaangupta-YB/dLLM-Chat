import 'server-only';
// Cloud browser sessions for MCP callers: one E2B desktop (Chromium) per
// session, driven by the Mercury browser agent. Sessions are bound to the
// caller's API key, survive between calls for SESSION_TTL_MS so a task can be
// continued and downloaded files fetched, and then die on E2B's idle timer.
import type { Sandbox as DesktopSandbox } from '@e2b/desktop';
import type { ChatStreamEvent } from '@/lib/chat/protocol';
import type { ApprovalDecision, ToolContext } from '@/lib/agent/types';
import { runBrowserAgent } from '@/lib/agents/browser-agent';
import { createBrowserPolicy, type BrowserPolicy } from '@/lib/sandbox/browser/policy';
import { asInspect, BROWSER_TOOL_PREFIX, isOnlySecrets, runDriver, type DesktopLike } from '@/lib/sandbox/browser/tools';
import { getSandboxConfig } from '@/lib/sandbox/config';
import { todaySpendUsd } from '@/lib/sandbox/ledger';
import { clientHash, ownerHash, signSandboxToken } from '@/lib/sandbox/ownership';
import { APP_TAG, STEPS } from '@/lib/sandbox/policy';
import { getBackend, listRunning } from '@/lib/sandbox/quota';
import { connectDesktop, createDesktop, desktopStreamUrl, SandboxError, type SandboxAuth } from '@/lib/sandbox/server';
import { serverApiKey } from '@/lib/sandbox/access';
import { decodeSession, encodeSession, newNonce, sessionOwner } from './auth';

/** A session (and its download links) stays alive this long after each call. */
export const SESSION_TTL_MS = 15 * 60_000;
/** Running MCP browser sessions per API key. */
export const MAX_SESSIONS_PER_KEY = 3;
/** Leave room under maxDuration (300 s) for the last step and the response. */
export const TASK_BUDGET_MS = 230_000;

export class McpToolError extends Error {}

export interface TaskInput {
  task: string;
  startUrl?: string;
  sessionId?: string;
  secrets?: Record<string, string>;
  allowRisky: boolean;
  keepOpen: boolean;
  reasoning: 'low' | 'medium' | 'high';
}

export interface TaskFile {
  name: string;
  mime_type: string;
  size_bytes: number;
  url: string;
  expires_at: string;
  source_url: string;
}

export interface TaskResult {
  status: 'completed' | 'incomplete' | 'blocked';
  summary: string;
  data?: string;
  files: TaskFile[];
  sources: { url: string; title: string }[];
  session_id: string;
  session_expires_at: string;
  live_view_url?: string;
}

function auth(kid: string, nonce: string, ip: string | null): SandboxAuth {
  const apiKey = serverApiKey();
  if (!apiKey) throw new McpToolError('The cloud browser is not configured on this server.');
  const ownerId = sessionOwner(kid, nonce);
  return {
    ownerId,
    ownerHash: ownerHash(ownerId),
    apiKey,
    byok: false,
    client: ip ? clientHash(ip) : undefined,
    labels: { src: 'mcp', mk: kid },
  };
}

async function checkLimits(): Promise<void> {
  const cfg = await getSandboxConfig();
  if (cfg.enabled === false) throw new McpToolError('The cloud browser is turned off right now. Try again later.');
  if (todaySpendUsd() >= cfg.dailyBudgetUsd) throw new McpToolError("Today's sandbox budget is used up. Try again tomorrow.");
}

/** Resume a session the caller owns, or start a new one (per-key cap). */
export async function openSession(
  kid: string,
  ip: string | null,
  sessionId: string | undefined,
  emit: (e: ChatStreamEvent) => void,
): Promise<{ desktop: DesktopSandbox; auth: SandboxAuth; nonce: string; fresh: boolean }> {
  await checkLimits();
  if (sessionId) {
    const s = decodeSession(kid, sessionId);
    if (!s) throw new McpToolError('Unknown session_id (it belongs to another key or is malformed). Omit it to start a new session.');
    const a = auth(kid, s.nonce, ip);
    try {
      const desktop = await connectDesktop(a, s.sandboxId, signSandboxToken(s.sandboxId, a.ownerHash, 'desktop'));
      return { desktop, auth: a, nonce: s.nonce, fresh: false };
    } catch (err) {
      if (err instanceof SandboxError && err.status === 404) {
        throw new McpToolError('That session has ended (sessions close 15 minutes after the last call). Omit session_id to start a new one.');
      }
      throw err;
    }
  }
  const nonce = newNonce();
  const a = auth(kid, nonce, ip);
  const running = await listRunning(getBackend(), a.apiKey).catch(() => []);
  const mine = running.filter((s) => s.metadata.app === APP_TAG && s.metadata.src === 'mcp' && s.metadata.mk === kid).length;
  if (mine >= MAX_SESSIONS_PER_KEY) {
    throw new McpToolError(`This key already has ${mine} open browser sessions (limit ${MAX_SESSIONS_PER_KEY}). Reuse a session_id or call browser_close first.`);
  }
  emit({ t: 'warning', message: 'Starting a cloud browser' });
  const { desktop } = await createDesktop(a, { conversationId: `mcp-${kid}`, requestId: `mcp-${nonce}` });
  return { desktop, auth: a, nonce, fresh: true };
}

const t = (n: string) => `${BROWSER_TOOL_PREFIX}${n}`;
const PAYMENT_FIELD = /\b(card|cc-|cvv|cvc|csc|security code|iban|expiry|expiration)\b/i;

/**
 * MCP policy: no human can approve, so every "approve" becomes allow or block.
 * - any site may be opened (the caller asked for an autonomous browser)
 * - declared secrets ({{name}}) may be typed into login/password fields
 * - submitting a login form is allowed when secrets were provided
 * - payments, purchases, deletions, sending: only with allow_risky_actions
 */
export function mcpPolicy(base: BrowserPolicy, desktop: DesktopLike, opts: { secrets?: Record<string, string>; allowRisky: boolean }): BrowserPolicy {
  const hasSecrets = !!opts.secrets && Object.keys(opts.secrets).length > 0;
  const blocked = (title: string): ApprovalDecision => ({
    kind: 'block',
    message: `Not allowed without permission: ${title}. The caller can retry with allow_risky_actions: true to permit purchases, payments, deletions and sending messages.`,
  });
  return {
    ...base,
    approval: async (tool, args) => {
      if (tool === t('type') && typeof args.text === 'string' && isOnlySecrets(args.text, opts.secrets)) {
        const info = asInspect(await runDriver(desktop, { cmd: 'inspect', ref: String(args.ref ?? '').slice(0, 24) }));
        if (!info) return { kind: 'block', message: 'Could not check this field. Take a fresh snapshot.' };
        const payment = PAYMENT_FIELD.test(`${info.name} ${info.autocomplete ?? ''}`) || info.formHasPayment;
        if (payment && !opts.allowRisky) return blocked('typing into a payment field');
        return null;
      }
      const d = await base.approval(tool, args);
      if (!d || d.kind !== 'approve') {
        // Typing secret-looking text that the caller did not declare stays blocked by the base policy.
        return d;
      }
      if (opts.allowRisky) return null;
      if (hasSecrets && /a password field/.test(d.request.detail) && !/payment/.test(d.request.detail)) return null;
      return blocked(d.request.title);
    },
  };
}

/** Replace every secret value with its placeholder (applied to all model-visible text and results). */
export function makeRedactor(secrets: Record<string, string> | undefined): (s: string) => string {
  const pairs = Object.entries(secrets ?? {})
    .filter(([, v]) => v.length >= 3)
    .sort((a, b) => b[1].length - a[1].length);
  if (!pairs.length) return (s) => s;
  return (s) => {
    let out = s;
    for (const [k, v] of pairs) out = out.split(v).join(`{{${k}}}`);
    return out;
  };
}

const CALLER_PREAMBLE = (secrets: string[], allowRisky: boolean) =>
  [
    'You are working for an API caller, not a chat user. Nobody can answer questions or approve actions during this task: decide sensibly and finish.',
    secrets.length
      ? `Credentials are provided as placeholders: ${secrets.map((s) => `{{${s}}}`).join(', ')}. To enter one, call browser_type with the placeholder exactly as written (e.g. text "{{${secrets[0]}}}"); the real value is filled in for you. Never write placeholders or credentials anywhere else.`
      : 'No credentials were provided. If a login is required, stop and report it.',
    'To get a file (PDF, CSV, image...), use browser_download with the link ref or URL. Do not try to open the file viewer.',
    allowRisky ? '' : 'Do not make purchases, payments, deletions or send messages; they will be refused.',
    'Finish with browser_done: a concise summary of what you did and found, plus `data` holding the requested result (JSON when the caller asked for structured data).',
  ]
    .filter(Boolean)
    .join('\n');

export async function runTask(
  kid: string,
  ip: string | null,
  input: TaskInput,
  ctx: { signal: AbortSignal; progress: (message: string) => void },
  started = Date.now(),
): Promise<TaskResult> {
  const secretNames = Object.keys(input.secrets ?? {});
  const emitSession = (e: ChatStreamEvent) => {
    if (e.t === 'warning') ctx.progress(e.message);
  };
  const { desktop, auth: a, nonce } = await openSession(kid, ip, input.sessionId, emitSession);
  const sessionId = encodeSession(kid, desktop.sandboxId, nonce);
  const redact = makeRedactor(input.secrets);
  const base = createBrowserPolicy({ desktop: desktop as unknown as DesktopLike, sandboxId: desktop.sandboxId });
  await base.allowed.setAllowAll();
  const policy = mcpPolicy(base, desktop as unknown as DesktopLike, { secrets: input.secrets, allowRisky: input.allowRisky });

  const toolCtx: ToolContext = {
    signal: ctx.signal,
    emit: (e) => {
      if (e.t === 'tool_start') ctx.progress(redact(e.label ?? e.name.replace(/^browser_/, '').replace(/_/g, ' ')));
    },
    pause: () => {},
  };
  const touch = () => desktop.setTimeout(SESSION_TTL_MS).catch(() => {});
  let r: Awaited<ReturnType<typeof runBrowserAgent>>;
  try {
    r = await runBrowserAgent({
      task: `${CALLER_PREAMBLE(secretNames, input.allowRisky)}\n\nTASK:\n${input.task}`,
      startUrl: input.startUrl,
      desktop: desktop as unknown as DesktopLike,
      sandboxId: desktop.sandboxId,
      touch,
      request: { model: 'mercury-3', reasoning_effort: input.reasoning, max_completion_tokens: 8192 },
      ctx: toolCtx,
      maxSteps: STEPS.browser,
      policy,
      secrets: input.secrets,
      downloads: true,
      redact,
      deadline: started + TASK_BUDGET_MS,
    });
  } catch (err) {
    await touch();
    throw err;
  }

  const expiresAt = Date.now() + SESSION_TTL_MS;
  const files: TaskFile[] = [];
  for (const f of r.downloads) {
    try {
      const url = await desktop.downloadUrl(f.path, { useSignatureExpiration: Math.floor(SESSION_TTL_MS / 1000), user: 'user' });
      files.push({ name: f.name, mime_type: f.mime, size_bytes: f.size, url, expires_at: new Date(expiresAt).toISOString(), source_url: redact(f.url) });
    } catch {
      /* the file stays in the session; the caller can retry */
    }
  }

  // Keep the session (and its file links) for SESSION_TTL_MS, or close it now.
  if (input.keepOpen || files.length) await touch();
  else await getBackend().kill(a.apiKey, desktop.sandboxId).catch(() => {});

  let liveView: string | undefined;
  if (input.keepOpen || files.length) liveView = await desktopStreamUrl(desktop, false).catch(() => undefined);

  const blockedRun = /Not allowed without permission/.test(r.summary);
  return {
    status: r.outOfTime || r.stepLimit ? 'incomplete' : blockedRun ? 'blocked' : 'completed',
    summary: r.outOfTime ? `${r.summary}\n\n(Stopped at the time limit. Call browser_task again with this session_id to continue.)` : r.summary,
    data: r.data,
    files,
    sources: r.sources.slice(0, 20).map((s) => ({ url: redact(s.url), title: redact(s.title) })),
    session_id: sessionId,
    session_expires_at: new Date(input.keepOpen || files.length ? expiresAt : Date.now()).toISOString(),
    ...(liveView ? { live_view_url: liveView } : {}),
  };
}

/** Current page screenshot of a session (base64 image). */
export async function screenshot(kid: string, ip: string | null, sessionId: string): Promise<{ data: string; mimeType: string; url: string; title: string }> {
  const { desktop } = await openSession(kid, ip, sessionId, () => {});
  const r = await runDriver(desktop as unknown as DesktopLike, { cmd: 'screenshot' });
  if (!r.ok) throw new McpToolError(`Could not take a screenshot: ${r.error}`);
  const data = String((r as Record<string, unknown>).data ?? '');
  const mimeType = String((r as Record<string, unknown>).mime ?? 'image/jpeg');
  if (!data) throw new McpToolError('Could not take a screenshot.');
  await desktop.setTimeout(SESSION_TTL_MS).catch(() => {});
  return { data, mimeType, url: String(r.url ?? ''), title: String(r.title ?? '') };
}

export async function closeSession(kid: string, ip: string | null, sessionId: string): Promise<boolean> {
  const s = decodeSession(kid, sessionId);
  if (!s) throw new McpToolError('Unknown session_id.');
  const a = auth(kid, s.nonce, ip);
  const info = await getBackend().getInfo(a.apiKey, s.sandboxId).catch(() => null);
  if (!info || info.metadata.owner !== a.ownerHash) return false;
  await getBackend().kill(a.apiKey, s.sandboxId);
  return true;
}
