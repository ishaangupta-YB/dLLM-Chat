// POST /api/kb/call: batched sub-LLM calls or one decision request for the
// in-browser KB agent. JSON in, JSON out (KbCallRequest → KbCallResponse);
// no tools, no streaming.
//   llm:    items run with bounded concurrency; each may carry a JSON schema
//           (strict structured output, zod-validated, one repair turn). A
//           failed item is reported in its result, never fails the batch.
//   decide: Mercury Decide when available, else chat + strict JSON.
// Guards (origin, buckets, caps, schema) live in lib/server/kb-guard.ts.
import type { NextRequest } from 'next/server';
import { completeChat, completeJson, resolveModel, type StepResult } from '@/lib/ai/model-client';
import { getDecisionProvider } from '@/lib/ai/decision';
import type { ProviderId, WireMessage } from '@/lib/ai/types';
import type { KbCallRequest, KbCallResponse, KbLlmItem } from '@/lib/kb/contracts';
import { KbCallRequestSchema, describeKbError, guardKbRequest, kbError } from '@/lib/server/kb-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Parallel model calls per request: fast enough for llm_map, gentle on provider rate limits. */
const LLM_CONCURRENCY = 6;
const DEFAULT_ITEM_TOKENS = 4_096;

type LlmRequest = Extract<KbCallRequest, { kind: 'llm' }>;
type LlmResult = Extract<KbCallResponse, { kind: 'llm' }>['results'][number];

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function runItem(item: KbLlmItem, body: LlmRequest, signal: AbortSignal): Promise<{ result: LlmResult; served?: StepResult }> {
  const messages: WireMessage[] = [
    ...(item.system ? [{ role: 'system' as const, content: item.system }] : []),
    { role: 'user', content: item.prompt },
  ];
  const req = {
    provider: body.provider,
    model: body.model,
    effort: body.effort ?? 'instant',
    messages,
    maxCompletionTokens: item.maxCompletionTokens ?? DEFAULT_ITEM_TOKENS,
    signal,
  };
  try {
    if (item.schema) {
      const r = await completeJson(req, { schema: item.schema, name: 'result' });
      return { result: { id: item.id, ok: true, text: r.text, json: r.json, usage: r.usage }, served: r };
    }
    const r = await completeChat(req);
    return { result: { id: item.id, ok: true, text: r.text, usage: r.usage }, served: r };
  } catch (err) {
    if (signal.aborted) throw err;
    return { result: { id: item.id, ok: false, error: describeKbError(err).message } };
  }
}

export async function POST(req: NextRequest) {
  const g = await guardKbRequest(req, 'call', KbCallRequestSchema, (b) => (b.kind === 'llm' ? Math.ceil(b.items.length / LLM_CONCURRENCY) : 1));
  if (!g.ok) return g.response;
  const body = g.body;

  try {
    if (body.kind === 'decide') {
      const r = await getDecisionProvider(body.provider).ask({ state: body.state, questions: body.questions, signal: req.signal });
      const res: KbCallResponse = { kind: 'decide', engine: r.engine, answers: r.answers, ...(r.usage ? { usage: r.usage } : {}), ms: r.ms };
      return json(res);
    }

    const ran = await mapLimit(body.items, LLM_CONCURRENCY, (item) => runItem(item, body, req.signal));
    // Report who actually served the batch (failover can change it); fall back to the resolution.
    const served = ran.find((r) => r.served)?.served;
    const fallback = served ? null : resolveModel(body.model, { provider: body.provider });
    const provider: ProviderId = served?.provider ?? fallback!.provider.id;
    const model = served?.model ?? fallback!.model;
    const res: KbCallResponse = { kind: 'llm', results: ran.map((r) => r.result), provider, model };
    return json(res);
  } catch (err) {
    if (req.signal.aborted) return new Response(null, { status: 499 });
    const e = describeKbError(err);
    if (e.status === 500) console.error('[api/kb/call] unexpected error', (err as Error)?.name);
    return kbError(e.message, e.status >= 400 && e.status < 600 ? e.status : 502, e.retryable);
  }
}

function json(body: KbCallResponse): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
