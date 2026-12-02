import 'server-only';
import { NextResponse } from 'next/server';
import { jsonError } from '@/lib/server/guard';
import { SandboxError } from '@/lib/sandbox/server';
import { redact } from '@/lib/sandbox/client';

export const NO_STORE = { 'Cache-Control': 'no-store' } as const;

export function ok<T>(body: T, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** SandboxError -> its status; anything else -> generic 502, details only in (redacted) logs. */
export function errorResponse(e: unknown) {
  if (e instanceof SandboxError) {
    const res = jsonError(e.message, e.status, e.code);
    return res;
  }
  console.error('[sandbox] route error:', redact(e));
  return jsonError('The sandbox service failed. Try again.', 502, 'upstream');
}
