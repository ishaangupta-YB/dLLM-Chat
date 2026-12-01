import type { NextRequest } from 'next/server';
import { jsonError } from '@/lib/server/guard';
import { safeEqual, serverApiKey } from '@/lib/sandbox/access';
import { redact } from '@/lib/sandbox/client';
import { isMockEnabled } from '@/lib/sandbox/mock';
import { reapSandboxes } from '@/lib/sandbox/server';
import { ok } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Daily backstop (vercel.json cron). Vercel sends Authorization: Bearer
 * ${CRON_SECRET}. Only ever uses the server key.
 */
export async function GET(req: NextRequest) {
  const secret = (process.env.CRON_SECRET ?? '').trim();
  if (!secret) return jsonError('Reaper is not configured.', 503, 'disabled');
  const header = req.headers.get('authorization') ?? '';
  if (!safeEqual(header, `Bearer ${secret}`)) return jsonError('Unauthorized.', 401, 'unauthorized');
  const key = serverApiKey() ?? (isMockEnabled() ? 'mock' : null);
  if (!key) return ok({ paused: 0, killed: 0, scanned: 0 });
  try {
    const result = await reapSandboxes(key);
    console.log(`[sandbox-reap] scanned=${result.scanned} paused=${result.paused} killed=${result.killed}`);
    return ok(result);
  } catch (e) {
    console.error('[sandbox-reap] failed:', redact(e));
    return jsonError('Reaper failed.', 502, 'upstream');
  }
}
