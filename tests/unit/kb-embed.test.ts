import { describe, expect, it } from 'vitest';
import { createHashEmbedder, hashEmbed } from '@/lib/kb/embed/hash-embedder';
import { ARCTIC_EMBED_XS, EMBEDDING_GEMMA, chooseEmbedModel, detectCapabilities, tierPreferenceFromEnv } from '@/lib/kb/embed/models';
import { configureTransformersEnv, createTransformersEmbedder, poolEmbeddings } from '@/lib/kb/embed/transformers-embedder';
import { cosine } from '@/lib/kb/index/vectors';

describe('hash embedder', () => {
  it('is deterministic, normalised and lexically sensible', async () => {
    const e = createHashEmbedder({ dim: 128 });
    const [a, b, c] = await e.embed(['supply chain delays', 'Supply chain delay', 'holiday policy'], 'document');
    expect(Array.from(a)).toEqual(Array.from(hashEmbed('supply chain delays', 128)));
    expect(Math.hypot(...a)).toBeCloseTo(1, 5);
    expect(cosine(a, b)).toBeGreaterThan(0.99);
    expect(cosine(a, c)).toBeLessThan(0.5);
    expect(e.calls).toEqual([{ texts: 3, kind: 'document' }]);
  });
});

describe('model choice', () => {
  const gpu = (limits: { maxBufferSize: number; maxStorageBufferBindingSize: number } | null) => ({
    gpu: { requestAdapter: async () => (limits ? { limits } : null) },
    deviceMemory: 8,
  });
  const big = { maxBufferSize: 2 ** 31, maxStorageBufferBindingSize: 2 ** 30 };

  it('detects WebGPU adapters and their limits', async () => {
    expect(await detectCapabilities(gpu(big))).toMatchObject({ webgpu: true, deviceMemory: 8 });
    expect(await detectCapabilities(gpu({ maxBufferSize: 64 << 20, maxStorageBufferBindingSize: 64 << 20 }))).toMatchObject({ webgpu: false, reason: /too small/ });
    expect(await detectCapabilities(gpu(null))).toMatchObject({ webgpu: false, reason: 'no WebGPU adapter' });
    expect(await detectCapabilities({})).toMatchObject({ webgpu: false });
    expect(await detectCapabilities({ gpu: { requestAdapter: () => Promise.reject(new Error('boom')) } })).toMatchObject({ webgpu: false, reason: /boom/ });
  });

  it('picks EmbeddingGemma on WebGPU, arctic-xs on WASM, nothing on low memory', async () => {
    expect(chooseEmbedModel(await detectCapabilities(gpu(big))).spec).toBe(EMBEDDING_GEMMA);
    expect(chooseEmbedModel({ webgpu: false, reason: '' })).toMatchObject({ tier: 'wasm', spec: ARCTIC_EMBED_XS });
    expect(chooseEmbedModel({ webgpu: true, mobile: true, reason: '' }).tier).toBe('wasm');
    expect(chooseEmbedModel({ webgpu: true, deviceMemory: 2, reason: '' })).toMatchObject({ tier: 'off' });
    expect(chooseEmbedModel({ webgpu: true, reason: '' }, 'wasm').spec).toBe(ARCTIC_EMBED_XS);
    expect(chooseEmbedModel({ webgpu: false, reason: '' }, 'off').spec).toBeUndefined();
    expect(tierPreferenceFromEnv(' WebGPU ')).toBe('webgpu');
    expect(tierPreferenceFromEnv(undefined)).toBe('auto');
    expect(EMBEDDING_GEMMA.prefixes.query).toBe('task: search result | query: ');
    expect(ARCTIC_EMBED_XS).toMatchObject({ pooling: 'cls', dim: 384, prefixes: { document: '' } });
  });
});

describe('transformers embedder (offline)', () => {
  it('configures self-hosted and mirrored model bases', () => {
    const env = () => ({ allowLocalModels: false, allowRemoteModels: true, localModelPath: '', remoteHost: 'https://huggingface.co/', cacheDir: null, backends: { onnx: { wasm: {} as { wasmPaths?: unknown } } } });
    const local = env();
    configureTransformersEnv(local, { modelBase: '/models', ortWasmBase: '/ort' });
    expect(local).toMatchObject({ allowLocalModels: true, allowRemoteModels: false, localModelPath: '/models/' });
    expect(local.backends.onnx.wasm.wasmPaths).toBe('/ort/');
    const remote = env();
    configureTransformersEnv(remote, { modelBase: 'https://cdn.example.com/hf' });
    expect(remote).toMatchObject({ remoteHost: 'https://cdn.example.com/hf/', allowRemoteModels: true, allowLocalModels: false });
  });

  it('pools by CLS, masked mean or sentence embedding, truncates and normalises', () => {
    // batch 2 × tokens 3 × hidden 4
    const hidden = { dims: [2, 3, 4], data: Float32Array.from([3, 4, 0, 9, 1, 1, 1, 1, 5, 5, 5, 5, /* row 2 */ 0, 2, 0, 0, 0, 4, 0, 0, 7, 7, 7, 7]) };
    const mask = { dims: [2, 3], data: BigInt64Array.from([1, 1, 1, 1, 1, 0].map(BigInt)) };
    const cls = poolEmbeddings(hidden, mask, 'cls', 2);
    expect(Array.from(cls[0])).toEqual([0.6000000238418579, 0.800000011920929]);
    const mean = poolEmbeddings(hidden, mask, 'mean', 4);
    expect(Array.from(mean[1]).map((x) => +x.toFixed(4))).toEqual([0, 1, 0, 0]); // padded token ignored
    const sent = poolEmbeddings({ dims: [1, 3], data: Float32Array.from([0, 3, 4]) }, undefined, 'sentence_embedding', 3);
    expect(Array.from(sent[0])).toEqual([0, 0.6000000238418579, 0.800000011920929]);
  });

  it('loads lazily, applies prefixes, batches, and serves queries before queued documents', async () => {
    const seen: string[][] = [];
    let loads = 0;
    const embedder = createTransformersEmbedder(
      { ...ARCTIC_EMBED_XS, batchSize: 2, dim: 2 },
      {
        load: async () => {
          loads++;
          return {
            tokenizer: (texts: string[]) => {
              seen.push(texts);
              return { attention_mask: { dims: [texts.length, 1], data: BigInt64Array.from(texts.map(() => BigInt(1))) } };
            },
            model: async (inputs) => {
              const b = inputs.attention_mask.dims[0];
              await new Promise((r) => setTimeout(r, 1));
              return { last_hidden_state: { dims: [b, 1, 2], data: Float32Array.from({ length: b * 2 }, (_, i) => (i % 2 ? 1 : 0)) } };
            },
          };
        },
      },
    );
    expect(loads).toBe(0);
    expect(embedder.loaded).toBe(false);
    const docs = embedder.embed(['d1', 'd2', 'd3', 'd4', 'd5'], 'document');
    const query = embedder.embed(['what?'], 'query');
    const [d, q] = await Promise.all([docs, query]);
    expect(loads).toBe(1);
    expect(d).toHaveLength(5);
    expect(Array.from(q[0])).toEqual([0, 1]);
    // First doc batch was already running; the query goes before the rest.
    expect(seen.map((s) => s.length)).toEqual([2, 1, 2, 1]);
    expect(seen[1][0]).toBe('Represent this sentence for searching relevant passages: what?');
    expect(seen[0]).toEqual(['d1', 'd2']);
  });

  it('surfaces load failures and retries the load on the next call', async () => {
    let attempts = 0;
    const embedder = createTransformersEmbedder(ARCTIC_EMBED_XS, {
      load: async () => {
        attempts++;
        throw new Error('offline');
      },
    });
    await expect(embedder.embed(['x'], 'document')).rejects.toThrow('offline');
    await expect(embedder.embed(['x'], 'document')).rejects.toThrow('offline');
    expect(attempts).toBe(2);
  });
});
