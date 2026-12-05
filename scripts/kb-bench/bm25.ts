// BM25 benchmark: build, query, shard export/import at ~1M and ~10M tokens.
// Run: npx vite-node --config vitest.config.ts scripts/kb-bench/bm25.ts [-- 1e6 1e7]
import { Bm25Index, type IndexedChunk } from '@/lib/kb/index/bm25';
import { decodeBm25Shard, encodeBm25Shard } from '@/lib/kb/index/shard';

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Zipf-ish vocabulary of 50k pseudo-words. */
function makeVocab(n: number, rand: () => number) {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const words = Array.from({ length: n }, (_, i) => {
    let w = '';
    const len = 3 + Math.floor(rand() * 8);
    for (let j = 0; j < len; j++) w += letters[Math.floor(rand() * 26)];
    return `${w}${i % 7 === 0 ? i : ''}`;
  });
  // Cumulative Zipf weights (s = 1.05).
  const cdf = new Float64Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) cdf[i] = acc += 1 / Math.pow(i + 1, 1.05);
  return { words, pick: () => {
    const x = rand() * acc;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return words[lo];
  } };
}

function run(totalTokens: number) {
  const rand = rng(42);
  const vocab = makeVocab(50_000, rand);
  const tokensPerChunk = 200;
  const chunksPerDoc = 100;
  const docs: { id: string; chunks: IndexedChunk[] }[] = [];
  let made = 0;
  for (let d = 0; made < totalTokens; d++) {
    const chunks: IndexedChunk[] = [];
    let at = 0;
    for (let c = 0; c < chunksPerDoc && made < totalTokens; c++) {
      const words: string[] = [];
      for (let t = 0; t < tokensPerChunk; t++) words.push(vocab.pick());
      const text = words.join(' ');
      chunks.push({ id: `d${d}:c${c}`, start: at, end: at + text.length, text });
      at += text.length + 2;
      made += tokensPerChunk;
    }
    docs.push({ id: `d${String(d).padStart(5, '0')}`, chunks });
  }
  global.gc?.();
  const mem = () => { const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };
  const heap0 = mem();
  const t0 = performance.now();
  const index = new Bm25Index();
  for (const d of docs) index.add(d.id, d.chunks);
  const buildMs = performance.now() - t0;
  global.gc?.();
  const heapMB = (mem() - heap0) / 1048576;

  const queries = Array.from({ length: 100 }, (_, i) => [vocab.words[50 + i * 13], vocab.words[400 + i * 31], vocab.words[3000 + i * 7]].slice(0, 2 + (i % 2)).join(' '));
  index.search(queries[0]);
  const t1 = performance.now();
  for (const q of queries) index.search(q, { k: 10 });
  const queryMs = (performance.now() - t1) / queries.length;
  // Common-term query (worst case: long postings).
  const t2 = performance.now();
  for (let i = 0; i < 20; i++) index.search(`${vocab.words[0]} ${vocab.words[1]} ${vocab.words[2]}`, { k: 10 });
  const commonMs = (performance.now() - t2) / 20;

  const t3 = performance.now();
  const shards = docs.map((d) => encodeBm25Shard(index.exportShard(d.id)!));
  const exportMs = performance.now() - t3;
  const bytes = shards.reduce((a, s) => a + s.byteLength, 0);
  const t4 = performance.now();
  const loaded = new Bm25Index();
  for (const [i, s] of shards.entries()) loaded.addShard(decodeBm25Shard(s, docs[i].id)!);
  const loadMs = performance.now() - t4;

  return {
    tokens: made,
    docs: docs.length,
    chunks: index.size.chunks,
    terms: index.size.terms,
    buildMs: Math.round(buildMs),
    memoryMB: Math.round(heapMB),
    queryMs: +queryMs.toFixed(2),
    commonTermQueryMs: +commonMs.toFixed(2),
    shardExportMs: Math.round(exportMs),
    shardMB: +(bytes / 1048576).toFixed(1),
    shardLoadMs: Math.round(loadMs),
  };
}

const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0);
for (const n of sizes.length ? sizes : [1e6, 1e7]) console.log(JSON.stringify(run(n)));
