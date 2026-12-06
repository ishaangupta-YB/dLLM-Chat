// POST /api/kb/step: one streamed root-model step for the in-browser KB agent.
// The agent loop, tools and documents live in the browser; this route only
// proxies a single model call with server-side guards (lib/server/kb-guard.ts).
// No tool is executed here: tool calls are returned to the browser.
//
// Response: NDJSON, one KbStepEvent per line:
//   {t:'text'|'frame'} while streaming ({t:'ping'} every 4 s, {t:'warning'} on a
//   provider/model substitution), then one {t:'tool_call'} per complete
//   call, {t:'usage'}, {t:'finish', provider, model}; or {t:'error', retryable}.
// Pre-stream failures (origin, rate limit, size, schema) are a non-200 status
// whose body is a single {t:'error'} object.
import type { NextRequest } from 'next/server';
import { streamModelStep } from '@/lib/ai/model-client';
import type { ModelDelta } from '@/lib/ai/types';
import type { KbStepEvent } from '@/lib/kb/contracts';
import { KbStepRequestSchema, describeKbError, guardKbRequest } from '@/lib/server/kb-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const HEARTBEAT_MS = 4_000;

export async function POST(req: NextRequest) {
  const g = await guardKbRequest(req, 'step', KbStepRequestSchema);
  if (!g.ok) return g.response;
  const body = g.body;
  const toolNames = new Set((body.tools ?? []).map((t) => t.function.name));
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const emit = (e: KbStepEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(e) + '\n'));
        } catch {
          closed = true;
        }
      };
      // The browser treats silence as a stalled stream (8 s before the first
      // line, 10 s between lines). Reasoning and tool-call fragments are not
      // forwarded, so a ping keeps the line alive while the model works.
      const heartbeat = setInterval(() => emit({ t: 'ping' }), HEARTBEAT_MS);
      // Tool calls stream as fragments; the browser gets each call once, complete.
      const onDelta = (d: ModelDelta) => {
        if (d.type === 'text') emit({ t: 'text', v: d.v });
        else if (d.type === 'frame') emit({ t: 'frame', v: d.v, p: d.p });
        else if (d.type === 'warning') emit({ t: 'warning', message: d.message });
        else if (d.type === 'error') emit({ t: 'error', message: d.message, retryable: false });
      };
      try {
        const r = await streamModelStep({
          provider: body.provider,
          model: body.model,
          effort: body.effort,
          messages: body.messages,
          tools: body.tools?.length ? body.tools : undefined,
          toolChoice: body.tools?.length ? body.toolChoice : undefined,
          diffusing: body.diffusing,
          maxCompletionTokens: body.maxCompletionTokens,
          signal: req.signal,
          onDelta,
        });
        // Only calls to tools the browser offered (all allowlisted) go back.
        for (const c of r.toolCalls) {
          if (c.name && toolNames.has(c.name)) emit({ t: 'tool_call', id: c.id, name: c.name, args: c.args || '{}' });
        }
        emit({ t: 'usage', usage: r.usage });
        emit({ t: 'finish', reason: r.finishReason, provider: r.provider, model: r.model });
      } catch (err) {
        if (!req.signal.aborted) {
          const e = describeKbError(err);
          if (e.status === 500) console.error('[api/kb/step] unexpected error', (err as Error)?.name);
          emit({ t: 'error', message: e.message, retryable: e.retryable });
        }
      } finally {
        clearInterval(heartbeat);
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
