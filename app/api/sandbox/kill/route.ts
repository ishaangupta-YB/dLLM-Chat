import type { NextRequest } from 'next/server';
import { guard, jsonError, readJson } from '@/lib/server/guard';
import { accessFailure, accessInputFromHeaders, checkAccess } from '@/lib/sandbox/access';
import { releaseOwned } from '@/lib/sandbox/server';
import { RefBodySchema } from '@/lib/sandbox/types';
import { errorResponse, ok } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const blocked = guard(req, 'sandbox-kill', 20);
  if (blocked) return blocked;
  // Killing only reduces spend: kill switch and budget do not block it.
  const c = await checkAccess(accessInputFromHeaders(req), { skipLimits: true });
  if (!c.ok) return accessFailure(c);
  const parsed = RefBodySchema.safeParse(await readJson(req, 2_000));
  if (!parsed.success) return jsonError('Invalid request.', 400, 'bad_request');
  try {
    await releaseOwned(c.auth, parsed.data.sandboxId, parsed.data.token, true);
    return ok({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
