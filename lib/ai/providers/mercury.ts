import 'server-only';

// Mercury (Inception) adapter. Builds chat-completions bodies with the
// Mercury-only fields (diffusing, realtime, reasoning_effort "instant") and
// parses the SSE stream with the shared OpenAI parser, which keeps the live
// quirks the old inline parser in runAgent handled (see openai-sse.ts).
// Transport (key, base URL, header timeout, error mapping) stays in
// lib/server/inception.ts.
//
// Only `inceptionFetch` is imported from the transport: unit tests replace
// that module with a stub exporting just inceptionFetch and UpstreamError.
import { inceptionFetch } from '@/lib/server/inception';
import { mercuryConfigured } from '../config';
import { mapEffort, specFor } from '../registry';
import type { ChatRequest, CompletionResult, ModelDelta, ModelProvider } from '../types';
import type { ProviderExtras } from './extras';
import { parseCompletion, parseOpenAiStream } from './openai-sse';

/** Mercury resets out-of-range temperatures with a warning; clamp instead (documented 0.5–1.0). */
export const MERCURY_TEMPERATURE = { min: 0.5, max: 1 } as const;

export function buildMercuryBody(req: ChatRequest & ProviderExtras, stream: boolean): Record<string, unknown> {
  const spec = specFor(req.model);
  const body: Record<string, unknown> = { model: req.model };
  const effort = mapEffort(req.model, req.effort);
  if (effort) body.reasoning_effort = effort;
  if (req.maxCompletionTokens) body.max_completion_tokens = req.maxCompletionTokens;
  if (typeof req.temperature === 'number') {
    body.temperature = Math.min(MERCURY_TEMPERATURE.max, Math.max(MERCURY_TEMPERATURE.min, req.temperature));
  }
  Object.assign(body, req.extra);
  body.messages = req.messages;
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
    // diffusing without stream is a 400 (diffusing_not_supported).
    if (req.diffusing && spec.caps.diffusion) body.diffusing = true;
  }
  if (req.tools?.length) {
    body.tools = req.tools;
    body.tool_choice = req.toolChoice ?? 'auto';
  }
  if (req.responseFormat) body.response_format = req.responseFormat;
  return body;
}

export class MercuryProvider implements ModelProvider {
  readonly id = 'mercury' as const;

  available(): boolean {
    return mercuryConfigured();
  }

  async *streamChat(req: ChatRequest & ProviderExtras): AsyncGenerator<ModelDelta> {
    const res = await inceptionFetch('/chat/completions', buildMercuryBody(req, true), req.signal);
    if (!res.body) return;
    yield* parseOpenAiStream(res.body, { diffusing: !!req.diffusing && specFor(req.model).caps.diffusion });
  }

  async complete(req: ChatRequest & ProviderExtras): Promise<CompletionResult> {
    // Non-streamed: Mercury structured outputs were only verified this way.
    const res = await inceptionFetch('/chat/completions', buildMercuryBody(req, false), req.signal);
    const r = parseCompletion(await res.json());
    return { text: r.text, toolCalls: r.toolCalls, usage: r.usage, finishReason: r.finishReason };
  }
}
