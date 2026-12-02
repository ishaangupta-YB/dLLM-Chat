import 'server-only';
import { timingSafeEqual, createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { guard, jsonError } from '@/lib/server/guard';
import { hasRootSecret } from '@/lib/server/secrets';
import { getSandboxConfig } from './config';
import { todaySpendUsd } from './ledger';
import { isMockEnabled } from './mock';
import { clientHash, ownerHash } from './ownership';
import { OwnerIdSchema, SANDBOX_HEADERS } from './types';

// Access gate for every sandbox route (plan.md 6.2): BYOK E2B key, or the
// server key behind SANDBOX_ACCESS_CODE / SANDBOX_OPEN=1 / config.open, then
// kill switch and daily budget for the server key.

export interface SandboxAuth {
  ownerId: string;
  ownerHash: string;
  apiKey: string;
  byok: boolean;
  /** Keyed hash of the caller's IP (server key only), for the per-network cap. */
  client?: string;
  /** Extra sandbox metadata (e.g. src=mcp, mk=<key id>); keys must not collide with the built-in ones. */
  labels?: Record<string, string>;
}

export type AuthResult = { ok: true; auth: SandboxAuth } | { ok: false; response: Response };

export type AccessReason = 'no_key' | 'kill_switch' | 'access_required' | 'budget' | 'no_secret' | 'bad_owner';

export type AccessCheck =
  | { ok: true; auth: SandboxAuth }
  | { ok: false; status: number; code: string; reason: AccessReason; message: string };

export interface AccessInput {
  owner?: string | null;
  access?: string | null;
  e2bKey?: string | null;
  /** Caller IP as seen by the platform (Vercel sets x-forwarded-for / x-real-ip). */
  ip?: string | null;
}

const BYOK_RE = /^e2b_[A-Za-z0-9]{20,80}$/;

export function serverApiKey(): string | null {
  const k = (process.env.E2B_API_KEY || process.env.SANDBOX_KEY || '').trim();
  return k || null;
}

/** Constant-time string compare (hash first so lengths never leak). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

function fail(status: number, code: string, reason: AccessReason, message: string): AccessCheck {
  return { ok: false, status, code, reason, message };
}

/** The access decision without origin/rate checks (shared by routes, chat and beacons). */
/**
 * skipLimits: for release/kill, which only reduce spend, the kill switch and
 * budget do not apply (the access gate still does).
 */
export async function checkAccess(input: AccessInput, opts: { skipLimits?: boolean } = {}): Promise<AccessCheck> {
  const mock = isMockEnabled();
  if (!mock && process.env.NODE_ENV === 'production' && !hasRootSecret()) {
    return fail(503, 'disabled', 'no_secret', 'Sandboxes are not configured on this server.');
  }
  const owner = OwnerIdSchema.safeParse(input.owner ?? '');
  if (!owner.success) return fail(400, 'bad_request', 'bad_owner', 'Missing or invalid owner id.');
  const hash = ownerHash(owner.data);

  const byokKey = (input.e2bKey ?? '').trim();
  if (byokKey && BYOK_RE.test(byokKey)) {
    return { ok: true, auth: { ownerId: owner.data, ownerHash: hash, apiKey: byokKey, byok: true } };
  }

  const key = serverApiKey() ?? (mock ? 'mock' : null);
  if (!key) return fail(503, 'disabled', 'no_key', 'Sandboxes are not enabled on this server. Add your own E2B key in Settings.');

  const config = await getSandboxConfig();
  // The access code is optional: set it to restrict the server key to people
  // who have it. Without a code the server key is open to everyone, bounded by
  // the per-network, per-owner and global caps. SANDBOX_OPEN=0 closes it.
  const code = (process.env.SANDBOX_ACCESS_CODE ?? '').trim();
  const flag = (process.env.SANDBOX_OPEN ?? '').trim();
  const open = flag === '1' || config.open === true || (!code && flag !== '0');
  if (!open) {
    const given = (input.access ?? '').trim();
    if (!code || !given || !safeEqual(given, code)) {
      return fail(401, 'access_required', 'access_required', 'Sandboxes on this site need an access code. Enter it in Settings, or add your own E2B key.');
    }
  }
  const ip = (input.ip ?? '').trim();
  const client = ip && ip !== 'local' ? clientHash(ip) : undefined;
  const auth: SandboxAuth = { ownerId: owner.data, ownerHash: hash, apiKey: key, byok: false, client };
  if (opts.skipLimits) return { ok: true, auth };
  if (config.enabled === false) {
    return fail(503, 'disabled', 'kill_switch', 'Sandboxes are turned off right now. Try again later.');
  }
  if (todaySpendUsd() >= config.dailyBudgetUsd) {
    return fail(429, 'budget', 'budget', "Today's sandbox budget is used up. Try again tomorrow, or add your own E2B key in Settings.");
  }
  return { ok: true, auth };
}

export function accessInputFromHeaders(req: NextRequest): AccessInput {
  return {
    owner: req.headers.get(SANDBOX_HEADERS.owner),
    access: req.headers.get(SANDBOX_HEADERS.access),
    e2bKey: req.headers.get(SANDBOX_HEADERS.e2bKey),
    ip: req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || null,
  };
}

export function accessFailure(c: Extract<AccessCheck, { ok: false }>): Response {
  return jsonError(c.message, c.status, c.code);
}

export async function authorize(req: NextRequest, scope: string, limitPerMinute: number): Promise<AuthResult> {
  const blocked = guard(req, scope, limitPerMinute);
  if (blocked) return { ok: false, response: blocked };
  const c = await checkAccess(accessInputFromHeaders(req));
  if (!c.ok) return { ok: false, response: accessFailure(c) };
  return { ok: true, auth: c.auth };
}

/** checkAccess for a request, never throwing (config or secret problems become a 503 result). */
export async function checkRequestAccess(req: NextRequest): Promise<AccessCheck> {
  try {
    return await checkAccess(accessInputFromHeaders(req));
  } catch {
    return fail(503, 'disabled', 'no_key', 'Sandboxes are not available right now.');
  }
}

export async function authorizeOptional(req: NextRequest): Promise<SandboxAuth | null> {
  try {
    const c = await checkAccess(accessInputFromHeaders(req));
    return c.ok ? c.auth : null;
  } catch {
    return null;
  }
}
