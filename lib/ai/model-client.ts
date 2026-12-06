import 'server-only';

// The one place the server talks to models.
//
//   resolveModel(id)        which provider + model actually serves a request
//   streamModelStep(req)    one streamed chat step → {text, toolCalls, usage, finishReason}
//   completeChat(req)       one non-streamed call (structured output, titles, sub-calls)
//   completeJson(req, opts) completeChat + JSON parse + validation + one repair
//
// Reliability rules (lib/ai/retry.ts): transient failures (408/429/5xx/network)
// are retried with full-jitter backoff (3 attempts); then, and for "gone"
// failures (404/410/no credentials/Mercury shutdown), the request fails over
// to the fallback provider. A streamed step never retries or fails over once
// it has produced output (text, frame or tool call): the client has already
// rendered it, and a second answer would duplicate or contradict it.
// Request bodies and message contents are never logged.
import type { ReasoningEffort } from '@/lib/types';
import type { MessageUsage } from '@/lib/types';
import { defaultModelFor, fallbackProviderId, primaryProviderId, providerConfigured } from './config';
import { UpstreamError, isAbortError, upstreamStatus } from './errors';
import { parseModelJson, validatorFromJsonSchema, type JsonValidator } from './json';
import { MercuryProvider } from './providers/mercury';
import { createCloudflareProvider } from './providers/cloudflare';
import type { ProviderExtras } from './providers/extras';
import { getModelSpec, providerOfModel, specFor, type ModelSpec } from './registry';
import { RETRY, isGone, isRetryable, retryDelay, shouldFailover, sleep, withRetry } from './retry';
import type { ChatRequest, CompletionResult, ModelDelta, ModelProvider, ProviderId, ToolCall, WireMessage } from './types';

// ---- Providers ------------------------------------------------------------

const providers = new Map<ProviderId, ModelProvider>();

function createProvider(id: ProviderId): ModelProvider {
  return id === 'mercury' ? new MercuryProvider() : createCloudflareProvider();
}

/** The provider instance for an id (default: MODEL_PROVIDER). */
export function getProvider(id?: ProviderId): ModelProvider {
  const pid = id ?? primaryProviderId();
  let p = providers.get(pid);
  if (!p) {
    p = createProvider(pid);
    providers.set(pid, p);
  }
  return p;
}

/** Test seam: replace (or with undefined, reset) a provider instance. */
export function setProviderForTests(id: ProviderId, provider: ModelProvider | undefined): void {
  if (provider) providers.set(id, provider);
  else providers.delete(id);
}

// ---- Provider health (per server instance) --------------------------------

// After a failover we skip the failed provider for a while so every request
// does not pay for retries against an API that is down or gone. In-memory and
// per instance by design: a cold instance simply re-probes.
const GONE_COOLDOWN_MS = 10 * 60_000;
const TRANSIENT_COOLDOWN_MS = 30_000;
const downUntil = new Map<ProviderId, number>();

function markDown(id: ProviderId, err: unknown): void {
  downUntil.set(id, Date.now() + (isGone(err, id) ? GONE_COOLDOWN_MS : TRANSIENT_COOLDOWN_MS));
}

function isDown(id: ProviderId): boolean {
  const until = downUntil.get(id);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  downUntil.delete(id);
  return false;
}

export function resetProviderHealth(): void {
  downUntil.clear();
}

// ---- Model resolution -----------------------------------------------------

export type ModelRole = 'chat' | 'decision';

export interface ResolvedModel {
  provider: ModelProvider;
  model: string;
  spec: ModelSpec;
  /** Set when the requested model was replaced; shown to the user as a warning. */
  note?: string;
}

const PROVIDER_LABEL: Record<ProviderId, string> = { mercury: 'Mercury', cloudflare: 'Cloudflare Workers AI' };

function resolved(provider: ProviderId, model: string, note?: string): ResolvedModel {
  return { provider: getProvider(provider), model, spec: specFor(model), ...(note ? { note } : {}) };
}

/**
 * Which provider and model serve a request.
 *   - no model → the provider's (or MODEL_PROVIDER's) default for the role;
 *   - a Mercury model while MODEL_PROVIDER is not mercury → the primary's
 *     default (the operator moved traffic off Mercury; code mode hard-codes
 *     mercury-3, so this is what makes the switch complete);
 *   - a model whose provider has no credentials → the primary's default;
 *   - otherwise the model as asked.
 */
export function resolveModel(modelId?: string, opts: { provider?: ProviderId; role?: ModelRole } = {}): ResolvedModel {
  const role = opts.role ?? 'chat';
  const primary = primaryProviderId();
  const wanted = opts.provider && providerConfigured(opts.provider) ? opts.provider : undefined;
  const modelProvider = modelId ? providerOfModel(modelId) : undefined;

  if (!modelId || !modelProvider) {
    const p = wanted ?? primary;
    return resolved(p, defaultModelFor(p, role));
  }
  if (wanted && wanted !== modelProvider) return resolved(wanted, defaultModelFor(wanted, role));
  const name = getModelSpec(modelId)?.name ?? modelId;
  if (modelProvider === 'mercury' && primary !== 'mercury' && !wanted) {
    return resolved(primary, defaultModelFor(primary, role));
  }
  if (!providerConfigured(modelProvider) && modelProvider !== primary && providerConfigured(primary)) {
    const fallback = defaultModelFor(primary, role);
    return resolved(primary, fallback, `${name} is not configured on this server; using ${specFor(fallback).name}.`);
  }
  return resolved(modelProvider, modelId);
}

/** Primary candidate first, then the other provider's default model (if configured). */
function candidates(req: StepRequest): ResolvedModel[] {
  const role = req.role ?? 'chat';
  const first = resolveModel(req.model, { provider: req.provider, role });
  const list = [first];
  if (req.failover !== false) {
    // FALLBACK_PROVIDER backs up the primary; a request that already runs on
    // the fallback provider (an explicitly chosen model) is backed up by the primary.
    const configured = fallbackProviderId();
    const other = configured === first.provider.id ? primaryProviderId() : configured;
    if (other && other !== first.provider.id && providerConfigured(other)) list.push(resolved(other, defaultModelFor(other, role)));
  }
  // Skip a provider that recently failed over, while the alternative is healthy.
  if (list.length > 1 && isDown(list[0].provider.id) && !isDown(list[1].provider.id)) {
    const [down, up] = list;
    return [{ ...up, note: failoverNote(down, up) }, down];
  }
  return list;
}

/** Adapt a request to the model that will actually run it. */
function adapt(req: StepRequest, c: ResolvedModel, original: boolean): ChatRequest & ProviderExtras {
  const caps = c.spec.caps;
  return {
    model: c.model,
    messages: req.messages,
    tools: caps.tools ? req.tools : undefined,
    toolChoice: caps.tools ? req.toolChoice : undefined,
    responseFormat: caps.jsonSchema || req.responseFormat?.type !== 'json_schema' ? req.responseFormat : { type: 'json_object' },
    effort: req.effort,
    // The original model gets the budget as asked; a substitute gets it clamped to its limits.
    maxCompletionTokens: original ? req.maxCompletionTokens : Math.min(req.maxCompletionTokens ?? c.spec.defaultMaxTokens, caps.maxOutputTokens),
    temperature: req.temperature,
    diffusing: !!req.diffusing && caps.diffusion,
    signal: req.signal,
    // Extras are provider-specific (e.g. Mercury `realtime`): only for the provider they were written for.
    extra: original ? req.extra : undefined,
  };
}

function describe(err: unknown): string {
  const s = upstreamStatus(err);
  return s !== undefined ? `HTTP ${s}` : String((err as { code?: unknown })?.code ?? 'network');
}

function failoverNote(from: ResolvedModel, to: ResolvedModel): string {
  return `${PROVIDER_LABEL[from.provider.id]} is unavailable; answering with ${to.spec.name}.`;
}

// ---- Streaming step -------------------------------------------------------

export interface StepRequest extends Omit<ChatRequest, 'model'>, ProviderExtras {
  /** Model id; omitted = the provider's default for `role`. */
  model?: string;
  /** Force a provider (KB routes); otherwise inferred from the model id. */
  provider?: ProviderId;
  /** Picks the fallback/default model: chat → CLOUDFLARE_MODEL, decision → CLOUDFLARE_DECISION_MODEL. */
  role?: ModelRole;
  /** Default true. */
  failover?: boolean;
  /** Every normalised delta, in order (text, frames, tool-call fragments, usage, warnings). */
  onDelta?: (d: ModelDelta) => void;
}

export interface StepResult extends CompletionResult {
  provider: ProviderId;
  model: string;
  /** true when the fallback provider produced this result. */
  failedOver: boolean;
}

const OUTPUT_DELTAS: ReadonlySet<ModelDelta['type']> = new Set(['text', 'frame', 'tool_call']);

function emptyUsage(): MessageUsage {
  return { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, serverLatencyMs: 0 };
}

export function addUsage(a: MessageUsage, b: MessageUsage): MessageUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0),
    cachedTokens: (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0),
    serverLatencyMs: (a.serverLatencyMs ?? 0) + (b.serverLatencyMs ?? 0),
  };
}

/** Folds deltas into a step result. */
class StepAccumulator {
  text = '';
  usage = emptyUsage();
  finishReason: string | null = null;
  produced = false;
  private calls = new Map<number, ToolCall>();
  private realIds = new Set<number>();

  add(d: ModelDelta): void {
    if (OUTPUT_DELTAS.has(d.type)) this.produced = true;
    switch (d.type) {
      case 'text':
        this.text += d.v;
        break;
      case 'frame':
        // Diffusion frames replace the whole canvas.
        this.text = d.v;
        break;
      case 'tool_call': {
        // Indices are already unique per call (the provider parser re-numbers
        // Mercury's reused index 0), so fragments simply concatenate.
        let c = this.calls.get(d.index);
        if (!c) {
          c = { id: d.id || `call_${d.index}_${Date.now().toString(36)}`, name: '', args: '' };
          this.calls.set(d.index, c);
          if (d.id) this.realIds.add(d.index);
        } else if (d.id && !this.realIds.has(d.index)) {
          c.id = d.id;
          this.realIds.add(d.index);
        }
        if (d.name) c.name += d.name;
        if (d.args) c.args += d.args;
        break;
      }
      case 'usage':
        // Last report wins: some OpenAI-compatible backends repeat cumulative
        // usage on several chunks; Mercury sends it once at the end.
        this.usage = d.usage;
        break;
      case 'finish':
        this.finishReason = d.reason;
        break;
    }
  }

  toolCalls(): ToolCall[] {
    return [...this.calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
  }
}

/**
 * Stream one model step. Deltas go to `onDelta` as they arrive; the promise
 * resolves with the folded result. Throws UpstreamError when every candidate
 * failed (or when a failure happened after output started).
 */
export async function streamModelStep(req: StepRequest): Promise<StepResult> {
  const list = candidates(req);
  const emit = req.onDelta ?? (() => {});
  const first = list[0];
  if (first.note) emit({ type: 'warning', message: first.note });
  let lastErr: unknown;

  for (let ci = 0; ci < list.length; ci++) {
    const c = list[ci];
    if (ci > 0) emit({ type: 'warning', message: failoverNote(list[ci - 1], c) });
    for (let attempt = 0; attempt < RETRY.attempts; attempt++) {
      const acc = new StepAccumulator();
      try {
        for await (const d of c.provider.streamChat(adapt(req, c, ci === 0))) {
          acc.add(d);
          emit(d);
        }
        if (ci > 0) markDown(list[0].provider.id, lastErr);
        return { text: acc.text, toolCalls: acc.toolCalls(), usage: acc.usage, finishReason: acc.finishReason, provider: c.provider.id, model: c.model, failedOver: ci > 0 };
      } catch (err) {
        lastErr = err;
        if (isAbortError(err) || req.signal?.aborted || acc.produced) throw err;
        if (!isRetryable(err) || attempt === RETRY.attempts - 1) break;
        await sleep(retryDelay(err, attempt), req.signal);
      }
    }
    if (!shouldFailover(lastErr, c.provider.id) || ci === list.length - 1) break;
    console.warn(`[ai] ${c.provider.id} failed (${describe(lastErr)}); failing over to ${list[ci + 1].provider.id}`);
  }
  throw lastErr ?? new UpstreamError('No model provider is available.', 503, 'provider_unavailable');
}

// ---- Non-streamed calls ---------------------------------------------------

export type CompleteRequest = Omit<StepRequest, 'onDelta' | 'diffusing'>;

/** One non-streamed call with the same retry/failover rules as streamModelStep. */
export async function completeChat(req: CompleteRequest): Promise<StepResult> {
  const list = candidates(req);
  let lastErr: unknown;
  for (let ci = 0; ci < list.length; ci++) {
    const c = list[ci];
    try {
      const r = await withRetry(() => c.provider.complete(adapt(req, c, ci === 0)), req.signal);
      if (ci > 0) markDown(list[0].provider.id, lastErr);
      return { ...r, provider: c.provider.id, model: c.model, failedOver: ci > 0 };
    } catch (err) {
      lastErr = err;
      if (isAbortError(err) || req.signal?.aborted) throw err;
      if (!shouldFailover(err, c.provider.id) || ci === list.length - 1) break;
      console.warn(`[ai] ${c.provider.id} failed (${describe(err)}); failing over to ${list[ci + 1].provider.id}`);
    }
  }
  throw lastErr ?? new UpstreamError('No model provider is available.', 503, 'provider_unavailable');
}

export interface JsonOptions<T> {
  /** JSON schema for strict structured output; omitted = json_object mode. */
  schema?: Record<string, unknown>;
  /** Schema name sent upstream ([a-zA-Z0-9_-]). */
  name?: string;
  /** Extra validation after the schema check; throw to trigger the repair. */
  validate?: JsonValidator<T>;
  /** Reshape the parsed value before the schema check (e.g. rewrap a near-miss shape). */
  preprocess?: (value: unknown) => unknown;
}

/**
 * completeChat with structured output. The reply is parsed and validated
 * (schema via zod, then `validate`); on failure the model gets one repair
 * turn with the error. Throws UpstreamError(502, 'invalid_json') if the
 * repaired reply is still invalid. Usage covers both calls.
 */
export async function completeJson<T = unknown>(req: Omit<CompleteRequest, 'responseFormat'>, opts: JsonOptions<T> = {}): Promise<StepResult & { json: T }> {
  const schemaCheck = opts.schema ? validatorFromJsonSchema(opts.schema) : (v: unknown) => v;
  const check = (text: string): T => {
    const parsed = parseModelJson(text);
    const value = schemaCheck(opts.preprocess ? opts.preprocess(parsed) : parsed);
    return opts.validate ? opts.validate(value) : (value as T);
  };
  const responseFormat: ChatRequest['responseFormat'] = opts.schema
    ? { type: 'json_schema', json_schema: { name: (opts.name ?? 'result').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64), schema: opts.schema, strict: true } }
    : { type: 'json_object' };

  const first = await completeChat({ ...req, responseFormat });
  try {
    return { ...first, json: check(first.text) };
  } catch (err) {
    const problem = (err as Error)?.message?.slice(0, 500) || 'invalid JSON';
    const messages: WireMessage[] = [
      ...req.messages,
      { role: 'assistant', content: first.text.slice(0, 8_000) },
      { role: 'user', content: `That reply is not valid: ${problem}\nReply again with only the corrected JSON object.` },
    ];
    // Repair on the provider/model that answered, so the fix sees its own output.
    const second = await completeChat({ ...req, messages, responseFormat, provider: first.provider, model: first.model, failover: false });
    const usage = addUsage(first.usage, second.usage);
    try {
      return { ...second, usage, json: check(second.text) };
    } catch (err2) {
      const e = new UpstreamError(`The model did not return valid JSON: ${(err2 as Error)?.message?.slice(0, 200) ?? 'invalid'}`, 502, 'invalid_json');
      e.provider = second.provider;
      e.rawText = second.text;
      throw e;
    }
  }
}

// ---- Helpers for callers --------------------------------------------------

/**
 * Turn a legacy upstream request record (`{model, reasoning_effort,
 * max_completion_tokens, temperature, ...}`) into ChatRequest fields plus
 * provider extras. Used by runAgent, whose callers build such records.
 */
export function fromLegacyRequest(request: Record<string, unknown>): Pick<ChatRequest, 'model' | 'effort' | 'maxCompletionTokens' | 'temperature'> & ProviderExtras {
  const { model, reasoning_effort, max_completion_tokens, temperature, ...rest } = request;
  const out: Pick<ChatRequest, 'model' | 'effort' | 'maxCompletionTokens' | 'temperature'> & ProviderExtras = {
    model: typeof model === 'string' ? model : '',
  };
  if (reasoning_effort === 'instant' || reasoning_effort === 'low' || reasoning_effort === 'medium' || reasoning_effort === 'high') {
    out.effort = reasoning_effort as ReasoningEffort;
  } else if (reasoning_effort !== undefined) {
    // Not an app effort (e.g. a provider-specific level): pass it through untouched.
    rest.reasoning_effort = reasoning_effort;
  }
  if (typeof max_completion_tokens === 'number') out.maxCompletionTokens = max_completion_tokens;
  if (typeof temperature === 'number') out.temperature = temperature;
  if (Object.keys(rest).length) out.extra = rest;
  return out;
}
