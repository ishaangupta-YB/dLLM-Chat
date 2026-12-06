// CLI for the BEIR evaluator (see evaluate.ts for config names).
//   npx vite-node --config vitest.config.ts scripts/kb-bench/beir/run.ts -- --set scifact --config hybrid [--config ...] [--trec]
// Writes bench/runs/beir/<set>/<config>.json; prints one summary line per run.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { RUNS, loadSet } from './common';
import { parseConfig, resetMemo, runConfig, summaryLine } from './evaluate';

async function main() {
  const argv = process.argv.slice(2);
  const sets: string[] = [];
  const configs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--set') sets.push(argv[++i]);
    else if (argv[i] === '--config') configs.push(argv[++i]);
  }
  const trec = argv.includes('--trec');
  const skip = argv.includes('--skip-existing');
  if (!sets.length || !configs.length) {
    console.error('usage: run.ts --set <scifact|nfcorpus|fiqa> --config <name> [--config ...] [--trec]');
    process.exit(2);
  }
  for (const s of sets) {
    const set = loadSet(s);
    resetMemo();
    for (const name of configs) {
      if (skip && existsSync(path.join(RUNS, s, `${name}.json`))) continue;
      const r = await runConfig(set, parseConfig(name), trec);
      console.log(summaryLine(r));
    }
  }
}

void main();
