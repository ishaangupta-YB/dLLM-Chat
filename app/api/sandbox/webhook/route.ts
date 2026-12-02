import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { jsonError } from '@/lib/server/guard';
import { recordExecution, todaySpendUsd, verifyE2bSignature, webhookSecret } from '@/lib/sandbox/ledger';
import { APP_TAG, SANDBOX_KINDS } from '@/lib/sandbox/policy';
import { ok } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BYTES = 64_000;

// E2B lifecycle webhook, payload version v2 (docs: sandbox/lifecycle-events-webhooks).
// killed and paused events carry event_data.execution {vcpu_count, memory_mb,
// execution_time (ms)}. Retries reuse the event id, so it is the dedupe key.
const EventSchema = z.object({
  id: z.string().min(1).max(200),
  version: z.string().max(20).optional(),
  type: z.string().regex(/^sandbox\.lifecycle\.[a-z_]{1,40}$/),
  timestamp: z.string().max(64).optional(),
  event_data: z
    .object({
      sandbox_metadata: z.record(z.string(), z.string()).optional().nullable(),
      execution: z
        .object({
          vcpu_count: z.number().nonnegative().max(1024),
          memory_mb: z.number().nonnegative().max(4_194_304),
          execution_time: z.number().nonnegative().max(31 * 24 * 3_600_000),
        })
        .optional()
        .nullable(),
      kill_reason: z.string().max(40).optional().nullable(),
      pause_mode: z.string().max(40).optional().nullable(),
    })
    .passthrough()
    .optional()
    .nullable(),
});

const SAFE_TOKEN = /^[a-z_]{1,40}$/;

/** Only events from the current UTC day count toward today's budget (also caps replay of old bodies). */
function isToday(ts: string | undefined, now: number): boolean {
  if (!ts) return true;
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return true;
  return new Date(t).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10);
}

export async function POST(req: NextRequest) {
  const secret = webhookSecret();
  if (!secret) return jsonError('Webhook is not configured.', 503, 'disabled');
  if (Number(req.headers.get('content-length') ?? '0') > MAX_BYTES) return jsonError('Too large.', 413, 'too_large');
  const sigVersion = req.headers.get('e2b-signature-version');
  if (sigVersion && sigVersion.trim() !== 'v1') return jsonError('Unsupported signature version.', 400, 'bad_request');
  const raw = await req.text();
  if (raw.length > MAX_BYTES) return jsonError('Too large.', 413, 'too_large');
  // Verify against the raw body, before any parsing.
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
  const label = ev.type.slice('sandbox.lifecycle.'.length);
  const exec = ev.event_data?.execution;
  if ((label === 'killed' || label === 'paused') && exec && isToday(ev.timestamp, Date.now())) {
    const seconds = exec.execution_time / 1000;
    const usd = recordExecution({ eventId: ev.id, seconds, cpuCount: exec.vcpu_count, memoryMB: exec.memory_mb });
    if (usd === null) return ok({ ok: true, duplicate: true });
    const md = ev.event_data?.sandbox_metadata ?? {};
    const mine = md.app === APP_TAG;
    const kind = mine && (SANDBOX_KINDS as readonly string[]).includes(md.kind ?? '') ? md.kind : '-';
    const reason = ev.event_data?.kill_reason ?? ev.event_data?.pause_mode ?? '';
    const why = SAFE_TOKEN.test(reason) ? reason : '-';
    // Never log owner hashes or sandbox ids (an id opens its public preview).
    console.log(
      `[sandbox-cost] event=${label} app=${mine ? 'dllm-chat' : 'other'} kind=${kind} reason=${why} seconds=${seconds.toFixed(1)} vcpu=${exec.vcpu_count} memMB=${exec.memory_mb} usd=${usd.toFixed(5)} todayUsd=${todaySpendUsd().toFixed(4)}`,
    );
  }
  return ok({ ok: true });
}
