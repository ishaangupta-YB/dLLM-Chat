import 'server-only';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { subkey } from '@/lib/server/secrets';
import { SANDBOX_KINDS, type SandboxKind } from './policy';

// Ownership without accounts (plan.md 6.1). The browser holds a random owner
// id; E2B only ever sees ownerHash. A sandbox token binds (id, ownerHash,
// kind) so a client cannot act on a sandbox it did not create, even if it
// guesses an id.

/** HMAC-SHA256(subkey('owner-hash'), ownerId) hex, first 32 chars. */
/** Keyed hash of the caller's IP, stored in sandbox metadata for the per-network cap (never the raw IP). */
export function clientHash(ip: string): string {
  return createHmac('sha256', subkey('owner-hash')).update(`ip\u0000${ip}`).digest('hex').slice(0, 24);
}

export function ownerHash(ownerId: string): string {
  return createHmac('sha256', subkey('owner-hash')).update(ownerId).digest('hex').slice(0, 32);
}

function tokenMac(sandboxId: string, owner: string, kind: SandboxKind): string {
  return createHmac('sha256', subkey('sandbox-token')).update(`${sandboxId}.${owner}.${kind}`).digest('base64url');
}

export function signSandboxToken(sandboxId: string, owner: string, kind: SandboxKind): string {
  return tokenMac(sandboxId, owner, kind);
}

export function verifySandboxToken(token: string, sandboxId: string, owner: string, kind: SandboxKind): boolean {
  if (typeof token !== 'string' || token.length === 0 || token.length > 256) return false;
  const got = Buffer.from(token, 'utf8');
  const want = Buffer.from(tokenMac(sandboxId, owner, kind), 'utf8');
  if (got.length !== want.length) return false;
  return timingSafeEqual(got, want);
}

/** Which kind a valid token was issued for, or null. */
export function tokenKind(token: string, sandboxId: string, owner: string): SandboxKind | null {
  for (const k of SANDBOX_KINDS) if (verifySandboxToken(token, sandboxId, owner, k)) return k;
  return null;
}

/**
 * Per-device secrets for the Android live view (view) and input (control)
 * server. 32 base64url chars (192 bits), derived from the root secret so any
 * serverless instance can rebuild the URLs without storing them.
 */
export function deviceTokens(sandboxId: string): { view: string; control: string } {
  const mk = (label: string) =>
    createHmac('sha256', subkey('sandbox-token')).update(`device\u0000${label}\u0000${sandboxId}`).digest('base64url').slice(0, 32);
  return { view: mk('view'), control: mk('control') };
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function derive(label: string, sandboxId: string): string {
  const d = createHmac('sha256', subkey('sandbox-token')).update(`vnc\u0000${label}\u0000${sandboxId}`).digest();
  // VNC auth only uses the first 8 characters of a password.
  let out = '';
  for (let i = 0; i < 8; i++) out += ALNUM[d[i] % ALNUM.length];
  return out;
}

/**
 * Deterministic per-desktop VNC passwords (full control and view only). Derived
 * from the root secret, so any serverless instance can rebuild the stream URL
 * after Desktop.connect without storing the password anywhere.
 */
export function vncPasswords(sandboxId: string): { full: string; view: string } {
  const full = derive('full', sandboxId);
  let view = derive('view', sandboxId);
  if (view === full) view = derive('view2', sandboxId);
  return { full, view };
}

/** E2B idempotency key: 1-255 chars of [a-z0-9-] (SDK rejects anything else). */
export function idempotencyKey(owner: string, kind: SandboxKind, requestId: string): string {
  return `${owner}-${requestTag(kind, requestId)}`;
}

/** Short tag for a create request, stored in metadata.rq to recognise retries. */
export function requestTag(kind: SandboxKind, requestId: string): string {
  return createHash('sha256').update(`${kind}:${requestId}`).digest('hex').slice(0, 24);
}
