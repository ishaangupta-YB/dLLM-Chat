// Tables and significance tests over saved runs (bench/runs/beir/<set>/<config>.json).
//   npx vite-node --config vitest.config.ts scripts/kb-bench/beir/analyze.ts -- [--out file.md]
// Every ablation row is compared with its default (paired two-sided
// randomization test on per-query nDCG@10, 10,000 sign flips, seed 2026),
// with Holm–Bonferroni across the three sets for that row.
// Also: npx vite-node ... analyze.ts -- --compare <set> <configA> <configB>
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RUNS, holm, randomizationTest } from './common';
import type { RunResult } from './evaluate';

const SETS = ['scifact', 'nfcorpus', 'fiqa'];

function load(set: string, cfg: string): RunResult | undefined {
  const f = path.join(RUNS, set, `${cfg}.json`);
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as RunResult) : undefined;
}
const f3 = (x: number | undefined) => (x == null || Number.isNaN(x) ? '–' : x.toFixed(3));
const fp = (p: number) => (p < 0.0001 ? '<1e-4' : p.toFixed(4));

function pair(a: RunResult, b: RunResult) {
  const bi = new Map(b.perQuery.map((p) => [p.id, p.ndcg10]));
  const xs = a.perQuery.map((p) => p.ndcg10);
  const ys = a.perQuery.map((p) => {
    const v = bi.get(p.id);
    if (v == null) throw new Error(`query ${p.id} missing in ${b.config.name}`);
    return v;
  });
  return randomizationTest(ys, xs); // diff = b − a
}

/** Ablation table: rows = configs; per set nDCG@10, Δ vs base, raw p and Holm p (over the sets). */
function ablation(title: string, base: string, rows: string[], sets = SETS): string {
  const lines = [`#### ${title}`, '', `Baseline: \`${base}\`. Δ = nDCG@10(row) − nDCG@10(baseline); p = paired randomization (10k); Holm over the ${sets.length} sets.`, ''];
  lines.push(`| config | ${sets.map((s) => `${s} nDCG@10 | Δ | p | p_Holm`).join(' | ')} | ${sets.map((s) => `${s} R@100`).join(' | ')} |`);
  lines.push(`|---|${sets.map(() => '---|---|---|---').join('|')}|${sets.map(() => '---').join('|')}|`);
  for (const cfg of [base, ...rows]) {
    const cells: string[] = [];
    const ps: number[] = [];
    const res = sets.map((s) => {
      const a = load(s, base);
      const b = load(s, cfg);
      if (!a || !b) return undefined;
      if (cfg === base) return { b, diff: 0, p: 1 };
      const t = pair(a, b);
      return { b, diff: t.diff, p: t.p };
    });
    res.forEach((r) => r && cfg !== base && ps.push(r.p));
    const adj = holm(ps);
    let j = 0;
    for (const r of res) {
      if (!r) {
        cells.push('–', '–', '–', '–');
        continue;
      }
      if (cfg === base) cells.push(f3(r.b.ndcg10), '', '', '');
      else {
        cells.push(f3(r.b.ndcg10), (r.diff >= 0 ? '+' : '') + r.diff.toFixed(3), fp(r.p), fp(adj[j++]));
      }
    }
    const rc = res.map((r) => (r ? f3(r.b.recall100) : '–'));
    lines.push(`| \`${cfg}\` | ${cells.join(' | ')} | ${rc.join(' | ')} |`);
  }
  return lines.join('\n') + '\n';
}

function mainTable(rows: [string, string][], sets = SETS): string {
  const lines = ['| retriever | config | ' + sets.map((s) => `${s} nDCG@10 | R@100 | MRR@10`).join(' | ') + ' |', '|---|---|' + sets.map(() => '---|---|---').join('|') + '|'];
  for (const [label, cfg] of rows) {
    const cells = sets.flatMap((s) => {
      const r = load(s, cfg);
      return r ? [f3(r.ndcg10), f3(r.recall100), f3(r.mrr10)] : ['–', '–', '–'];
    });
    lines.push(`| ${label} | \`${cfg}\` | ${cells.join(' | ')} |`);
  }
  return lines.join('\n') + '\n';
}

function costTable(rows: string[], sets = SETS): string {
  const lines = ['| set | config | chunks | search p50 ms | p95 ms | query embed p50/p95 ms | BM25 build s | BM25 typed arrays MB | BM25 heap Δ MB | vector index build s | vector bytes MB | vector heap Δ MB | doc embed chunks/s |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|'];
  const mb = (x?: number) => (x == null ? '–' : (x / 2 ** 20).toFixed(1));
  const s1 = (x?: number) => (x == null ? '–' : (x / 1000).toFixed(2));
  for (const s of sets)
    for (const cfg of rows) {
      const r = load(s, cfg);
      if (!r) continue;
      const e = r.build.embed as { chunksPerSec?: number } | undefined;
      lines.push(
        `| ${s} | \`${cfg}\` | ${r.build.chunks} | ${r.latencyMs.p50.toFixed(2)} | ${r.latencyMs.p95.toFixed(2)} | ${r.queryEmbedMs ? `${r.queryEmbedMs.p50.toFixed(1)} / ${r.queryEmbedMs.p95.toFixed(1)}` : '–'} | ${s1(r.build.bm25Ms)} | ${mb(r.build.bm25Bytes)} | ${mb(r.build.bm25HeapDelta)} | ${s1(r.build.vectorMs)} | ${mb(r.build.vectorBytes)} | ${mb(r.build.vectorHeapDelta)} | ${e?.chunksPerSec ? e.chunksPerSec.toFixed(1) : '–'} |`,
      );
    }
  return lines.join('\n') + '\n';
}

function main() {
  const argv = process.argv.slice(2);
  const ci = argv.indexOf('--compare');
  if (ci >= 0) {
    const [set, a, b] = argv.slice(ci + 1);
    const ra = load(set, a)!;
    const rb = load(set, b)!;
    console.log(JSON.stringify({ set, a, b, ndcgA: ra.ndcg10, ndcgB: rb.ndcg10, ...pair(ra, rb) }));
    return;
  }
  const out: string[] = [];
  out.push('### Main results (service@100: every retriever called with k = 100 chunks, MaxP to documents)\n');
  out.push(
    mainTable([
      ['BM25 (kb.bm25)', 'bm25'],
      ['Dense arctic-xs, binary + int8 (kb.semantic)', 'dense'],
      ['Dense arctic-xs, int8 only (rescore 100 %)', 'dense+rescore=1'],
      ['Dense arctic-xs, exact float', 'dense-exact'],
      ['Hybrid RRF (kb.hybrid)', 'hybrid'],
      ['Hybrid RRF, exact float dense', 'hybrid-exact'],
      ['Dense EmbeddingGemma q4 256d, binary + int8', 'dense+model=gemma'],
      ['Dense EmbeddingGemma, exact float', 'dense-exact+model=gemma'],
      ['Hybrid RRF with EmbeddingGemma', 'hybrid+model=gemma'],
    ]),
  );
  out.push('\n### Agent default call (k = 10 chunks) and deep retrieval (k = 1000 chunks, index maximum)\n');
  out.push(
    mainTable([
      ['BM25 k=10', 'bm25+k=10'],
      ['Dense k=10', 'dense+k=10'],
      ['Hybrid k=10', 'hybrid+k=10'],
      ['BM25 k=1000', 'bm25+k=1000'],
      ['Dense k=1000', 'dense+k=1000'],
      ['Hybrid k=1000', 'hybrid+k=1000'],
    ]),
  );
  out.push('\n### Cost\n');
  out.push(costTable(['bm25', 'dense', 'dense-exact', 'hybrid', 'dense+model=gemma']));
  out.push('\n### Ablations\n');
  out.push(ablation('BM25 k1', 'bm25', ['bm25+k1=0.6', 'bm25+k1=0.9', 'bm25+k1=1.5', 'bm25+k1=2.0']));
  out.push(ablation('BM25 b', 'bm25', ['bm25+b=0.3', 'bm25+b=0.5', 'bm25+b=0.9', 'bm25+b=1.0']));
  out.push(ablation('Tokenisation (BM25)', 'bm25', ['bm25+tok=kbv', 'bm25+tok=nostop', 'bm25+tok=nostem', 'bm25+tok=nostop-nostem', 'bm25+tok=porter', 'bm25+tok=lucene']));
  out.push(ablation('Chunk size (BM25)', 'bm25', ['bm25+target=100', 'bm25+target=400', 'bm25+target=10000']));
  out.push(ablation('Chunk size (dense)', 'dense', ['dense+target=100', 'dense+target=400', 'dense+target=10000']));
  out.push(ablation('Chunk size (hybrid)', 'hybrid', ['hybrid+target=100', 'hybrid+target=400', 'hybrid+target=10000']));
  out.push(
    ablation('Rescore share (dense; floor removed with minRescore=100 unless noted)', 'dense', [
      'dense+rescore=0.03+minRescore=100',
      'dense+rescore=0.05+minRescore=100',
      'dense+rescore=0.1+minRescore=100',
      'dense+rescore=0.2+minRescore=100',
      'dense+rescore=1',
      'dense-exact',
    ]),
  );
  out.push(ablation('RRF k (hybrid)', 'hybrid', ['hybrid+rrfK=10', 'hybrid+rrfK=20', 'hybrid+rrfK=30', 'hybrid+rrfK=100', 'hybrid+rrfK=200']));
  out.push(ablation('RRF weights and depth (hybrid)', 'hybrid', ['hybrid+wDense=0.5', 'hybrid+wDense=1.5', 'hybrid+wDense=2', 'hybrid+depth=200', 'hybrid+depth=1000']));
  out.push(ablation('Convex combination, min-max normalised (alpha = weight on dense)', 'hybrid', ['convex+alpha=0.1', 'convex+alpha=0.2', 'convex+alpha=0.3', 'convex+alpha=0.4', 'convex+alpha=0.5', 'convex+alpha=0.6', 'convex+alpha=0.7', 'convex+alpha=0.8', 'convex+alpha=0.9']));
  const extra = argv.indexOf('--extra');
  if (extra >= 0) {
    const [title, base, ...rows] = argv.slice(extra + 1);
    out.push(ablation(title, base, rows));
  }
  const text = out.join('\n');
  const oi = argv.indexOf('--out');
  if (oi >= 0) writeFileSync(argv[oi + 1], text);
  else console.log(text);
}
main();
