// Vector index benchmark: binary Hamming scan + int8 rescoring, brute force.
// Run: npx vite-node --config vitest.config.ts scripts/kb-bench/vectors.ts [-- 100000x384 1000000x256]
import { VectorIndex, cosine } from '@/lib/kb/index/vectors';

function rng(seed: number) {
  let a = seed >>> 0;
  const uni = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(uni() + 1e-12)) * Math.cos(2 * Math.PI * uni());
}

function run(n: number, dim: number) {
  const normal = rng(7);
  const clusters = Math.max(10, Math.round(n / 200));
  const centres = Array.from({ length: clusters }, () => Float32Array.from({ length: dim }, normal));
  const perDoc = 200;
  const mem = () => {
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };
  global.gc?.();
  const m0 = mem();
  const index = new VectorIndex({ modelId: 'bench', dim, dtype: 'fp32' });
  const sample: Float32Array[] = [];
  const t0 = performance.now();
  for (let d = 0; d * perDoc < n; d++) {
    const count = Math.min(perDoc, n - d * perDoc);
    const vecs = Array.from({ length: count }, (_, i) => Float32Array.from(centres[(d * perDoc + i) % clusters], (x) => x + 0.5 * normal()));
    if (d % 50 === 0) sample.push(...vecs);
    index.add(`d${String(d).padStart(6, '0')}`, vecs.map((_, i) => ({ id: `c${i}`, start: i * 10, end: i * 10 + 9 })), vecs);
  }
  const addMs = performance.now() - t0;
  global.gc?.();
  const memMB = (mem() - m0) / 1048576;

  const queries = Array.from({ length: 20 }, (_, i) => Float32Array.from(centres[(i * 13) % clusters], (x) => x + 0.5 * normal()));
  index.search(queries[0], { k: 10 });
  const time = (opts: Parameters<VectorIndex['search']>[1]) => {
    const t = performance.now();
    for (const q of queries) index.search(q, opts);
    return +((performance.now() - t) / queries.length).toFixed(2);
  };
  const defaultMs = time({ k: 10 });
  const binaryOnlyMs = time({ k: 10, rescoreFraction: 0, minRescore: 10 });
  const rescore10Ms = time({ k: 10, rescoreFraction: 0.1 });

  // Recall@10 on a sample (exact cosine over the sampled subset only).
  const sub = new VectorIndex({ modelId: 'bench', dim, dtype: 'fp32' });
  sub.add('s', sample.map((_, i) => ({ id: String(i), start: i, end: i + 1 })), sample);
  let found = 0;
  for (const q of queries) {
    const exact = sample.map((v, i) => ({ i, s: cosine(q, v) })).sort((a, b) => b.s - a.s).slice(0, 10).map((x) => String(x.i));
    const got = new Set(sub.search(q, { k: 10 }).map((h) => h.chunkId));
    found += exact.filter((id) => got.has(id)).length;
  }

  const t1 = performance.now();
  const ids = Array.from({ length: Math.ceil(n / perDoc) }, (_, d) => `d${String(d).padStart(6, '0')}`);
  const bufs = ids.map((id) => index.exportShard(id)!);
  const exportMs = performance.now() - t1;
  const t2 = performance.now();
  const loaded = new VectorIndex({ modelId: 'bench', dim, dtype: 'fp32' });
  for (const b of bufs) loaded.addShard(b);
  const loadMs = performance.now() - t2;

  return {
    vectors: n,
    dim,
    addMs: Math.round(addMs),
    memoryMB: Math.round(memMB),
    queryMsDefault5pct: defaultMs,
    queryMsBinaryScanOnly: binaryOnlyMs,
    queryMsRescore10pct: rescore10Ms,
    recallAt10Clustered: +(found / (queries.length * 10)).toFixed(3),
    recallSample: sample.length,
    segmentMB: +(bufs.reduce((a, b) => a + b.byteLength, 0) / 1048576).toFixed(1),
    exportMs: Math.round(exportMs),
    loadMs: Math.round(loadMs),
  };
}

const specs = process.argv.slice(2).filter((a) => /^\d+x\d+$/.test(a));
for (const s of specs.length ? specs : ['100000x384']) {
  const [n, dim] = s.split('x').map(Number);
  console.log(JSON.stringify(run(n, dim)));
}
