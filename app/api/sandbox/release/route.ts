import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { guard, jsonError, readJson } from '@/lib/server/guard';
import { accessFailure, accessInputFromHeaders, checkAccess } from '@/lib/sandbox/access';
import { releaseOwned } from '@/lib/sandbox/server';
import { ReleaseBodySchema } from '@/lib/sandbox/types';
import { errorResponse, ok } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// sendBeacon cannot set headers, so a text/plain body may carry them in `auth`.
const BeaconAuthSchema = z
  .object({
    owner: z.string().max(128),
    access: z.string().max(256).optional().nullable(),
    e2bKey: z.string().max(256).optional().nullable(),
  })
  .optional();

const BodySchema = ReleaseBodySchema.extend({ auth: BeaconAuthSchema });

export async function POST(req: NextRequest) {
  const blocked = guard(req, 'sandbox-release', 30);
  if (blocked) return blocked;
  const parsed = BodySchema.safeParse(await readJson(req, 4_000));
  if (!parsed.success) return jsonError('Invalid request.', 400, 'bad_request');
  const fromHeaders = accessInputFromHeaders(req);
  const input = fromHeaders.owner ? fromHeaders : (parsed.data.auth ?? {});
  const c = await checkAccess(input, { skipLimits: true });
  if (!c.ok) return accessFailure(c);
  try {
    await releaseOwned(c.auth, parsed.data.sandboxId, parsed.data.token, parsed.data.kill === true);
    return ok({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
