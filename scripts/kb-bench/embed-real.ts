// Real-embedding benchmark (downloads ~23 MB once): embeds this repo's
// Markdown with snowflake-arctic-embed-xs under onnxruntime-node, reports
// chunks/s and recall@10 of binary scan + int8 rescoring vs exact float
// cosine at several rescore fractions.
// Run: npx vite-node --config vitest.config.ts scripts/kb-bench/embed-real.ts [-- maxChunks]
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { buildCanon } from '@/lib/kb/canon';
import { chunkDoc } from '@/lib/kb/chunk';
import { ARCTIC_EMBED_XS } from '@/lib/kb/embed/models';
import { createTransformersEmbedder } from '@/lib/kb/embed/transformers-embedder';
import { VectorIndex, cosine } from '@/lib/kb/index/vectors';

const root = path.resolve(__dirname, '../..');
const maxChunks = Number(process.argv[2]) || 3000;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.md')) out.push(p);
  }
  return out;
}

async function main() {
  const chunks = walk(root).flatMap((file, fi) => {
    const blocks = readFileSync(file, 'utf8')
      .split(/\n{2,}/)
      .map((text) => (/^#{1,6}\s/.test(text) ? { kind: 'heading' as const, level: text.match(/^#+/)![0].length, text } : { kind: 'paragraph' as const, text }));
    const canon = buildCanon(`f${fi}`, blocks);
    return chunkDoc(canon, { targetWords: 80 }).map((c) => canon.text.slice(c.start, c.end));
  }).slice(0, maxChunks);

  const embedder = createTransformersEmbedder({ ...ARCTIC_EMBED_XS, device: 'cpu' });
  const t0 = performance.now();
  await embedder.load();
  const loadMs = performance.now() - t0;
  const t1 = performance.now();
  const vecs = await embedder.embed(chunks, 'document');
  const embedMs = performance.now() - t1;

  const index = new VectorIndex({ modelId: embedder.modelId, dim: embedder.dim, dtype: embedder.dtype! });
  index.add('all', chunks.map((_, i) => ({ id: String(i), start: i, end: i + 1 })), vecs);
  const step = Math.max(1, Math.floor(chunks.length / 100));
  const qTexts = chunks.filter((_, i) => i % step === 0).map((t) => t.split(/(?<=[.?!])\s/)[0].slice(0, 160));
  const t2 = performance.now();
  const qVecs = await embedder.embed(qTexts, 'query');
  const queryMs = (performance.now() - t2) / qTexts.length;
  const exact = qVecs.map((q) => vecs.map((v, i) => ({ i, s: cosine(q, v) })).sort((a, b) => b.s - a.s).slice(0, 10).map((x) => String(x.i)));
  const recall: Record<string, number> = {};
  for (const f of [0.01, 0.02, 0.03, 0.05, 0.1]) {
    let found = 0;
    qVecs.forEach((q, qi) => {
      const got = new Set(index.search(q, { k: 10, rescoreFraction: f, minRescore: 10 }).map((h) => h.chunkId));
      found += exact[qi].filter((id) => got.has(id)).length;
    });
    recall[`${f * 100}%`] = +(found / (qVecs.length * 10)).toFixed(3);
  }
  console.log(
    JSON.stringify({
      model: embedder.modelId,
      dtype: embedder.dtype,
      loadMs: Math.round(loadMs),
      chunks: chunks.length,
      avgChars: Math.round(chunks.reduce((a, c) => a + c.length, 0) / chunks.length),
      chunksPerSec: +((chunks.length / embedMs) * 1000).toFixed(1),
      queryEmbedMs: +queryMs.toFixed(1),
      queries: qVecs.length,
      recallAt10ByRescoreFraction: recall,
    }),
  );
  await embedder.dispose();
}

void main();
