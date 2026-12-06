// Precompute (and cache) chunk + query embeddings for one BEIR set.
// Run: NODE_USE_ENV_PROXY=1 npx vite-node --config vitest.config.ts scripts/kb-bench/beir/embed.ts -- --set scifact --model arctic [--target 200 --max 320] [--stats]
import { chunkCorpus, embedAll, loadSet, quantile } from './common';

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}

async function main() {
  const set = loadSet(arg('set', 'scifact')!);
  const target = arg('target');
  const max = arg('max');
  const chunk = { ...(target ? { targetWords: Number(target) } : {}), ...(max ? { maxWords: Number(max) } : {}) };
  const t0 = performance.now();
  const cc = chunkCorpus(set, chunk);
  const perDoc = new Map<string, number>();
  for (const r of cc.rows) perDoc.set(r.docId, (perDoc.get(r.docId) ?? 0) + 1);
  const counts = [...perDoc.values()];
  const words = cc.embedTexts.map((t) => t.split(/\s+/).length);
  console.error(JSON.stringify({ set: set.name, chunk, docs: cc.canons.length, chunks: cc.rows.length, chunkMs: Math.round(performance.now() - t0), multiChunkDocs: counts.filter((c) => c > 1).length, maxChunksPerDoc: Math.max(...counts), wordsP50: quantile(words, 0.5), wordsP95: quantile(words, 0.95), queries: set.queries.length }));
  if (process.argv.includes('--stats')) return;
  const e = await embedAll(set, arg('model', 'arctic')!, chunk, cc);
  console.error(JSON.stringify(e.meta));
}
void main();
