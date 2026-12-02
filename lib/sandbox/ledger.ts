import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import { estimateCostUsd } from './policy';

// In-memory daily spend (UTC day) fed by E2B lifecycle webhooks. Per server
// instance and lost on restart: it is a brake against runaway use, not
// accounting. The E2B console spend limit is the real backstop.

const MAX_SEEN = 5000;
let day = '';
let total = 0;
const seen = new Map<string, string>(); // event id -> day

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function roll(now: number): void {
  const d = utcDay(now);
  if (d !== day) {
    day = d;
    total = 0;
    for (const [k, v] of seen) if (v !== d) seen.delete(k);
  }
}

export interface ExecutionRecord {
  /** Webhook event id, used to ignore redelivered events. */
  eventId?: string;
  seconds: number;
  cpuCount: number;
  memoryMB: number;
}

/** Add one execution to today's total. Returns its cost, or null for a redelivered event. */
export function recordExecution(rec: ExecutionRecord, now = Date.now()): number | null {
  roll(now);
  if (rec.eventId) {
    if (seen.has(rec.eventId)) return null;
    if (seen.size >= MAX_SEEN) seen.delete(seen.keys().next().value as string);
    seen.set(rec.eventId, day);
  }
  const usd = estimateCostUsd(rec.seconds, rec.cpuCount, rec.memoryMB);
  if (Number.isFinite(usd) && usd > 0) total += usd;
  return usd;
}

export function todaySpendUsd(now = Date.now()): number {
  roll(now);
  return total;
}

/** Tests only. */
export function resetLedger(): void {
  day = '';
  total = 0;
  seen.clear();
}

/**
 * E2B webhook signature: base64(sha256(secret + rawBody)) without '=' padding.
 * Compared in constant time; a padded header is accepted too.
 */
export function verifyE2bSignature(secret: string, rawBody: string, header: string | null): boolean {
  if (!secret || !header) return false;
  const want = Buffer.from(createHash('sha256').update(secret + rawBody, 'utf8').digest('base64').replace(/=+$/, ''), 'utf8');
  const got = Buffer.from(header.trim().replace(/=+$/, ''), 'utf8');
  if (got.length !== want.length) return false;
  return timingSafeEqual(got, want);
}

/**
 * Signature secret, entered as the webhook's signature secret in the E2B
 * console (or `signatureSecret` via the API). WEBHOOK_KEY is preferred;
 * E2B_WEBHOOK_SECRET is the older name.
 */
export function webhookSecret(): string {
  return (process.env.WEBHOOK_KEY || process.env.E2B_WEBHOOK_SECRET || '').trim();
}
