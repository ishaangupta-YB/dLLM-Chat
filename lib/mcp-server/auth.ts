import 'server-only';
// API keys and session handles for the public MCP server (/api/mcp).
//
// Keys: MCP_API_KEYS (comma separated) plus the owner's built-in tester key.
// The repo is public, so the built-in key is stored only as a salted scrypt
// hash (never in plain text); MCP_DISABLE_DEFAULT_KEY=1 turns it off. Failed
// attempts are rate-limited per IP before any hashing (see protocol.ts).
// Each key gets a stable, non-reversible id (HMAC with the root secret) used
// for quotas and to bind session handles, so a session id is useless with any
// other key.
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { subkey } from '@/lib/server/secrets';
import { SandboxIdSchema } from '@/lib/sandbox/types';

const KEY_RE = /^[\x21-\x7e]{6,200}$/;

/** Configured keys (trimmed, deduplicated, printable ASCII, 6-200 chars). */
export function configuredKeys(): string[] {
  const raw = process.env.MCP_API_KEYS ?? '';
  return [...new Set(raw.split(',').map((k) => k.trim()).filter((k) => KEY_RE.test(k)))];
}

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Constant-time match against every configured key (no early exit). Returns the key or null. */
export function matchKey(presented: string, keys = configuredKeys()): string | null {
  if (!presented || !KEY_RE.test(presented)) return null;
  const p = digest(presented);
  let found: string | null = null;
  for (const k of keys) if (timingSafeEqual(p, digest(k)) && presented.length === k.length) found = k;
  return found;
}

/** Built-in tester key: scrypt(N=2^15, r=8, p=1) of the key with this salt. */
let DEFAULT_KEY = {
  salt: Buffer.from('wXIJxEd9Il3F4w7lbXUQ0w', 'base64url'),
  hash: Buffer.from('Uwga1Xi1-smvx6ceyM_ccu5GftNN0J2YlTXR556F-lA', 'base64url'),
};

/** Tests only: replace the built-in key (tests must never contain the real one). */
export function setDefaultKeyForTests(key: string): void {
  const salt = randomBytes(16);
  DEFAULT_KEY = { salt, hash: scryptSync(key, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }) };
  verified.clear();
}
const verified = new Map<string, true>(); // sha256(key) -> verified (avoid ~100 ms scrypt per request)

export function defaultKeyEnabled(): boolean {
  return process.env.MCP_DISABLE_DEFAULT_KEY !== '1';
}

/** Is this the built-in tester key? Slow on purpose (scrypt); positive results are cached. */
export function matchDefaultKey(presented: string): boolean {
  if (!defaultKeyEnabled() || !KEY_RE.test(presented) || presented.length > 64) return false;
  const id = digest(presented).toString('hex');
  if (verified.has(id)) return true;
  const h = scryptSync(presented, DEFAULT_KEY.salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  if (!timingSafeEqual(h, DEFAULT_KEY.hash)) return false;
  verified.set(id, true);
  return true;
}

/** Any accepted key: MCP_API_KEYS first (fast), then the built-in key. Returns the key or null. */
export function authenticate(presented: string | null): string | null {
  if (!presented) return null;
  return matchKey(presented) ?? (matchDefaultKey(presented) ? presented : null);
}

/** True when at least one key can authenticate. */
export function anyKeyConfigured(): boolean {
  return configuredKeys().length > 0 || defaultKeyEnabled();
}

/** "Bearer <key>" -> key. Keys never travel in query strings (spec: MUST NOT). */
export function bearer(header: string | null): string | null {
  const m = header?.match(/^Bearer\s+(\S+)\s*$/i);
  return m ? m[1] : null;
}

/** Stable 16-char id for a key (quotas, logs, session binding). */
export function keyId(key: string): string {
  return createHmac('sha256', subkey('owner-hash')).update(`mcp-key\u0000${key}`).digest('base64url').slice(0, 16).replace(/[^A-Za-z0-9]/g, 'x');
}

/** Sandbox owner id for one MCP browser session (OwnerIdSchema: 32-64 [A-Za-z0-9_-]). */
export function sessionOwner(kid: string, nonce: string): string {
  return `mcp-${kid}-${nonce}`;
}

export function newNonce(): string {
  return randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 16);
}

function sessionSig(kid: string, sandboxId: string, nonce: string): string {
  return createHmac('sha256', subkey('sandbox-token')).update(`mcp-session\u0000${kid}\u0000${sandboxId}\u0000${nonce}`).digest('base64url').slice(0, 32);
}

/** Opaque handle the caller passes back to continue in the same browser. */
export function encodeSession(kid: string, sandboxId: string, nonce: string): string {
  return `bs_${sandboxId}.${nonce}.${sessionSig(kid, sandboxId, nonce)}`;
}

/** Verify a handle against the caller's key id. null when malformed or bound to another key. */
export function decodeSession(kid: string, handle: unknown): { sandboxId: string; nonce: string } | null {
  if (typeof handle !== 'string' || handle.length > 200 || !handle.startsWith('bs_')) return null;
  const [sandboxId, nonce, sig] = handle.slice(3).split('.');
  if (!sandboxId || !nonce || !sig || !SandboxIdSchema.safeParse(sandboxId).success || !/^[A-Za-z0-9]{16}$/.test(nonce)) return null;
  const want = Buffer.from(sessionSig(kid, sandboxId, nonce));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return { sandboxId, nonce };
}
