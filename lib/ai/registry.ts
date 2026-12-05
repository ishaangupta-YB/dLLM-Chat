// Model registry: every model the app can call, with its capabilities, prices
// and how the app's four reasoning efforts map onto the provider's own levels.
// Isomorphic (no env, no server-only): lib/models.ts builds the model menu
// from it, and the server picks request fields from it.
//
// Sources:
//   Mercury: docs.inceptionlabs.ai (models, reasoning-efforts, streaming),
//            live /v1/models on 2026-11-24 (reports/Inception Mercury API implementation spec.md).
//   Cloudflare Workers AI: developers.cloudflare.com/workers-ai model pages and
//            pricing (checked 2026-12). JSON mode does not stream on Workers AI.
import type { ReasoningEffort } from '@/lib/types';
import type { ModelCapabilities, ProviderId } from './types';

export interface ModelSpec {
  id: string;
  name: string;
  description: string;
  caps: ModelCapabilities;
  /** Output budget we send by default. Reasoning tokens are paid from it first. */
  defaultMaxTokens: number;
  /** App effort → provider value. Missing key = do not send an effort field. */
  effortMap: Partial<Record<ReasoningEffort, string>>;
  /** Shown in the model menu. Decision-only models set this to false. */
  chat: boolean;
  /** Needs a paid plan on the provider (shown as a badge). */
  paidPlan?: boolean;
  badge?: string;
}

const ALL_EFFORTS = ['instant', 'low', 'medium', 'high'] as const satisfies readonly ReasoningEffort[];
const IDENTITY_EFFORTS = { instant: 'instant', low: 'low', medium: 'medium', high: 'high' } as const;
// gpt-oss knows low|medium|high; "instant" (the app's lowest-latency choice) maps to low.
const GPT_OSS_EFFORTS = { instant: 'low', low: 'low', medium: 'medium', high: 'high' } as const;

function mercury(
  id: string,
  name: string,
  description: string,
  contextWindow: number,
  maxOutputTokens: number,
  priceIn: number,
  priceOut: number,
  badge?: string,
): ModelSpec {
  return {
    id,
    name,
    description,
    defaultMaxTokens: 16_384,
    effortMap: IDENTITY_EFFORTS,
    chat: true,
    badge,
    caps: {
      provider: 'mercury',
      diffusion: true,
      decide: true,
      tools: true,
      jsonSchema: true,
      // Only measured non-streamed; we never rely on streamed JSON from Mercury.
      jsonSchemaStreaming: false,
      efforts: ALL_EFFORTS,
      contextWindow,
      maxOutputTokens,
      priceIn,
      priceOut,
    },
  };
}

function cloudflare(spec: Omit<ModelSpec, 'caps'> & { caps: Omit<ModelCapabilities, 'provider' | 'diffusion' | 'decide' | 'jsonSchemaStreaming'> }): ModelSpec {
  return {
    ...spec,
    caps: { ...spec.caps, provider: 'cloudflare', diffusion: false, decide: false, jsonSchemaStreaming: false },
  };
}

export const MODEL_REGISTRY: readonly ModelSpec[] = [
  mercury('mercury-3', 'Mercury 3', 'Newest diffusion LLM. 1M context, adjustable reasoning.', 1_000_000, 131_072, 0.1, 0.35, 'New'),
  mercury('mercury-2.5', 'Mercury 2.5', 'Previous generation. 260K context.', 260_000, 65_536, 0.2, 0.75),
  mercury('mercury-2', 'Mercury 2', 'Previous generation. 128K context.', 128_000, 50_000, 0.25, 0.75),
  cloudflare({
    id: '@cf/openai/gpt-oss-120b',
    name: 'gpt-oss 120B',
    description: 'Cloudflare Workers AI. Open-weight reasoning model with tools, 128K context.',
    defaultMaxTokens: 16_384,
    effortMap: GPT_OSS_EFFORTS,
    chat: true,
    caps: {
      tools: true,
      jsonSchema: true,
      efforts: ['low', 'medium', 'high'],
      contextWindow: 128_000,
      maxOutputTokens: 32_768,
      priceIn: 0.35,
      priceOut: 0.75,
    },
  }),
  cloudflare({
    id: '@cf/openai/gpt-oss-20b',
    name: 'gpt-oss 20B',
    description: 'Cloudflare Workers AI. Small, fast reasoning model, used for decisions.',
    defaultMaxTokens: 8_192,
    effortMap: GPT_OSS_EFFORTS,
    chat: true,
    caps: {
      tools: true,
      jsonSchema: true,
      efforts: ['low', 'medium', 'high'],
      contextWindow: 128_000,
      maxOutputTokens: 32_768,
      priceIn: 0.2,
      priceOut: 0.3,
    },
  }),
  cloudflare({
    id: '@cf/zai-org/glm-5.3',
    name: 'GLM 5.3',
    description: 'Cloudflare Workers AI. 1M context, strongest reasoning (paid plan).',
    defaultMaxTokens: 16_384,
    // GLM offers low|high|max. Medium maps up to high; "high" means deepest, so max.
    effortMap: { instant: 'low', low: 'low', medium: 'high', high: 'max' },
    chat: true,
    paidPlan: true,
    badge: 'Paid plan',
    caps: {
      tools: true,
      jsonSchema: true,
      efforts: ['low', 'medium', 'high'],
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
      priceIn: 1.4,
      priceOut: 4.4,
    },
  }),
  cloudflare({
    id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    name: 'Llama 3.3 70B',
    description: 'Cloudflare Workers AI. Non-reasoning model, 24K context.',
    defaultMaxTokens: 4_096,
    // No reasoning levels: never send an effort field.
    effortMap: {},
    chat: true,
    caps: {
      tools: true,
      // json_schema is documented, but not together with streaming.
      jsonSchema: true,
      efforts: [],
      contextWindow: 24_000,
      maxOutputTokens: 8_192,
      // Workers AI list price for the fp8-fast variant (per M tokens).
      priceIn: 0.29,
      priceOut: 2.25,
    },
  }),
];

const BY_ID = new Map(MODEL_REGISTRY.map((m) => [m.id, m]));

export function getModelSpec(id: string | undefined | null): ModelSpec | undefined {
  return id ? BY_ID.get(id) : undefined;
}

/** Which provider serves a model id, including ids the registry does not list. */
export function providerOfModel(id: string): ProviderId | undefined {
  const spec = BY_ID.get(id);
  if (spec) return spec.caps.provider;
  // Workers AI ids are namespaced (@cf/..., @hf/...); an operator may configure
  // one we have no entry for via CLOUDFLARE_MODEL.
  if (/^@(cf|hf)\//.test(id)) return 'cloudflare';
  if (/^mercury-/.test(id)) return 'mercury';
  return undefined;
}

/**
 * The spec for any id a provider may be asked to run. Unknown Cloudflare ids
 * get a conservative profile (tools on, small context, no efforts) so an
 * operator-configured model still works without a code change.
 */
export function specFor(id: string): ModelSpec {
  const known = BY_ID.get(id);
  if (known) return known;
  const provider = providerOfModel(id) ?? 'cloudflare';
  if (provider === 'mercury') return { ...BY_ID.get('mercury-3')!, id, name: id, chat: false };
  return cloudflare({
    id,
    name: id,
    description: 'Custom Cloudflare Workers AI model.',
    defaultMaxTokens: 4_096,
    effortMap: {},
    chat: false,
    caps: { tools: true, jsonSchema: true, efforts: [], contextWindow: 32_000, maxOutputTokens: 8_192, priceIn: 0, priceOut: 0 },
  });
}

/** Provider value for an app effort, or undefined to omit the field. */
export function mapEffort(modelId: string, effort: ReasoningEffort | undefined): string | undefined {
  if (!effort) return undefined;
  return specFor(modelId).effortMap[effort];
}

/** Clamp a requested output budget to what the model can produce. */
export function clampMaxTokens(modelId: string, requested: number | undefined): number {
  const spec = specFor(modelId);
  const want = requested && requested > 0 ? Math.floor(requested) : spec.defaultMaxTokens;
  return Math.min(want, spec.caps.maxOutputTokens);
}

/** USD cost estimate for the cost meter (cached tokens are billed as input here). */
export function estimateCostUsd(modelId: string, usage: { promptTokens: number; completionTokens: number }): number {
  const { priceIn, priceOut } = specFor(modelId).caps;
  return (usage.promptTokens * priceIn + usage.completionTokens * priceOut) / 1_000_000;
}
