import 'server-only';
// Sandbox platform API (workstream 1A). Other workstreams import ONLY from
// '@/lib/sandbox/server'. Signatures are frozen in docs/v3/CONTRACTS.md.
import type { Sandbox } from 'e2b';
import type { Sandbox as DesktopSandbox } from '@e2b/desktop';
import type { SandboxAuth } from './access';
import { isTemplateMissing, redact, SandboxError, type SandboxBackend, type SandboxInfoLite } from './client';
import { getSandboxConfig } from './config';
import { idempotencyKey, requestTag, signSandboxToken, tokenKind, verifySandboxToken } from './ownership';
import { APP_TAG, METADATA_VERSION, POLICY, type SandboxKind } from './policy';
import { getBackend, listRunning, planCapacity, reapDecision, takeCreateToken } from './quota';
import { SandboxIdSchema, type SandboxRef } from './types';

export { authorize, authorizeOptional, checkRequestAccess, type SandboxAuth, type AuthResult } from './access';
export { SandboxError } from './client';
export { signSandboxToken, verifySandboxToken } from './ownership';

const CODE_NETWORK = {
  allowPublicTraffic: true,
  allowOut: ['registry.npmjs.org', 'registry.yarnpkg.com', 'github.com', 'codeload.github.com', 'objects.githubusercontent.com'],
  denyOut: ['0.0.0.0/0'],
  exposeLocalhostPorts: false,
};
const DESKTOP_NETWORK = { allowPublicTraffic: true, exposeLocalhostPorts: false };
const DESKTOP_RESOLUTION: [number, number] = [1280, 800];

export const HARD_CAP_MESSAGE: Record<SandboxKind, string> = {
  code: 'Paused to save resources. Click to resume.',
  desktop: 'Session ended after 20 minutes.',
};

const notFound = () => new SandboxError('Sandbox not found.', 404, 'not_found');

/** Map an SDK failure to a SandboxError without leaking details. */
function upstream(e: unknown, byok: boolean): SandboxError {
  if (e instanceof SandboxError) return e;
  const name = (e as { name?: string })?.name ?? '';
  console.error('[sandbox] upstream error:', redact(e));
  if (name === 'RateLimitError') return new SandboxError('The sandbox service is busy. Try again shortly.', 429, 'rate_limited');
  if (name === 'AuthenticationError') {
    return byok
      ? new SandboxError('Your E2B key was rejected. Check it in Settings.', 400, 'bad_request')
      : new SandboxError('Sandboxes are not available right now.', 503, 'disabled');
  }
  return new SandboxError('The sandbox service failed. Try again.', 502, 'upstream');
}

function templateFor(kind: SandboxKind): string {
  const p = POLICY[kind];
  return (process.env[p.templateEnv] ?? '').trim() || p.defaultTemplate;
}

// 'dllm-desktop' may not be built yet: fall back to E2B's stock 'desktop'
// (8 vCPU / 8 GiB, 4x the cost) only when the env does not name a template.
let desktopFallbackUntil = 0;

function metadata(auth: SandboxAuth, kind: SandboxKind, conversationId: string, tag: string): Record<string, string> {
  const md: Record<string, string> = { app: APP_TAG, owner: auth.ownerHash, kind, conv: conversationId, v: METADATA_VERSION, rq: tag };
  if (auth.client && !auth.byok) md.ip = auth.client;
  return md;
}

function makeRef(kind: SandboxKind, id: string, owner: string, info: Pick<SandboxInfoLite, 'startedAt'> | null, now: number): SandboxRef {
  return {
    id,
    kind,
    token: signSandboxToken(id, owner, kind),
    status: 'ready',
    startedAt: info ? info.startedAt.getTime() : now,
    expiresAt: now + POLICY[kind].idleMs,
  };
}

/** Shared quota path: returns a retry's existing sandbox id, or null after making room. */
async function prepareCreate(
  backend: SandboxBackend,
  auth: SandboxAuth,
  kind: SandboxKind,
  tag: string,
): Promise<SandboxInfoLite | null> {
  const cfg = await getSandboxConfig();
  let running: SandboxInfoLite[];
  try {
    running = await listRunning(backend, auth.apiKey);
  } catch (e) {
    throw upstream(e, auth.byok);
  }
  const plan = planCapacity(running, {
    owner: auth.ownerHash,
    kind,
    requestTag: tag,
    maxRunning: cfg.maxRunning,
    // A BYOK key bills its owner; the global cap protects the server key.
    enforceCap: !auth.byok,
    client: auth.client,
  });
  if (plan.reuse) return plan.reuse;
  takeCreateToken(auth.ownerHash);
  for (const old of plan.replace) {
    try {
      if (kind === 'code') await backend.pause(auth.apiKey, old.sandboxId);
      else await backend.kill(auth.apiKey, old.sandboxId);
    } catch (e) {
      console.warn('[sandbox] could not replace previous sandbox:', redact(e));
    }
  }
  return null;
}

export async function createSandbox(
  auth: SandboxAuth,
  kind: SandboxKind,
  opts: { conversationId: string; requestId: string },
): Promise<{ sandbox: Sandbox; ref: SandboxRef }> {
  if (kind === 'desktop') {
    const { desktop, ref } = await createDesktop(auth, opts);
    return { sandbox: desktop, ref };
  }
  const backend = getBackend();
  const tag = requestTag(kind, opts.requestId);
  const reuse = await prepareCreate(backend, auth, kind, tag);
  const now = Date.now();
  let sandbox: Sandbox;
  try {
    sandbox = reuse
      ? await backend.connect(auth.apiKey, reuse.sandboxId, POLICY.code.idleMs)
      : await backend.createCode(auth.apiKey, {
          template: templateFor('code'),
          timeoutMs: POLICY.code.idleMs,
          metadata: metadata(auth, 'code', opts.conversationId, tag),
          idempotencyKey: idempotencyKey(auth.ownerHash, 'code', opts.requestId),
          lifecycle: { onTimeout: 'pause', autoResume: false, pausedRetentionMs: POLICY.code.pausedRetentionMs ?? undefined },
          network: CODE_NETWORK,
        });
  } catch (e) {
    if (isTemplateMissing(e)) {
      console.error('[sandbox] code template missing:', templateFor('code'));
      throw new SandboxError('The code sandbox template is not available yet.', 503, 'disabled');
    }
    throw upstream(e, auth.byok);
  }
  const ref = makeRef('code', sandbox.sandboxId, auth.ownerHash, reuse, now);
  ref.previewUrl = backend.previewUrl(sandbox, POLICY.code.publicPort);
  return { sandbox, ref };
}

export async function createDesktop(
  auth: SandboxAuth,
  opts: { conversationId: string; requestId: string },
): Promise<{ desktop: DesktopSandbox; ref: SandboxRef }> {
  const backend = getBackend();
  const tag = requestTag('desktop', opts.requestId);
  const reuse = await prepareCreate(backend, auth, 'desktop', tag);
  const now = Date.now();
  let desktop: DesktopSandbox;
  const envTemplate = (process.env[POLICY.desktop.templateEnv] ?? '').trim();
  const base = {
    timeoutMs: POLICY.desktop.idleMs,
    metadata: metadata(auth, 'desktop', opts.conversationId, tag),
    idempotencyKey: idempotencyKey(auth.ownerHash, 'desktop', opts.requestId),
    lifecycle: { onTimeout: 'kill' as const, autoResume: false },
    network: DESKTOP_NETWORK,
    resolution: DESKTOP_RESOLUTION,
  };
  try {
    if (reuse) {
      desktop = await backend.connectDesktop(auth.apiKey, reuse.sandboxId, POLICY.desktop.idleMs);
    } else {
      const preferred = envTemplate || POLICY.desktop.defaultTemplate;
      const useFallback = !envTemplate && Date.now() < desktopFallbackUntil;
      try {
        // The fallback template changes the request body, so it needs its own
        // idempotency key (E2B answers 409 for a reused key; verified live).
        desktop = await backend.createDesktop(
          auth.apiKey,
          useFallback ? { ...base, template: 'desktop', idempotencyKey: `${base.idempotencyKey}-fb` } : { ...base, template: preferred },
        );
      } catch (e) {
        if (envTemplate || useFallback || !isTemplateMissing(e)) throw e;
        console.warn(`[sandbox] template ${preferred} missing; falling back to stock 'desktop'`);
        desktopFallbackUntil = Date.now() + 10 * 60_000;
        desktop = await backend.createDesktop(auth.apiKey, { ...base, template: 'desktop', idempotencyKey: `${base.idempotencyKey}-fb` });
      }
    }
  } catch (e) {
    if (isTemplateMissing(e)) throw new SandboxError('The desktop sandbox template is not available yet.', 503, 'disabled');
    throw upstream(e, auth.byok);
  }
  const ref = makeRef('desktop', desktop.sandboxId, auth.ownerHash, reuse, now);
  try {
    ref.streamUrl = await backend.streamUrl(desktop, false);
  } catch (e) {
    await backend.kill(auth.apiKey, desktop.sandboxId).catch(() => {});
    throw upstream(e, auth.byok);
  }
  return { desktop, ref };
}

/** Token + metadata ownership check. Any failure is a 404. */
async function verifyOwned(
  auth: SandboxAuth,
  sandboxId: string,
  token: string,
  kind?: SandboxKind,
): Promise<{ kind: SandboxKind; info: SandboxInfoLite | null; backend: SandboxBackend }> {
  if (!SandboxIdSchema.safeParse(sandboxId).success) throw notFound();
  const k = kind ? (verifySandboxToken(token, sandboxId, auth.ownerHash, kind) ? kind : null) : tokenKind(token, sandboxId, auth.ownerHash);
  if (!k) throw notFound();
  const backend = getBackend();
  let info: SandboxInfoLite | null;
  try {
    info = await backend.getInfo(auth.apiKey, sandboxId);
  } catch (e) {
    throw upstream(e, auth.byok);
  }
  if (info && (info.metadata.app !== APP_TAG || info.metadata.owner !== auth.ownerHash || info.metadata.kind !== k)) {
    throw notFound();
  }
  return { kind: k, info, backend };
}

export async function connectOwned(auth: SandboxAuth, sandboxId: string, token: string, kind?: SandboxKind): Promise<Sandbox> {
  const v = await verifyOwned(auth, sandboxId, token, kind);
  if (!v.info) throw notFound();
  try {
    return await v.backend.connect(auth.apiKey, sandboxId, POLICY[v.kind].idleMs);
  } catch (e) {
    if (e instanceof SandboxError) throw e;
    if ((e as { name?: string })?.name === 'SandboxNotFoundError') throw notFound();
    throw upstream(e, auth.byok);
  }
}

export async function connectDesktop(auth: SandboxAuth, sandboxId: string, token: string): Promise<DesktopSandbox> {
  const v = await verifyOwned(auth, sandboxId, token, 'desktop');
  if (!v.info) throw notFound();
  try {
    return await v.backend.connectDesktop(auth.apiKey, sandboxId, POLICY.desktop.idleMs);
  } catch (e) {
    if (e instanceof SandboxError) throw e;
    if ((e as { name?: string })?.name === 'SandboxNotFoundError') throw notFound();
    throw upstream(e, false);
  }
}

export async function desktopStreamUrl(desktop: DesktopSandbox, interactive: boolean): Promise<string> {
  try {
    return await getBackend().streamUrl(desktop, interactive);
  } catch (e) {
    throw upstream(e, false);
  }
}

/** Connect + describe, for /api/sandbox/connect. */
export async function connectRef(auth: SandboxAuth, sandboxId: string, token: string, interactive = false): Promise<SandboxRef> {
  const v = await verifyOwned(auth, sandboxId, token);
  if (!v.info) throw notFound();
  const now = Date.now();
  if (v.kind === 'desktop') {
    const desktop = await connectDesktop(auth, sandboxId, token);
    const ref = makeRef('desktop', sandboxId, auth.ownerHash, null, now);
    const info = await v.backend.getInfo(auth.apiKey, sandboxId).catch(() => null);
    if (info) ref.startedAt = info.startedAt.getTime();
    ref.streamUrl = await desktopStreamUrl(desktop, interactive);
    return ref;
  }
  const sandbox = await connectOwned(auth, sandboxId, token, 'code');
  const ref = makeRef('code', sandboxId, auth.ownerHash, null, now);
  const info = await v.backend.getInfo(auth.apiKey, sandboxId).catch(() => null);
  if (info) ref.startedAt = info.startedAt.getTime();
  ref.previewUrl = v.backend.previewUrl(sandbox, POLICY.code.publicPort);
  return ref;
}

export async function heartbeatOwned(
  auth: SandboxAuth,
  sandboxId: string,
  token: string,
): Promise<{ status: 'ready' | 'paused' | 'killed'; expiresAt?: number; message?: string }> {
  const { kind, info, backend } = await verifyOwned(auth, sandboxId, token);
  if (!info) return { status: 'killed' };
  if (info.state === 'paused') return { status: 'paused' };
  const now = Date.now();
  // startedAt resets on every resume (verified live), so this caps one run.
  if (now - info.startedAt.getTime() > POLICY[kind].hardCapMs) {
    try {
      if (kind === 'code') await backend.pause(auth.apiKey, sandboxId);
      else await backend.kill(auth.apiKey, sandboxId);
    } catch (e) {
      throw upstream(e, auth.byok);
    }
    return kind === 'code'
      ? { status: 'paused', message: HARD_CAP_MESSAGE.code }
      : { status: 'killed', message: HARD_CAP_MESSAGE.desktop };
  }
  try {
    await backend.setTimeout(auth.apiKey, sandboxId, POLICY[kind].idleMs);
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name === 'SandboxNotFoundError' || (e instanceof SandboxError && e.status === 404)) return { status: 'killed' };
    throw upstream(e, auth.byok);
  }
  return { status: 'ready', expiresAt: now + POLICY[kind].idleMs };
}

export async function releaseOwned(auth: SandboxAuth, sandboxId: string, token: string, kill?: boolean): Promise<void> {
  const { kind, info, backend } = await verifyOwned(auth, sandboxId, token);
  if (!info) return;
  try {
    if (kill || kind === 'desktop') await backend.kill(auth.apiKey, sandboxId);
    else if (info.state === 'running') await backend.pause(auth.apiKey, sandboxId);
  } catch (e) {
    throw upstream(e, auth.byok);
  }
}

export async function touch(sandbox: Sandbox, kind: SandboxKind): Promise<void> {
  try {
    await sandbox.setTimeout(POLICY[kind].idleMs);
  } catch {
    /* best effort */
  }
}

/** Daily reaper over the server key's dllm-chat sandboxes. */
export async function reapSandboxes(apiKey: string, now = Date.now()): Promise<{ paused: number; killed: number; scanned: number }> {
  const backend = getBackend();
  const all = await backend.list(apiKey, { metadata: { app: APP_TAG }, state: ['running', 'paused'] });
  let paused = 0;
  let killed = 0;
  for (const info of all) {
    const action = reapDecision(info, now);
    try {
      if (action === 'pause') {
        await backend.pause(apiKey, info.sandboxId);
        paused++;
      } else if (action === 'kill') {
        await backend.kill(apiKey, info.sandboxId);
        killed++;
      }
    } catch (e) {
      console.warn('[sandbox-reap] action failed:', redact(e));
    }
  }
  return { paused, killed, scanned: all.length };
}

/** Running dllm-chat sandboxes on a key (for status). */
export async function countRunning(apiKey: string): Promise<number> {
  return (await listRunning(getBackend(), apiKey)).length;
}
