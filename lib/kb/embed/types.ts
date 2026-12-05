// Embedder contract shared by the KB service, the embed worker and tests.
// Whatever model indexes the documents must also embed the queries, so a
// vector table records modelId + dim + dtype and refuses other models.

export type EmbedKind = 'query' | 'document';

export interface Embedder {
  /** Model id, e.g. 'Snowflake/snowflake-arctic-embed-xs'. */
  readonly modelId: string;
  /** Output dimension (after any Matryoshka truncation). */
  readonly dim: number;
  /** Weights dtype (e.g. 'q8', 'q4'); part of the vector table identity. Default 'fp32'. */
  readonly dtype?: string;
  /** Embed texts; returns one L2-normalised vector per text, in order. Applies the model's query/document prefix. */
  embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]>;
}

export type EmbedTier = 'webgpu' | 'wasm' | 'cpu' | 'off';

/** Model-loading progress (download bytes, then ready). */
export interface EmbedLoadProgress {
  modelId: string;
  status: 'download' | 'loading' | 'ready' | 'error';
  file?: string;
  /** 0..100 when known. */
  progress?: number;
  loaded?: number;
  total?: number;
  message?: string;
}

/** What the embed worker reports after init. */
export interface EmbedderInfo {
  modelId: string;
  dim: number;
  dtype: string;
  tier: EmbedTier;
  /** Why this tier was picked (capability detection result). */
  reason: string;
  /** Model load time in ms (when loaded during init). */
  loadMs?: number;
}
