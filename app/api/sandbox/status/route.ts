import type { NextRequest } from 'next/server';
import { guard } from '@/lib/server/guard';
import { accessInputFromHeaders, checkAccess } from '@/lib/sandbox/access';
import { redact } from '@/lib/sandbox/client';
import { getSandboxConfig } from '@/lib/sandbox/config';
import { countRunning } from '@/lib/sandbox/server';
import type { SandboxFeatureStatus } from '@/lib/sandbox/types';
import { ok } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Short memo so page loads do not each hit Sandbox.list.
let runningMemo: { key: string; value: number; at: number } | null = null;

async function running(apiKey: string): Promise<number> {
  const now = Date.now();
  const tag = apiKey.slice(-6);
  if (runningMemo && runningMemo.key === tag && now - runningMemo.at < 15_000) return runningMemo.value;
  const value = await countRunning(apiKey);
  runningMemo = { key: tag, value, at: now };
  return value;
}

/** Feature status. Works without access and never fails on config problems. */
export async function POST(req: NextRequest) {
  const blocked = guard(req, 'sandbox-status', 30);
  if (blocked) return blocked;
  const computerUse = Boolean((process.env.ANTHROPIC_API_KEY ?? '').trim());
  let maxRunning = 0;
  try {
    const cfg = await getSandboxConfig();
    maxRunning = cfg.maxRunning;
    const c = await checkAccess(accessInputFromHeaders(req));
    if (!c.ok) {
      const reason: SandboxFeatureStatus['reason'] =
        c.reason === 'kill_switch' || c.reason === 'access_required' || c.reason === 'budget' ? c.reason : 'no_key';
      // Anonymous visitors never trigger an E2B call.
      return ok<SandboxFeatureStatus>({ enabled: false, reason, computerUse, running: 0, maxRunning });
    }
    const n = c.auth.byok ? 0 : await running(c.auth.apiKey).catch((e) => {
      console.warn('[sandbox-status] list failed:', redact(e));
      return 0;
    });
    return ok<SandboxFeatureStatus>({ enabled: true, computerUse, running: n, maxRunning: c.auth.byok ? 0 : maxRunning });
  } catch (e) {
    console.warn('[sandbox-status] failed:', redact(e));
    return ok<SandboxFeatureStatus>({ enabled: false, reason: 'no_key', computerUse, running: 0, maxRunning });
  }
}
