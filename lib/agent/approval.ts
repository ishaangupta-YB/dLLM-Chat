import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { subkey } from '@/lib/server/secrets';

// Stateless, signed approval round trips (plan.md 6.4). The server signs what
// it is about to do; the client can only echo the token back with
// approved true/false. Payload binds tool, args, owner and conversation and
// expires after APPROVAL_TTL_MS. Replays inside the TTL are blocked per
// instance by a small used-set (best effort; there is no DB by design).

export const APPROVAL_TTL_MS = 10 * 60_000;
const MAX_ARGS_CHARS = 4000;

export interface ApprovalPayload {
  v: 1;
  /** Tool name to execute on approval (may be a subagent tool, e.g. browser_click). */
  tool: string;
  /** JSON string of the exact arguments. */
  args: string;
  /** Short title shown on the card, echoed into the model context on resume. */
  title: string;
  /** sha256-derived owner hash (lib/sandbox/ownership.ts ownerHash). */
  owner: string;
  conv: string;
  /** Sandbox the action targets, if any. */
  sid?: string;
  exp: number;
  nonce: string;
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

function mac(body: string): string {
  return createHmac('sha256', subkey('approval')).update(body).digest('base64url');
}

export function signApproval(p: Omit<ApprovalPayload, 'v' | 'exp' | 'nonce'>, now = Date.now()): string {
  if (p.args.length > MAX_ARGS_CHARS) throw new Error('Arguments too large to approve.');
  const nonce = createHmac('sha256', subkey('approval')).update(`${now}:${Math.random()}`).digest('base64url').slice(0, 16);
  const body = b64(JSON.stringify({ ...p, v: 1, exp: now + APPROVAL_TTL_MS, nonce } satisfies ApprovalPayload));
  return `${body}.${mac(body)}`;
}

const used = new Map<string, number>();

export type VerifyResult = { ok: true; payload: ApprovalPayload } | { ok: false; error: string };

/** Verify signature, expiry, owner and conversation. consume=true marks it used. */
export function verifyApproval(
  token: string,
  expect: { owner: string; conv: string },
  opts: { consume?: boolean; now?: number } = {},
): VerifyResult {
  const now = opts.now ?? Date.now();
  if (typeof token !== 'string' || token.length > 12_000) return { ok: false, error: 'Malformed approval.' };
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return { ok: false, error: 'Malformed approval.' };
  const body = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1));
  const want = Buffer.from(mac(body));
  if (sig.length !== want.length || !timingSafeEqual(sig, want)) return { ok: false, error: 'Invalid approval.' };
  let p: ApprovalPayload;
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'Malformed approval.' };
  }
  if (p.v !== 1 || typeof p.exp !== 'number') return { ok: false, error: 'Malformed approval.' };
  if (p.exp < now) return { ok: false, error: 'This approval expired. Ask again.' };
  if (p.owner !== expect.owner || p.conv !== expect.conv) return { ok: false, error: 'Invalid approval.' };
  for (const [k, exp] of used) if (exp < now) used.delete(k);
  if (used.has(p.nonce)) return { ok: false, error: 'This approval was already used.' };
  if (opts.consume) used.set(p.nonce, p.exp);
  return { ok: true, payload: p };
}
