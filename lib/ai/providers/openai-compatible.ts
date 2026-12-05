import 'server-only';

// Generic adapter for OpenAI-compatible chat-completions APIs (Cloudflare
// Workers AI is the preset in ./cloudflare.ts). Differences from Mercury it
// absorbs:
//   - max_completion_tokens is always sent: some backends default to a tiny
//     budget, and reasoning tokens are paid from it first;
//   - efforts are mapped per model (registry), and omitted where unsupported;
//   - json_schema cannot stream on Workers AI, so a structured request is run
//     non-streamed and replayed as deltas;
//   - "JSON Mode couldn't be met" falls back to json_object with the schema in
//     the prompt, then to prompted JSON; callers zod-validate (and repair) anyway;
//   - Mercury-only fields (diffusing, realtime, extras) are never sent.
import { postJson } from '../http';
import { UpstreamError } from '../errors';
import { clampMaxTokens, mapEffort, specFor } from '../registry';
import type { ChatRequest, CompletionResult, ModelDelta, ModelProvider, ProviderId, ResponseFormat, WireMessage } from '../types';
import type { ProviderExtras } from './extras';
import { completionToDeltas, parseCompletion, parseOpenAiStream } from './openai-sse';

export interface OpenAiCompatibleOptions {
  id: ProviderId;
  /** Human name used in error messages. */
  label: string;
  /** Base URL (…/v1) and bearer token, or null when not configured. Read per call. */
  config: () => { baseUrl: string; token: string } | null;
  fetchImpl?: typeof fetch;
  /** Header timeouts: streamed responses send headers fast; non-streamed ones wait for the whole answer. */
  streamHeadersTimeoutMs?: number;
  completeHeadersTimeoutMs?: number;
}

const JSON_MODE_FAILURE = /json mode couldn'?t be met|json[_ ]?schema|response_format|structured output/i;

/** Did the backend refuse or fail the structured-output mode itself? */
export function isJsonModeFailure(err: unknown): boolean {
  const s = (err as { status?: unknown }).status;
  const message = String((err as { message?: unknown })?.message ?? '');
  return typeof s === 'number' && s >= 400 && JSON_MODE_FAILURE.test(message);
}

function schemaInstruction(rf: ResponseFormat): string {
  const schema = rf.type === 'json_schema' ? `\nIt must match this JSON schema:\n${JSON.stringify(rf.json_schema.schema)}` : '';
  return `Reply with a single JSON object and nothing else (no prose, no code fences).${schema}`;
}

/** Put the JSON instruction in the system message (or add one) for the degraded modes. */
function withJsonInstruction(messages: WireMessage[], rf: ResponseFormat): WireMessage[] {
  const note = schemaInstruction(rf);
  const i = messages.findIndex((m) => m.role === 'system');
  if (i === -1) return [{ role: 'system', content: note }, ...messages];
  const copy = [...messages];
  copy[i] = { role: 'system', content: `${(messages[i] as { content: string }).content}\n\n${note}` };
  return copy;
}

export class OpenAiCompatibleProvider implements ModelProvider {
  readonly id: ProviderId;

  constructor(private readonly o: OpenAiCompatibleOptions) {
    this.id = o.id;
  }

  available(): boolean {
    return this.o.config() !== null;
  }

  buildBody(req: ChatRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.model,
      // Some backends reject `content: null` on assistant tool-call turns; "" is accepted everywhere.
      messages: req.messages.map((m) => (m.role === 'assistant' && m.content === null ? { ...m, content: '' } : m)),
      max_completion_tokens: clampMaxTokens(req.model, req.maxCompletionTokens),
    };
    const effort = mapEffort(req.model, req.effort);
    if (effort) body.reasoning_effort = effort;
    if (typeof req.temperature === 'number') body.temperature = req.temperature;
    if (req.tools?.length && specFor(req.model).caps.tools) {
      body.tools = req.tools;
      body.tool_choice = req.toolChoice ?? 'auto';
    }
    if (req.responseFormat) body.response_format = req.responseFormat;
    if (stream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    return body;
  }

  private post(body: Record<string, unknown>, signal: AbortSignal | undefined, stream: boolean): Promise<Response> {
    const cfg = this.o.config();
    if (!cfg) {
      const err = new UpstreamError(`The ${this.o.label} is not configured on this server.`, 503, 'provider_unavailable');
      err.provider = this.id;
      return Promise.reject(err);
    }
    return postJson({
      url: `${cfg.baseUrl}/chat/completions`,
      headers: { Authorization: `Bearer ${cfg.token}` },
      body,
      signal,
      headersTimeoutMs: stream ? (this.o.streamHeadersTimeoutMs ?? 30_000) : (this.o.completeHeadersTimeoutMs ?? 55_000),
      provider: this.id,
      label: this.o.label,
      fetchImpl: this.o.fetchImpl,
    });
  }

  async *streamChat(req: ChatRequest & ProviderExtras): AsyncGenerator<ModelDelta> {
    if (req.responseFormat && !specFor(req.model).caps.jsonSchemaStreaming) {
      yield* completionToDeltas(await this.completeWithWarning(req));
      return;
    }
    const res = await this.post(this.buildBody(req, true), req.signal, true);
    if (!res.body) return;
    yield* parseOpenAiStream(res.body, { diffusing: false });
  }

  async complete(req: ChatRequest & ProviderExtras): Promise<CompletionResult> {
    const r = await this.completeWithWarning(req);
    return { text: r.text, toolCalls: r.toolCalls, usage: r.usage, finishReason: r.finishReason };
  }

  private async completeWithWarning(req: ChatRequest): Promise<CompletionResult & { warning?: string }> {
    const once = async (r: ChatRequest) => parseCompletion(await (await this.post(this.buildBody(r, false), r.signal, false)).json());
    const rf = req.responseFormat;
    if (!rf) return once(req);
    try {
      return await once(req);
    } catch (err) {
      if (!isJsonModeFailure(err)) throw err;
    }
    // Degrade: json_object + schema in the prompt, then prompted JSON only.
    const prompted = withJsonInstruction(req.messages, rf);
    if (rf.type === 'json_schema') {
      try {
        return await once({ ...req, messages: prompted, responseFormat: { type: 'json_object' } });
      } catch (err) {
        if (!isJsonModeFailure(err)) throw err;
      }
    }
    return once({ ...req, messages: prompted, responseFormat: undefined });
  }
}
