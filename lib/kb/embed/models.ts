// Embedding models the KB can use, and how to pick one from device
// capabilities. Model ids are Hugging Face repos with ONNX weights that
// transformers.js v4 loads (verified against huggingface.co/api/models on
// 2026-12-05). Assets load from NEXT_PUBLIC_KB_MODEL_BASE when set (see
// configureTransformersEnv in transformers-embedder.ts).
import type { EmbedTier } from './types';

export type Pooling = 'cls' | 'mean' | 'sentence_embedding';

export interface EmbedModelSpec {
  id: string;
  /** Output dimension used by the KB (after Matryoshka truncation). */
  dim: number;
  /** transformers.js dtype → ONNX file (q8 → onnx/model_quantized.onnx, q4 → onnx/model_q4.onnx). */
  dtype: 'fp32' | 'fp16' | 'q8' | 'int8' | 'q4' | 'q4f16';
  device: 'webgpu' | 'wasm' | 'cpu';
  /**
   * How token states become one vector: the model's own `sentence_embedding`
   * output (EmbeddingGemma), the [CLS] token (arctic-embed, per its
   * 1_Pooling/config.json) or the attention-masked mean.
   */
  pooling: Pooling;
  prefixes: { query: string; document: string };
  /** Token cap per text (longer texts are truncated by the tokenizer). */
  maxTokens: number;
  /** Texts per inference call. */
  batchSize: number;
  /** Approximate download size, for UI disclosure. */
  approxMB: number;
}

/**
 * WebGPU tier: EmbeddingGemma-300m, q4 weights. Its card says activations do
 * not support fp16 (so not q4f16/fp16). Matryoshka-truncated to 256d
 * (MTEB-Eng v2 66.89 vs 68.36 at 768d) to keep binary codes at 32 B and int8
 * vectors at 256 B per chunk.
 */
export const EMBEDDING_GEMMA: EmbedModelSpec = {
  id: 'onnx-community/embeddinggemma-300m-ONNX',
  dim: 256,
  dtype: 'q4',
  device: 'webgpu',
  pooling: 'sentence_embedding',
  prefixes: { query: 'task: search result | query: ', document: 'title: none | text: ' },
  maxTokens: 1024,
  batchSize: 16,
  approxMB: 197,
};

/**
 * WASM tier: snowflake-arctic-embed-xs (22M params, 384d, BEIR 50.15). The
 * Snowflake repo ships transformers.js-ready ONNX files (onnx/model_quantized.onnx
 * = q8, onnx/model_int8.onnx = int8, ~23 MB). Documents take no prefix.
 */
export const ARCTIC_EMBED_XS: EmbedModelSpec = {
  id: 'Snowflake/snowflake-arctic-embed-xs',
  dim: 384,
  dtype: 'q8',
  device: 'wasm',
  pooling: 'cls',
  prefixes: { query: 'Represent this sentence for searching relevant passages: ', document: '' },
  maxTokens: 512,
  batchSize: 16,
  approxMB: 23,
};

export interface Capabilities {
  webgpu: boolean;
  /** GPU adapter limits, when an adapter was found. */
  maxBufferSize?: number;
  maxStorageBufferBindingSize?: number;
  /** navigator.deviceMemory (GB, coarse), when exposed. */
  deviceMemory?: number;
  mobile?: boolean;
  reason: string;
}

interface GpuLike {
  requestAdapter(opts?: { powerPreference?: string }): Promise<{ limits: { maxBufferSize: number; maxStorageBufferBindingSize: number } } | null>;
}

const MB = 1024 * 1024;

/** Probe WebGPU and memory. Works in windows and dedicated workers; never throws. */
export async function detectCapabilities(nav: unknown = (globalThis as { navigator?: unknown }).navigator): Promise<Capabilities> {
  const n = (nav ?? {}) as { gpu?: GpuLike; deviceMemory?: number; userAgent?: string; userAgentData?: { mobile?: boolean } };
  const deviceMemory = typeof n.deviceMemory === 'number' ? n.deviceMemory : undefined;
  const mobile = n.userAgentData?.mobile ?? (typeof n.userAgent === 'string' ? /Android|iPhone|iPad|Mobile/i.test(n.userAgent) : undefined);
  if (!n.gpu) return { webgpu: false, deviceMemory, mobile, reason: 'navigator.gpu is not available' };
  try {
    const adapter = await n.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return { webgpu: false, deviceMemory, mobile, reason: 'no WebGPU adapter' };
    const { maxBufferSize, maxStorageBufferBindingSize } = adapter.limits;
    const ok = maxBufferSize >= 256 * MB && maxStorageBufferBindingSize >= 128 * MB;
    return {
      webgpu: ok,
      maxBufferSize,
      maxStorageBufferBindingSize,
      deviceMemory,
      mobile,
      reason: ok ? 'WebGPU adapter with ≥256 MB buffers' : 'WebGPU adapter limits too small',
    };
  } catch (e) {
    return { webgpu: false, deviceMemory, mobile, reason: `requestAdapter failed: ${(e as Error).message}` };
  }
}

export type TierPreference = 'auto' | EmbedTier;

/**
 * Pick the embedding tier: WebGPU → EmbeddingGemma; otherwise WASM →
 * arctic-xs; 'off' (BM25 only) on low-memory devices (deviceMemory < 4 GB).
 */
export function chooseEmbedModel(caps: Capabilities, pref: TierPreference = 'auto'): { tier: EmbedTier; spec?: EmbedModelSpec; reason: string } {
  if (pref === 'off') return { tier: 'off', reason: 'embeddings disabled by configuration' };
  if (pref === 'webgpu') return { tier: 'webgpu', spec: EMBEDDING_GEMMA, reason: 'WebGPU forced by configuration' };
  if (pref === 'wasm') return { tier: 'wasm', spec: ARCTIC_EMBED_XS, reason: 'WASM forced by configuration' };
  if (pref === 'cpu') return { tier: 'cpu', spec: { ...ARCTIC_EMBED_XS, device: 'cpu' }, reason: 'CPU (Node) forced by configuration' };
  if (caps.deviceMemory != null && caps.deviceMemory < 4) {
    return { tier: 'off', reason: `deviceMemory ${caps.deviceMemory} GB < 4 GB: BM25 only` };
  }
  if (caps.webgpu && !caps.mobile) return { tier: 'webgpu', spec: EMBEDDING_GEMMA, reason: caps.reason };
  return { tier: 'wasm', spec: ARCTIC_EMBED_XS, reason: caps.reason };
}

/** Tier preference from NEXT_PUBLIC_KB_EMBED (auto | webgpu | wasm | off). */
export function tierPreferenceFromEnv(value: string | undefined): TierPreference {
  const v = (value ?? '').trim().toLowerCase();
  return v === 'webgpu' || v === 'wasm' || v === 'off' || v === 'cpu' ? v : 'auto';
}
