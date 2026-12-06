import 'server-only';

// Guards for /api/kb/step and /api/kb/call. The KB agent runs in the browser,
// so these routes are thin model proxies; what must still be enforced on the
// server is enforced here:
//   - same-origin (the shared check used by /api/chat, lib/server/guard.ts),
//   - per-IP token buckets (in-memory, PER SERVER INSTANCE: enough to stop one
//     client hammering the keys; use a shared store for a global limit),
//   - body byte caps (KB_LIMITS), counted while reading, not trusted from headers,
//   - zod validation of bodies, tool names from KB_TOOL_ALLOWLIST only,
//   - errors as one KbStepEvent-shaped object {t:'error', message, retryable}.
// Request bodies are never logged: they carry document snippets.
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getModelSpec } from '@/lib/ai/registry';
import { defaultModelFor } from '@/lib/ai/config';
import { DecisionQuestionSchema } from '@/lib/ai/decision';
import { UpstreamError, isAbortError } from '@/lib/ai/errors';
import { isRetryable } from '@/lib/ai/retry';
import { KB_LIMITS, KB_TOOL_ALLOWLIST, type KbCallRequest, type KbStepRequest } from '@/lib/kb/contracts';
import { isAllowedOrigin } from './guard';

// ---- Errors -----------------------------------------------------------------

export interface KbErrorBody {
  t: 'error';
  message: string;
  retryable: boolean;
}

export function kbError(message: string, status: number, retryable = false, headers: Record<string, string> = {}): Response {
  const body: KbErrorBody = { t: 'error', message, retryable };
  return new Response(JSON.stringify(body) + '\n', {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

/** Map any failure to a user-safe message and whether the client should retry. */
export function describeKbError(err: unknown): { message: string; retryable: boolean; status: number } {
  if (err instanceof UpstreamError) return { message: err.message, retryable: isRetryable(err), status: err.status };
  if (isAbortError(err)) return { message: 'The request was cancelled.', retryable: false, status: 499 };
  return { message: 'Unexpected server error.', retryable: true, status: 500 };
}

// ---- Token buckets ----------------------------------------------------------

export interface BucketSpec {
  /** Burst size. */
  capacity: number;
  /** Tokens added per second. */
  refillPerSec: number;
}

/** step: one request per agent turn; call: batched sub-calls and decisions. */
export const KB_BUCKETS = {
  step: { capacity: 20, refillPerSec: 2 },
  call: { capacity: 30, refillPerSec: 3 },
} as const satisfies Record<string, BucketSpec>;

/**
 * Operator override for self-hosted batch work (benchmarks): KB_RATE_SCALE=N
 * multiplies burst and refill of both buckets. It only ever raises the
 * limits (values below 1 or invalid are ignored) and is capped at 1000.
 */
export function kbBucket(scope: keyof typeof KB_BUCKETS): BucketSpec {
  const base = KB_BUCKETS[scope];
  const raw = Number(process.env.KB_RATE_SCALE);
  const scale = Number.isFinite(raw) && raw > 1 ? Math.min(raw, 1000) : 1;
  return scale === 1 ? base : { capacity: base.capacity * scale, refillPerSec: base.refillPerSec * scale };
}

const buckets = new Map<string, { tokens: number; at: number }>();
const MAX_BUCKETS = 10_000;

export function clientIp(req: NextRequest): string {
  return req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'local';
}

/** Take `cost` tokens from the caller's bucket. */
export function takeTokens(key: string, spec: BucketSpec, cost = 1, now = Date.now()): { ok: true } | { ok: false; retryAfterMs: number } {
  const b = buckets.get(key) ?? { tokens: spec.capacity, at: now };
  b.tokens = Math.min(spec.capacity, b.tokens + ((now - b.at) / 1000) * spec.refillPerSec);
  b.at = now;
  if (b.tokens < cost) {
    buckets.set(key, b);
    return { ok: false, retryAfterMs: Math.ceil(((cost - b.tokens) / spec.refillPerSec) * 1000) };
  }
  b.tokens -= cost;
  buckets.set(key, b);
  if (buckets.size > MAX_BUCKETS) {
    // Drop full (idle) buckets first; they carry no state worth keeping.
    for (const [k, v] of buckets) if (v.tokens + ((now - v.at) / 1000) * spec.refillPerSec >= spec.capacity) buckets.delete(k);
  }
  return { ok: true };
}

export function resetKbBuckets(): void {
  buckets.clear();
}

// ---- Body reading -----------------------------------------------------------

/** Read a JSON body, counting bytes as they arrive; never trusts Content-Length alone. */
export async function readCappedJson(req: NextRequest, maxBytes: number): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > maxBytes) return { ok: false, status: 413, message: 'Request body is too large.' };
  if (!req.body) return { ok: false, status: 400, message: 'Missing JSON body.' };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, message: 'Request body is too large.' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, message: 'Could not read the request body.' };
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, status: 400, message: 'Invalid JSON body.' };
  }
}

// ---- Schemas ------------------------------------------------------------------

const MAX_MESSAGES = 200;
const MAX_MESSAGE_CHARS = 400_000;
const MAX_TOOL_SCHEMA_BYTES = 8_000;
const ToolName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);

const ProviderSchema = z.enum(['mercury', 'cloudflare']);
const EffortSchema = z.enum(['instant', 'low', 'medium', 'high']);

/**
 * Only models the registry knows (or the operator configured) may be called:
 * an arbitrary id would let a client run any model on the server's account.
 */
export function isAllowedKbModel(model: string): boolean {
  return !!getModelSpec(model) || model === defaultModelFor('cloudflare', 'chat') || model === defaultModelFor('cloudflare', 'decision');
}
const ModelSchema = z
  .string()
  .max(128)
  .refine(isAllowedKbModel, { message: 'Unknown model.' });

const WireMessageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('system'), content: z.string().max(MAX_MESSAGE_CHARS) }),
  z.object({ role: z.literal('user'), content: z.string().max(MAX_MESSAGE_CHARS) }),
  z.object({
    role: z.literal('assistant'),
    content: z.string().max(MAX_MESSAGE_CHARS).nullable(),
    tool_calls: z
      .array(
        z.object({
          id: z.string().min(1).max(128),
          type: z.literal('function'),
          function: z.object({ name: ToolName, arguments: z.string().max(100_000) }),
        }),
      )
      .max(16)
      .optional(),
  }),
  z.object({ role: z.literal('tool'), tool_call_id: z.string().min(1).max(128), content: z.string().max(MAX_MESSAGE_CHARS) }),
]);

const ALLOWED_TOOLS: ReadonlySet<string> = new Set(KB_TOOL_ALLOWLIST);

const WireToolSchema = z.object({
  type: z.literal('function'),
  function: z.object({
    name: ToolName.refine((n) => ALLOWED_TOOLS.has(n), { message: 'Tool is not allowed in KB mode.' }),
    description: z.string().max(2_000),
    parameters: z
      .record(z.string(), z.unknown())
      .refine((p) => p.type === 'object', { message: 'Tool parameters must be an object schema.' })
      .refine((p) => JSON.stringify(p).length <= MAX_TOOL_SCHEMA_BYTES, { message: 'Tool parameter schema is too large.' }),
    strict: z.boolean().optional(),
  }),
});

export const KbStepRequestSchema = z
  .object({
    provider: ProviderSchema.optional(),
    model: ModelSchema,
    effort: EffortSchema.optional(),
    messages: z.array(WireMessageSchema).min(1).max(MAX_MESSAGES),
    tools: z
      .array(WireToolSchema)
      .max(KB_TOOL_ALLOWLIST.length)
      .refine((ts) => new Set(ts.map((t) => t.function.name)).size === ts.length, { message: 'Duplicate tool names.' })
      .optional(),
    toolChoice: z.enum(['auto', 'none', 'required']).optional(),
    diffusing: z.boolean().optional(),
    maxCompletionTokens: z.number().int().min(1).max(KB_LIMITS.maxCompletionTokens).optional(),
  })
  .strict() satisfies z.ZodType<KbStepRequest>;

const JsonSchemaObject = z
  .record(z.string(), z.unknown())
  .refine((s) => JSON.stringify(s).length <= 16_000, { message: 'Schema is too large.' });

const LlmItemSchema = z
  .object({
    id: z.string().min(1).max(64),
    system: z.string().max(KB_LIMITS.llmItemChars).optional(),
    prompt: z.string().min(1).max(KB_LIMITS.llmItemChars),
    schema: JsonSchemaObject.optional(),
    maxCompletionTokens: z.number().int().min(1).max(KB_LIMITS.maxCompletionTokens).optional(),
  })
  .refine((i) => (i.system?.length ?? 0) + i.prompt.length <= KB_LIMITS.llmItemChars, { message: 'Item is too long.' });

export const KbCallRequestSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('llm'),
      provider: ProviderSchema.optional(),
      model: ModelSchema.optional(),
      effort: EffortSchema.optional(),
      items: z
        .array(LlmItemSchema)
        .min(1)
        .max(KB_LIMITS.llmItemsPerCall)
        .refine((items) => new Set(items.map((i) => i.id)).size === items.length, { message: 'Duplicate item ids.' }),
    })
    .strict(),
  z
    .object({
      kind: z.literal('decide'),
      provider: ProviderSchema.optional(),
      state: z.string().max(KB_LIMITS.decideStateChars),
      questions: z
        .array(DecisionQuestionSchema)
        .min(1)
        .max(KB_LIMITS.decideQuestions)
        .refine((qs) => new Set(qs.map((q) => q.id)).size === qs.length, { message: 'Duplicate question ids.' }),
    })
    .strict(),
]) satisfies z.ZodType<KbCallRequest>;

// ---- Entry point ------------------------------------------------------------

export type KbScope = keyof typeof KB_BUCKETS;

const BODY_CAPS: Record<KbScope, number> = { step: KB_LIMITS.stepBodyBytes, call: KB_LIMITS.callBodyBytes };

/**
 * Origin, rate limit, size cap and schema, in that order (cheapest first).
 * `cost` lets a batched call pay for its size after validation.
 */
export async function guardKbRequest<T>(
  req: NextRequest,
  scope: KbScope,
  schema: z.ZodType<T>,
  cost: (body: T) => number = () => 1,
): Promise<{ ok: true; body: T } | { ok: false; response: Response }> {
  if (!isAllowedOrigin(req)) return { ok: false, response: kbError('Forbidden origin.', 403) };
  const key = `kb:${scope}:${clientIp(req)}`;
  const spec = kbBucket(scope);
  const first = takeTokens(key, spec);
  if (!first.ok) return { ok: false, response: rateLimited(first.retryAfterMs) };

  const raw = await readCappedJson(req, BODY_CAPS[scope]);
  if (!raw.ok) return { ok: false, response: kbError(raw.message, raw.status) };
  const parsed = schema.safeParse(raw.value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    return { ok: false, response: kbError(`Invalid request. ${where}${issue?.message ?? ''}`.trim(), 400) };
  }
  const extra = Math.max(0, cost(parsed.data) - 1);
  if (extra > 0) {
    const more = takeTokens(key, spec, extra);
    if (!more.ok) return { ok: false, response: rateLimited(more.retryAfterMs) };
  }
  return { ok: true, body: parsed.data };
}

function rateLimited(retryAfterMs: number): Response {
  const secs = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return kbError(`Too many requests. Try again in ${secs}s.`, 429, true, { 'Retry-After': String(secs) });
}
