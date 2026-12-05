// Pick, load and warm up an embedding model from device capabilities, with a
// WebGPU → WASM fallback when the WebGPU model fails to load. Shared by the
// embed worker and the in-worker fallback.
import { ARCTIC_EMBED_XS, chooseEmbedModel, detectCapabilities, tierPreferenceFromEnv, type TierPreference } from './models';
import { createTransformersEmbedder, type TransformersEmbedder, type TransformersEmbedderOptions } from './transformers-embedder';
import type { EmbedderInfo, EmbedLoadProgress } from './types';

export interface EmbedInitOptions {
  /** Default: NEXT_PUBLIC_KB_EMBED, else 'auto'. */
  tier?: TierPreference;
  /** Default: NEXT_PUBLIC_KB_MODEL_BASE. */
  modelBase?: string;
  /** Default: NEXT_PUBLIC_KB_ORT_WASM_BASE. */
  ortWasmBase?: string;
  /** Load and warm up during init (default true); false defers loading to the first embed(). */
  eager?: boolean;
}

/** Public env defaults (inlined by Next in client and worker bundles). */
export function envEmbedDefaults(): Required<Pick<EmbedInitOptions, 'tier'>> & Pick<EmbedInitOptions, 'modelBase' | 'ortWasmBase'> {
  const env = typeof process !== 'undefined' ? process.env : ({} as Record<string, string | undefined>);
  return {
    tier: tierPreferenceFromEnv(env.NEXT_PUBLIC_KB_EMBED),
    modelBase: env.NEXT_PUBLIC_KB_MODEL_BASE || undefined,
    ortWasmBase: env.NEXT_PUBLIC_KB_ORT_WASM_BASE || defaultOrtWasmBase(),
  };
}

/**
 * Browser default: the same-origin copy in public/ort (scripts/copy-ort.mjs).
 * From a CDN, ORT imports its .mjs via a blob: URL, which the CSP blocks.
 * Under Node there is no default (onnxruntime-node needs none).
 */
export function defaultOrtWasmBase(): string | undefined {
  const loc = (globalThis as { location?: { origin?: string } }).location;
  return loc?.origin && loc.origin !== 'null' ? `${loc.origin}/ort/` : undefined;
}

export async function initEmbedder(
  opts: EmbedInitOptions = {},
  onProgress?: (p: EmbedLoadProgress) => void,
): Promise<{ embedder: TransformersEmbedder; info: EmbedderInfo } | null> {
  const defaults = envEmbedDefaults();
  const tier = opts.tier ?? defaults.tier;
  const caps = await detectCapabilities();
  const choice = chooseEmbedModel(caps, tier);
  if (!choice.spec) return null;
  const tfOpts: TransformersEmbedderOptions = {
    modelBase: opts.modelBase ?? defaults.modelBase,
    ortWasmBase: opts.ortWasmBase ?? defaults.ortWasmBase,
    onProgress,
  };
  const attempt = async (spec = choice.spec!, reason = choice.reason, t = choice.tier) => {
    const embedder = createTransformersEmbedder(spec, tfOpts);
    let loadMs: number | undefined;
    if (opts.eager !== false) {
      const t0 = performance.now();
      await embedder.load();
      await embedder.embed(['warm up'], 'query');
      loadMs = Math.round(performance.now() - t0);
    }
    const info: EmbedderInfo = { modelId: spec.id, dim: spec.dim, dtype: spec.dtype, tier: t, reason, loadMs };
    return { embedder, info };
  };
  try {
    return await attempt();
  } catch (e) {
    if (choice.tier !== 'webgpu' || opts.eager === false) throw e;
    return attempt(ARCTIC_EMBED_XS, `WebGPU model failed (${(e as Error).message}); fell back to WASM`, 'wasm');
  }
}
