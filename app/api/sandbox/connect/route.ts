import type { NextRequest } from 'next/server';
import { jsonError, readJson } from '@/lib/server/guard';
import { authorize, connectRef } from '@/lib/sandbox/server';
import { ConnectBodySchema, type SandboxInfoResponse } from '@/lib/sandbox/types';
import { errorResponse, ok } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const a = await authorize(req, 'sandbox-connect', 30);
  if (!a.ok) return a.response;
  const parsed = ConnectBodySchema.safeParse(await readJson(req, 2_000));
  if (!parsed.success) return jsonError('Invalid request.', 400, 'bad_request');
  try {
    const ref = await connectRef(a.auth, parsed.data.sandboxId, parsed.data.token, parsed.data.interactive === true);
    const body: SandboxInfoResponse = { sandbox: ref };
    return ok(body);
  } catch (e) {
    return errorResponse(e);
  }
}
