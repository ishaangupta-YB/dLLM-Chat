import type { NextRequest } from 'next/server';
import { jsonError, readJson } from '@/lib/server/guard';
import { authorize, heartbeatOwned } from '@/lib/sandbox/server';
import { RefBodySchema } from '@/lib/sandbox/types';
import { errorResponse, ok } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const a = await authorize(req, 'sandbox-heartbeat', 30);
  if (!a.ok) return a.response;
  const parsed = RefBodySchema.safeParse(await readJson(req, 2_000));
  if (!parsed.success) return jsonError('Invalid request.', 400, 'bad_request');
  try {
    return ok(await heartbeatOwned(a.auth, parsed.data.sandboxId, parsed.data.token));
  } catch (e) {
    return errorResponse(e);
  }
}
