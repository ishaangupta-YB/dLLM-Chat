import 'server-only';
import { timingSafeEqual, createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { guard, jsonError } from '@/lib/server/guard';
import { hasRootSecret } from '@/lib/server/secrets';
import { getSandboxConfig } from './config';
import { todaySpendUsd } from './ledger';
import { isMockEnabled } from './mock';
import { ownerHash } from './ownership';
import { OwnerIdSchema, SANDBOX_HEADERS } from './types';

// Access gate for every sandbox route (plan.md 6.2): BYOK E2B key, or the
// server key behind SANDBOX_ACCESS_CODE / SANDBOX_OPEN=1 / config.open, then
// kill switch and daily budget for the server key.

export interface SandboxAuth {
  ownerId: string;
  ownerHash: string;
  apiKey: string;
  byok: boolean;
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
  const code = (process.env.SANDBOX_ACCESS_CODE ?? '').trim();
  const open = process.env.SANDBOX_OPEN === '1' || config.open;
  if (!open) {
    const given = (input.access ?? '').trim();
    if (!code || !given || !safeEqual(given, code)) {
      return fail(401, 'access_required', 'access_required', 'Sandboxes need an access code. Ask the owner, or add your own E2B key in Settings.');
    }
  }
  if (opts.skipLimits) return { ok: true, auth: { ownerId: owner.data, ownerHash: hash, apiKey: key, byok: false } };
  if (config.enabled === false) {
    return fail(503, 'disabled', 'kill_switch', 'Sandboxes are turned off right now. Try again later.');
  }
  if (todaySpendUsd() >= config.dailyBudgetUsd) {
    return fail(429, 'budget', 'budget', "Today's sandbox budget is used up. Try again tomorrow, or add your own E2B key in Settings.");
  }
  return { ok: true, auth: { ownerId: owner.data, ownerHash: hash, apiKey: key, byok: false } };
}

export function accessInputFromHeaders(req: NextRequest): AccessInput {
  return {
    owner: req.headers.get(SANDBOX_HEADERS.owner),
    access: req.headers.get(SANDBOX_HEADERS.access),
    e2bKey: req.headers.get(SANDBOX_HEADERS.e2bKey),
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

export async function authorizeOptional(req: NextRequest): Promise<SandboxAuth | null> {
  try {
    const c = await checkAccess(accessInputFromHeaders(req));
    return c.ok ? c.auth : null;
  } catch {
    return null;
  }
}
