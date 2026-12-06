#!/usr/bin/env bash
# Runs one configuration of the KB agent over the benchmark sets (docs/kb/BENCH.md).
#
#   scripts/kb-bench/suite.sh <tag> <split> [sets...] -- [extra run.ts args]
#
# e.g. scripts/kb-bench/suite.sh base-r1 dev hotpotqa multihop-rag -- --effort low
# Needs a running app server with the model keys (default http://localhost:3000;
# BASE=... to change) and bench/sets/<set>.json (scripts/kb-bench/datasets/).
# Writes bench/runs/<tag>/<set>-<split>/ and a log next to it. Sets run one after
# another (each set runs CONCURRENCY questions at a time, default 6).
set -euo pipefail
cd "$(dirname "$0")/../.."
tag=$1; split=$2; shift 2
sets=(); extra=()
while (($#)); do
  if [[ $1 == -- ]]; then shift; extra=("$@"); break; fi
  sets+=("$1"); shift
done
((${#sets[@]})) || sets=(hotpotqa hotpotqa-oracle multihop-rag frames financebench)
mkdir -p "bench/runs/$tag"
for s in "${sets[@]}"; do
  [[ -f bench/sets/$s.json ]] || { echo "skip $s: bench/sets/$s.json missing"; continue; }
  out="bench/runs/$tag/$s-$split"
  echo "== $tag $s $split → $out"
  NODE_USE_ENV_PROXY=1 npx vite-node --config vitest.config.ts scripts/kb-eval/run.ts -- \
    --set "bench/sets/$s.json" --mode live --split "$split" --base "${BASE:-http://localhost:3000}" \
    --concurrency "${CONCURRENCY:-6}" --events --tag "$tag" --out "$out" "${extra[@]}" \
    > "bench/runs/$tag/$s-$split.log" 2>&1 || echo "!! $s failed (see bench/runs/$tag/$s-$split.log)"
  grep -E '^\| (Items|Accuracy|Grounded|Latency)' "$out/summary.md" 2>/dev/null | head -4 || true
done
