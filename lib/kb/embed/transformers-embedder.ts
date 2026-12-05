// transformers.js v4 embedder: lazy model load, query/document prefixes,
// pooling per model, Matryoshka truncation + L2 normalisation, batching, and
// a two-level priority queue (queries jump ahead of background document
// batches). Runs in the embed worker in the browser and under Node
// (onnxruntime-node) for the opt-in live test and benchmarks.
import type { EmbedModelSpec, Pooling } from './models';
import type { Embedder, EmbedKind, EmbedLoadProgress } from './types';

type TensorLike = { data: ArrayLike<number | bigint>; dims: number[] };
type Tokenizer = (texts: string[], opts: Record<string, unknown>) => Record<string, TensorLike> & { attention_mask: TensorLike };
type Model = (inputs: Record<string, TensorLike>) => Promise<Record<string, TensorLike>>;

export interface TransformersEmbedderOptions {
  /** Model asset base: '/models/' (self-hosted, local paths only) or 'https://host/' (remote mirror). */
  modelBase?: string;
  /** onnxruntime-web .wasm/.mjs base URL (default: transformers.js picks the jsDelivr CDN). */
  ortWasmBase?: string;
  /** Node only: cache directory for downloaded files. */
  cacheDir?: string;
  onProgress?: (p: EmbedLoadProgress) => void;
  /** Override loading (tests). */
  load?: (spec: EmbedModelSpec) => Promise<{ tokenizer: Tokenizer; model: Model }>;
}

export interface TransformersEmbedder extends Embedder {
  readonly spec: EmbedModelSpec;
  /** Start loading now (otherwise the first embed() loads). */
  load(): Promise<void>;
  readonly loaded: boolean;
  /** Pending inference tasks (batches). */
  readonly pending: number;
  dispose(): Promise<void>;
}

/** Apply env settings for self-hosted or mirrored model files. */
export function configureTransformersEnv(
  env: {
    allowLocalModels: boolean;
    allowRemoteModels: boolean;
    localModelPath: string;
    remoteHost: string;
    cacheDir: string | null;
    backends: { onnx: { wasm?: { wasmPaths?: unknown } } };
  },
  opts: Pick<TransformersEmbedderOptions, 'modelBase' | 'ortWasmBase' | 'cacheDir'>,
): void {
  const base = opts.modelBase?.trim();
  if (base) {
    const withSlash = base.endsWith('/') ? base : `${base}/`;
    if (/^https?:\/\//i.test(withSlash)) {
      env.remoteHost = withSlash;
      env.allowRemoteModels = true;
    } else {
      env.allowLocalModels = true;
      env.localModelPath = withSlash;
      env.allowRemoteModels = false;
    }
  }
  if (opts.ortWasmBase && env.backends.onnx.wasm) {
    env.backends.onnx.wasm.wasmPaths = opts.ortWasmBase.endsWith('/') ? opts.ortWasmBase : `${opts.ortWasmBase}/`;
  }
  if (opts.cacheDir) env.cacheDir = opts.cacheDir;
}

/**
 * Pool model outputs into one vector per text, truncate to `dim` and
 * L2-normalise. `hidden` is [batch, tokens, hidden] (cls/mean) or
 * [batch, hidden] (sentence_embedding); `mask` is [batch, tokens].
 */
export function poolEmbeddings(hidden: TensorLike, mask: TensorLike | undefined, pooling: Pooling, dim: number): Float32Array[] {
  const data = hidden.data as ArrayLike<number>;
  const out: Float32Array[] = [];
  if (hidden.dims.length === 2) {
    const [b, h] = hidden.dims;
    for (let i = 0; i < b; i++) out.push(normalize(Float32Array.from({ length: Math.min(dim, h) }, (_, j) => data[i * h + j])));
    return out;
  }
  const [b, t, h] = hidden.dims;
  const d = Math.min(dim, h);
  for (let i = 0; i < b; i++) {
    const v = new Float32Array(d);
    if (pooling === 'cls') {
      for (let j = 0; j < d; j++) v[j] = data[i * t * h + j];
    } else {
      let count = 0;
      for (let k = 0; k < t; k++) {
        const m = mask ? Number(mask.data[i * t + k]) : 1;
        if (!m) continue;
        count++;
        const o = (i * t + k) * h;
        for (let j = 0; j < d; j++) v[j] += data[o + j];
      }
      if (count) for (let j = 0; j < d; j++) v[j] /= count;
    }
    out.push(normalize(v));
  }
  return out;
}

function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  if (n > 0) {
    const inv = 1 / Math.sqrt(n);
    for (let i = 0; i < v.length; i++) v[i] *= inv;
  }
  return v;
}

async function defaultLoad(spec: EmbedModelSpec, opts: TransformersEmbedderOptions) {
  const tf = await import('@huggingface/transformers');
  configureTransformersEnv(tf.env as unknown as Parameters<typeof configureTransformersEnv>[0], opts);
  const progress_callback = (p: { status: string; file?: string; progress?: number; loaded?: number; total?: number }) => {
    if (p.status === 'progress') opts.onProgress?.({ modelId: spec.id, status: 'download', file: p.file, progress: p.progress, loaded: p.loaded, total: p.total });
  };
  const tokenizer = await tf.AutoTokenizer.from_pretrained(spec.id, { progress_callback });
  opts.onProgress?.({ modelId: spec.id, status: 'loading' });
  const model = await tf.AutoModel.from_pretrained(spec.id, { dtype: spec.dtype, device: spec.device, progress_callback });
  return {
    tokenizer: tokenizer as unknown as Tokenizer,
    model: ((inputs: Record<string, TensorLike>) => model(inputs)) as unknown as Model,
    dispose: () => model.dispose(),
  };
}

interface Task {
  kind: EmbedKind;
  texts: string[];
  resolve: (v: Float32Array[]) => void;
  reject: (e: unknown) => void;
}

export function createTransformersEmbedder(spec: EmbedModelSpec, opts: TransformersEmbedderOptions = {}): TransformersEmbedder {
  let loading: Promise<{ tokenizer: Tokenizer; model: Model; dispose?: () => Promise<unknown> }> | null = null;
  let loaded = false;
  const queries: Task[] = [];
  const docs: Task[] = [];
  let running = false;

  const load = () => {
    if (!loading) {
      loading = (opts.load ? opts.load(spec) : defaultLoad(spec, opts)).then(
        (r) => {
          loaded = true;
          opts.onProgress?.({ modelId: spec.id, status: 'ready' });
          return r;
        },
        (e) => {
          loading = null;
          opts.onProgress?.({ modelId: spec.id, status: 'error', message: (e as Error).message });
          throw e;
        },
      );
    }
    return loading;
  };

  const runBatch = async (task: Task) => {
    const { tokenizer, model } = await load();
    const prefix = spec.prefixes[task.kind];
    const inputs = tokenizer(prefix ? task.texts.map((t) => prefix + t) : task.texts, { padding: true, truncation: true, max_length: spec.maxTokens });
    const out = await model(inputs);
    const hidden = spec.pooling === 'sentence_embedding' ? out.sentence_embedding : (out.last_hidden_state ?? out.token_embeddings);
    if (!hidden) throw new Error(`${spec.id}: model returned no ${spec.pooling === 'sentence_embedding' ? 'sentence_embedding' : 'last_hidden_state'}`);
    return poolEmbeddings(hidden, inputs.attention_mask, spec.pooling, spec.dim);
  };

  const pump = async () => {
    if (running) return;
    running = true;
    try {
      for (;;) {
        const task = queries.shift() ?? docs.shift();
        if (!task) break;
        try {
          task.resolve(await runBatch(task));
        } catch (e) {
          task.reject(e);
        }
      }
    } finally {
      running = false;
    }
  };

  const enqueue = (kind: EmbedKind, texts: string[]) =>
    new Promise<Float32Array[]>((resolve, reject) => {
      (kind === 'query' ? queries : docs).push({ kind, texts, resolve, reject });
      void pump();
    });

  return {
    spec,
    modelId: spec.id,
    dim: spec.dim,
    dtype: spec.dtype,
    get loaded() {
      return loaded;
    },
    get pending() {
      return queries.length + docs.length;
    },
    async load() {
      await load();
    },
    async embed(texts, kind) {
      if (!texts.length) return [];
      const parts: Promise<Float32Array[]>[] = [];
      for (let i = 0; i < texts.length; i += spec.batchSize) parts.push(enqueue(kind, texts.slice(i, i + spec.batchSize)));
      return (await Promise.all(parts)).flat();
    },
    async dispose() {
      const l = loading;
      loading = null;
      loaded = false;
      if (l) await (await l).dispose?.();
    },
  };
}
