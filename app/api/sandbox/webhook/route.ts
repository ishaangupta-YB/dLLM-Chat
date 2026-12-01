import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { jsonError } from '@/lib/server/guard';
import { recordExecution, todaySpendUsd, verifyE2bSignature } from '@/lib/sandbox/ledger';
import { APP_TAG } from '@/lib/sandbox/policy';
import { ok } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BYTES = 64_000;

// E2B lifecycle webhook (docs: sandbox/lifecycle-events-webhooks). killed and
// paused events carry event_data.execution {vcpu_count, memory_mb,
// execution_time (ms)}. Redeliveries share the event id.
const EventSchema = z.object({
  id: z.string().max(200).optional(),
  type: z.string().max(100),
  event_data: z
    .object({
      sandbox_metadata: z.record(z.string(), z.string()).optional().nullable(),
      execution: z
        .object({
          vcpu_count: z.number().nonnegative(),
          memory_mb: z.number().nonnegative(),
          execution_time: z.number().nonnegative(),
        })
        .optional()
        .nullable(),
    })
    .passthrough()
    .optional()
    .nullable(),
});

export async function POST(req: NextRequest) {
  const secret = (process.env.E2B_WEBHOOK_SECRET ?? '').trim();
  if (!secret) return jsonError('Webhook is not configured.', 503, 'disabled');
  if (Number(req.headers.get('content-length') ?? '0') > MAX_BYTES) return jsonError('Too large.', 413, 'too_large');
  const raw = await req.text();
  if (raw.length > MAX_BYTES) return jsonError('Too large.', 413, 'too_large');
  if (!verifyE2bSignature(secret, raw, req.headers.get('e2b-signature'))) {
    return jsonError('Invalid signature.', 401, 'unauthorized');
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return jsonError('Invalid payload.', 400, 'bad_request');
  }
  const parsed = EventSchema.safeParse(json);
  // Acknowledge anything signed so E2B does not retry events we do not use.
  if (!parsed.success) return ok({ ok: true });
  const ev = parsed.data;
  const label = ev.type.replace(/^sandbox\.lifecycle\./, '');
  const exec = ev.event_data?.execution;
  if ((label === 'killed' || label === 'paused') && exec) {
    const seconds = exec.execution_time / 1000;
    const usd = recordExecution({ eventId: ev.id, seconds, cpuCount: exec.vcpu_count, memoryMB: exec.memory_mb });
    const md = ev.event_data?.sandbox_metadata ?? {};
    const app = md.app === APP_TAG ? 'dllm-chat' : 'other';
    const kind = md.app === APP_TAG && (md.kind === 'code' || md.kind === 'desktop') ? md.kind : '-';
    // No owner ids or sandbox ids in logs.
    console.log(
      `[sandbox-cost] event=${label} app=${app} kind=${kind} seconds=${seconds.toFixed(1)} vcpu=${exec.vcpu_count} memMB=${exec.memory_mb} usd=${usd.toFixed(5)} todayUsd=${todaySpendUsd().toFixed(4)}`,
    );
  }
  return ok({ ok: true });
}
