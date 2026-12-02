import 'server-only';
import { realBackend, SandboxError, type SandboxBackend, type SandboxInfoLite } from './client';
import { mockBackend, isMockEnabled } from './mock';
import { APP_TAG, CREATE_BURST, CREATE_WINDOW_MS, MAX_PER_CLIENT, METADATA_VERSION, POLICY, SANDBOX_KINDS, type SandboxKind } from './policy';

// Quotas (plan.md section 5): per-owner create bucket, global running cap,
// one active sandbox per owner per kind. Plus the reaper's pure decision.

let override: SandboxBackend | null = null;

export function getBackend(): SandboxBackend {
  if (override) return override;
  return isMockEnabled() ? mockBackend : realBackend;
}

/** Tests only. */
export function setBackendForTests(b: SandboxBackend | null): void {
  override = b;
}

// ---- per-owner create bucket (in memory, per instance) ----
const createLog = new Map<string, number[]>();

/** Records a create attempt; throws 429 when the owner is over CREATE_BURST per CREATE_WINDOW_MS. */
export function takeCreateToken(owner: string, now = Date.now()): void {
  const recent = (createLog.get(owner) ?? []).filter((t) => now - t < CREATE_WINDOW_MS);
  if (recent.length >= CREATE_BURST) {
    const retry = Math.ceil((CREATE_WINDOW_MS - (now - recent[0])) / 1000);
    createLog.set(owner, recent);
    throw new SandboxError(`Too many new sandboxes. Try again in ${Math.max(1, retry)}s.`, 429, 'rate_limited');
  }
  recent.push(now);
  createLog.set(owner, recent);
  if (createLog.size > 5000) {
    for (const [k, v] of createLog) if (!v.some((t) => now - t < CREATE_WINDOW_MS)) createLog.delete(k);
  }
}

/** Tests only. */
export function resetCreateBuckets(): void {
  createLog.clear();
}

export interface CapacityPlan {
  /** Same owner + kind sandbox created by this very request (retry): reuse it. */
  reuse: SandboxInfoLite | null;
  /** Same owner + kind sandboxes to pause (code) or kill (desktop) first. */
  replace: SandboxInfoLite[];
  running: number;
}

/**
 * Decide what a create needs: reuse a retry's sandbox, replace the owner's
 * running sandbox of the same kind, or refuse when the global cap is reached.
 * The cap counts only after replacements (they free a slot).
 */
export function planCapacity(
  running: SandboxInfoLite[],
  opts: { owner: string; kind: SandboxKind; requestTag: string; maxRunning: number; enforceCap: boolean; client?: string },
): CapacityPlan {
  const mine = running.filter((s) => s.metadata.owner === opts.owner && s.metadata.kind === opts.kind);
  const reuse = mine.find((s) => s.metadata.rq === opts.requestTag) ?? null;
  if (reuse) return { reuse, replace: [], running: running.length };
  const after = running.length - mine.length;
  if (opts.enforceCap && opts.client) {
    // Owner ids are generated in the browser, so cap per network too.
    const net = running.filter((s) => s.metadata.ip === opts.client && !mine.includes(s)).length;
    if (net >= MAX_PER_CLIENT) {
      throw new SandboxError(
        'Too many sandboxes are running from your network. Close one, or try again in a few minutes.',
        429,
        'quota',
      );
    }
  }
  if (opts.enforceCap && after >= opts.maxRunning) {
    throw new SandboxError(
      'All sandboxes are busy right now. Try again in a few minutes.',
      429,
      'quota',
    );
  }
  return { reuse: null, replace: mine, running: after };
}

export async function listRunning(backend: SandboxBackend, apiKey: string): Promise<SandboxInfoLite[]> {
  return backend.list(apiKey, { metadata: { app: APP_TAG }, state: ['running'] });
}

export type ReapAction = 'pause' | 'kill' | null;

/** What the daily reaper does with one dllm-chat sandbox. */
export function reapDecision(info: SandboxInfoLite, now = Date.now()): ReapAction {
  if (info.metadata.app !== APP_TAG) return null;
  const kind = info.metadata.kind;
  if (!kind || !(SANDBOX_KINDS as readonly string[]).includes(kind) || info.metadata.v !== METADATA_VERSION) return 'kill';
  const policy = POLICY[kind as SandboxKind];
  if (policy.onTimeout === 'kill') {
    if (info.state === 'paused') return 'kill';
    return now - info.startedAt.getTime() > policy.hardCapMs ? 'kill' : null;
  }
  if (info.state === 'running' && now - info.startedAt.getTime() > policy.hardCapMs) return 'pause';
  return null;
}
