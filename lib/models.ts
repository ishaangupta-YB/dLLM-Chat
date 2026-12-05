// Chat model menu. Built from the provider-layer registry (lib/ai/registry.ts),
// which holds capabilities, prices and effort mappings for every model.
// Isomorphic: imported by the UI and by the routes.
import type { ProviderId } from './ai/types';
import { MODEL_REGISTRY } from './ai/registry';
import type { ChatModelId, ReasoningEffort } from './types';

export interface ModelInfo {
  id: ChatModelId;
  name: string;
  description: string;
  /** Who serves it. The server may substitute a model when a provider is not configured. */
  provider: ProviderId;
  /** Diffusion view ("diffusing" mode) is available. Hide/ignore the toggle when false. */
  supportsDiffusion: boolean;
  /** Efforts the model distinguishes; others are mapped (e.g. instant → low) or ignored. */
  efforts: readonly ReasoningEffort[];
  contextWindow: number;
  maxOutputTokens: number;
  /** Default output budget we send. Covers visible text plus reasoning tokens. */
  defaultMaxTokens: number;
  badge?: string;
}

export const CHAT_MODELS: readonly ModelInfo[] = MODEL_REGISTRY.filter((m) => m.chat).map((m) => ({
  id: m.id as ChatModelId,
  name: m.name,
  description: m.description,
  provider: m.caps.provider,
  supportsDiffusion: m.caps.diffusion,
  efforts: m.caps.efforts,
  contextWindow: m.caps.contextWindow,
  maxOutputTokens: m.caps.maxOutputTokens,
  defaultMaxTokens: m.defaultMaxTokens,
  ...(m.badge ? { badge: m.badge } : {}),
}));

export const DEFAULT_MODEL: ChatModelId = 'mercury-3';

export const CHAT_MODEL_IDS = CHAT_MODELS.map((m) => m.id) as ChatModelId[];

export function getModel(id: string): ModelInfo | undefined {
  return CHAT_MODELS.find((m) => m.id === id);
}

export function isChatModelId(id: unknown): id is ChatModelId {
  return typeof id === 'string' && CHAT_MODEL_IDS.includes(id as ChatModelId);
}

export const REASONING_EFFORTS: readonly {
  id: ReasoningEffort;
  label: string;
  hint: string;
}[] = [
  { id: 'instant', label: 'Instant', hint: 'Lowest latency' },
  { id: 'low', label: 'Low', hint: 'Fast, light reasoning' },
  { id: 'medium', label: 'Medium', hint: 'Balanced' },
  { id: 'high', label: 'High', hint: 'Deepest reasoning, slower' },
] as const;

export function isReasoningEffort(v: unknown): v is ReasoningEffort {
  return v === 'instant' || v === 'low' || v === 'medium' || v === 'high';
}

/**
 * Code mode always runs the best model at the deepest reasoning, whatever the
 * chat settings say (enforced on the server for every code engine).
 */
export const CODE_AGENT_SETTINGS = Object.freeze({
  model: 'mercury-3' as ChatModelId,
  reasoningEffort: 'high' as ReasoningEffort,
  maxCompletionTokens: 32_768,
});

/** Model request fields for a code agent turn. */
export function codeAgentRequest(): Record<string, unknown> {
  const info = getModel(CODE_AGENT_SETTINGS.model);
  return {
    model: CODE_AGENT_SETTINGS.model,
    reasoning_effort: CODE_AGENT_SETTINGS.reasoningEffort,
    max_completion_tokens: Math.min(info?.maxOutputTokens ?? CODE_AGENT_SETTINGS.maxCompletionTokens, CODE_AGENT_SETTINGS.maxCompletionTokens),
  };
}

/** FIM / Next Edit model (served only on /v1/fim and /v1/edit). */
export const FIM_MODEL = 'mercury-edit-2';
