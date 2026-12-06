#!/usr/bin/env bash
# Runs the full configuration grid for one set (embeddings must be cached or are built on the fly).
# Usage: scripts/kb-bench/beir/plan.sh <set> <group>   group: main | chunk | gemma
set -euo pipefail
cd "$(dirname "$0")/../../.."
SET=$1; GROUP=$2
C=()
add() { for x in "$@"; do C+=(--config "$x"); done; }
case $GROUP in
  main)
    add dense dense-exact dense+rescore=1 hybrid hybrid-exact dense+k=10 hybrid+k=10 dense+k=1000 hybrid+k=1000
    for f in 0.03 0.05 0.1 0.2; do add dense+rescore=$f+minRescore=100; done
    for k in 10 20 30 100 200; do add hybrid+rrfK=$k; done
    add hybrid+wDense=0.5 hybrid+wDense=1.5 hybrid+wDense=2 hybrid+depth=200 hybrid+depth=1000
    for a in 0.1 0.2 0.3 0.4 0.5 0.6 0.7 0.8 0.9; do add convex+alpha=$a; done
    ;;
  chunk) add dense+target=100 dense+target=400 dense+target=10000 hybrid+target=100 hybrid+target=400 hybrid+target=10000 ;;
  rec) add hybrid+tok=porter hybrid+rrfK=20+tok=porter convex+alpha=0.4+tok=porter dense+rescore=0.1+minRescore=100 ;;
  gemma) add dense+model=gemma dense-exact+model=gemma hybrid+model=gemma hybrid-exact+model=gemma ;;
esac
NODE_OPTIONS="--expose-gc --max-old-space-size=4096" NODE_USE_ENV_PROXY=1 npx vite-node --config vitest.config.ts scripts/kb-bench/beir/run.ts -- --set "$SET" "${C[@]}" --trec --skip-existing
