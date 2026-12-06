# Benchmark dataset builders (workstream B1)

Everything is seeded (2026) and re-runnable. Raw downloads go to `bench/raw/<dataset>/` (untrusted data, gitignored),
built sets to `bench/sets/<set>.json` (gitignored), manifests (exact sampled ids) to `tests/eval/manifests/<set>.json` (committed).
If a manifest exists a builder reuses its ids instead of re-sampling; delete the manifest to re-sample.
Always run Python with `-I` from the repo root.

```bash
PY=bench/.venv/bin/python
$PY -I scripts/kb-bench/datasets/download.py                 # HF snapshots pinned to the current revision sha
$PY -I scripts/kb-bench/datasets/build_hotpotqa.py           # hotpotqa, hotpotqa-oracle (+ -mini)
$PY -I scripts/kb-bench/datasets/build_multihop_rag.py       # multihop-rag
$PY -I scripts/kb-bench/datasets/build_frames.py             # frames (live Wikipedia; cached in bench/raw/frames/wiki)
$PY -I scripts/kb-bench/datasets/build_financebench.py       # financebench (+ PDFs from raw.githubusercontent.com)
$PY -I scripts/kb-bench/datasets/build_ragbench.py           # ragbench-techqa, ragbench-covidqa (optional)
```

Each builder validates the set against `tests/eval/types.ts` (unique doc names per collection, mime/extension match,
goldDocs exist, id prefix) and reports the share of verbatim evidence. `common.py` holds the stratified sampler
(largest-remainder allocation, seeded shuffle per stratum, stratified dev/test split) and `-mini` generation
(8 dev items, round-robin over types).
Details and statistics: `reports/kb-bench/B1-datasets.md`.
