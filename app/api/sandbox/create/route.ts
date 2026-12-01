import type { NextRequest } from 'next/server';
import { jsonError, readJson } from '@/lib/server/guard';
import { authorize, createDesktop, createSandbox } from '@/lib/sandbox/server';
import { CreateBodySchema, type SandboxInfoResponse } from '@/lib/sandbox/types';
import { errorResponse, ok } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const a = await authorize(req, 'sandbox-create', 10);
  if (!a.ok) return a.response;
  const parsed = CreateBodySchema.safeParse(await readJson(req, 2_000));
  if (!parsed.success) return jsonError('Invalid request.', 400, 'bad_request');
  const { kind, conversationId, requestId } = parsed.data;
  try {
    const { ref } =
      kind === 'desktop'
        ? await createDesktop(a.auth, { conversationId, requestId })
        : await createSandbox(a.auth, 'code', { conversationId, requestId });
    const body: SandboxInfoResponse = { sandbox: ref };
    return ok(body);
  } catch (e) {
    return errorResponse(e);
  }
}
