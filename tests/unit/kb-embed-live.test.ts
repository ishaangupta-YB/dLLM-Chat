// Opt-in: KB_LIVE_EMBED=1 npx vitest run tests/unit/kb-embed-live.test.ts
// Downloads snowflake-arctic-embed-xs (~23 MB) from huggingface.co (or
// NEXT_PUBLIC_KB_MODEL_BASE) and runs it under onnxruntime-node. Prints load
// time, chunks/s and recall@10 of binary+int8 vs exact float on real vectors.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCanon } from '@/lib/kb/canon';
import { chunkDoc } from '@/lib/kb/chunk';
import { ARCTIC_EMBED_XS } from '@/lib/kb/embed/models';
import { createTransformersEmbedder } from '@/lib/kb/embed/transformers-embedder';
import { VectorIndex, cosine } from '@/lib/kb/index/vectors';
import { createKbService } from '@/lib/kb/service/kb-service';
import { addDoc, createTestStore } from './kb-service-helpers';

const LIVE = process.env.KB_LIVE_EMBED === '1';
const NOTES = path.resolve(__dirname, '../../research_notes/Browser knowledge base agent');

function corpus() {
  return readdirSync(NOTES)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => ({
      id: f.replace(/\.md$/, ''),
      name: f,
      blocks: readFileSync(path.join(NOTES, f), 'utf8')
        .split(/\n{2,}/)
        .map((text) => (/^#{1,6}\s/.test(text) ? { kind: 'heading' as const, level: text.match(/^#+/)![0].length, text } : { kind: 'paragraph' as const, text })),
    }));
}

describe.skipIf(!LIVE)('live embeddings (arctic-embed-xs, onnxruntime-node)', () => {
  const embedder = createTransformersEmbedder(
    { ...ARCTIC_EMBED_XS, device: 'cpu', dtype: (process.env.KB_LIVE_DTYPE as typeof ARCTIC_EMBED_XS.dtype) || ARCTIC_EMBED_XS.dtype },
    { modelBase: process.env.NEXT_PUBLIC_KB_MODEL_BASE },
  );

  it('loads, embeds with sensible similarities and reports throughput and recall', { timeout: 600_000 }, async () => {
    const t0 = performance.now();
    await embedder.load();
    const loadMs = performance.now() - t0;

    const [q] = await embedder.embed(['Which embedding model should run on WASM?'], 'query');
    const [good, bad] = await embedder.embed(
      ['Use snowflake-arctic-embed-xs int8 on the WASM tier; EmbeddingGemma needs WebGPU.', 'The hotel breakfast is served from seven until ten.'],
      'document',
    );
    expect(q).toHaveLength(384);
    expect(Math.hypot(...q)).toBeCloseTo(1, 4);
    expect(cosine(q, good)).toBeGreaterThan(cosine(q, bad) + 0.1);

    const docs = corpus();
    const chunks = docs.flatMap((d) => {
      const canon = buildCanon(d.id, d.blocks);
      return chunkDoc(canon).map((c) => ({ id: c.id, docId: d.id, start: c.start, end: c.end, text: canon.text.slice(c.start, c.end) }));
    });
    const t1 = performance.now();
    const vecs = await embedder.embed(chunks.map((c) => c.text), 'document');
    const embedMs = performance.now() - t1;
    const chars = chunks.reduce((a, c) => a + c.text.length, 0);

    // Recall@10 of binary scan + int8 rescoring vs exact float cosine, queries = chunk openings.
    const index = new VectorIndex({ modelId: embedder.modelId, dim: embedder.dim, dtype: embedder.dtype! });
    index.add('all', chunks.map((c) => ({ id: c.id, start: c.start, end: c.end })), vecs);
    const qTexts = chunks.filter((_, i) => i % Math.max(1, Math.floor(chunks.length / 40)) === 0).map((c) => c.text.split(/(?<=[.?!])\s/)[0].slice(0, 200));
    const qVecs = await embedder.embed(qTexts, 'query');
    const recall = (fraction: number) => {
      let found = 0;
      for (const qv of qVecs) {
        const exact = vecs.map((v, i) => ({ id: chunks[i].id, s: cosine(qv, v) })).sort((a, b) => b.s - a.s).slice(0, 10).map((x) => x.id);
        const got = new Set(index.search(qv, { k: 10, rescoreFraction: fraction, minRescore: 1 }).map((h) => h.chunkId));
        found += exact.filter((id) => got.has(id)).length;
      }
      return found / (qVecs.length * 10);
    };
    const r = { at1: recall(0.01), at3: recall(0.03), at5: recall(0.05), defaultSettings: 0 };
    r.defaultSettings = (() => {
      let found = 0;
      for (const qv of qVecs) {
        const exact = vecs.map((v, i) => ({ id: chunks[i].id, s: cosine(qv, v) })).sort((a, b) => b.s - a.s).slice(0, 10).map((x) => x.id);
        const got = new Set(index.search(qv, { k: 10 }).map((h) => h.chunkId));
        found += exact.filter((id) => got.has(id)).length;
      }
      return found / (qVecs.length * 10);
    })();
    console.log(
      JSON.stringify({
        model: embedder.modelId,
        dtype: embedder.dtype,
        loadMs: Math.round(loadMs),
        chunks: chunks.length,
        avgChars: Math.round(chars / chunks.length),
        embedMs: Math.round(embedMs),
        chunksPerSec: +((chunks.length / embedMs) * 1000).toFixed(1),
        recallAt10: r,
      }),
    );
    expect(r.defaultSettings).toBeGreaterThanOrEqual(0.9);
  });

  it('drives the KB service end to end with the real model', { timeout: 600_000 }, async () => {
    const store = createTestStore();
    for (const d of corpus()) await addDoc(store, { ...d, format: 'markdown' });
    const kb = createKbService(store, { embedder });
    await kb.whenEmbedded();
    const stats = await kb.stats();
    expect(stats.semanticReady).toBe(true);
    const sem = await kb.semantic('how are vectors compressed for brute force search in the browser?', { k: 5 });
    const hyb = await kb.hybrid('how are vectors compressed for brute force search in the browser?', { k: 5 });
    console.log(JSON.stringify({ stats, semantic: sem.map((h) => [h.docId, h.text.slice(0, 80)]), hybrid: hyb.map((h) => [h.docId, h.source]) }));
    expect(sem[0].source).toBe('semantic');
    expect(sem.some((h) => h.docId === 'retrieval_infra')).toBe(true);
    expect(hyb[0].source).toBe('hybrid');
  });
});
