# KB benchmark suite: protocol (pre-registered 2026-12-06)

This file fixes the protocol **before** any benchmark result was seen. Results and the analysis
are appended in `## Results` at the bottom; any change to the protocol after that point is listed in
`## Deviations` with the reason. Nothing below may be changed to make a number look better.

## Questions the suite answers

1. **Retrieval** (no LLM): how good are the KB's BM25, dense (arctic-embed-xs, binary + int8
   rescoring) and hybrid (RRF) retrievers against published baselines on standard IR sets?
2. **End to end**: given a library ingested by the real pipeline, does the real RLM agent
   (QuickJS cells, Mercury dLLM through the app's `/api/kb/*` routes) answer correctly, cite
   verbatim, stay faithful to what it read, and abstain when the library lacks the answer?
3. **Where errors come from**: retrieval misses vs reasoning/synthesis errors (oracle-context runs).
4. **Cost**: latency, server calls, tokens, egress characters and dollars per question.

## Datasets (Hugging Face unless noted)

| Set | Source | What it tests | Sample (seed 2026) | Library per question |
|---|---|---|---|---|
| `beir-scifact`, `beir-nfcorpus`, `beir-fiqa` | BEIR (`BeIR/*`, `BeIR/*-qrels`), test split | retrieval only | all test queries | whole corpus |
| `hotpotqa` | `hotpotqa/hotpot_qa`, config `distractor`, **validation** split (test answers are withheld) | 2-hop bridge + comparison, supporting facts | 300 questions, stratified by type and level → 100 dev / 200 test | pooled corpus: every paragraph of the 300 questions, one doc per Wikipedia title (~3k docs) |
| `hotpotqa-oracle` | same items | reasoning with perfect retrieval | the same 300 | only the question's 2 gold paragraphs |
| `multihop-rag` | `yixuantt/MultiHopRAG` (corpus + queries) | multi-doc news inference, comparison, temporal, **null** (unanswerable) | 300 queries, stratified by `question_type` → 100 dev / 200 test | the full 609-article corpus |
| `frames` | `google/frames-benchmark` (+ Wikipedia text via the MediaWiki API) | 2–15 article multi-hop: numeric, tabular, temporal, multiple constraints, post-processing | 150 questions, stratified by reasoning type → 50 dev / 100 test | pooled: every linked article of the 150 questions |
| `financebench` | `PatronusAI/financebench` (+ the filings' PDFs) | numeric reasoning over long real PDFs (ingestion included) | up to 60 questions with a reachable PDF → 20 dev / 40 test | the question's own filing (single-document library, the FinanceBench "single store" setting) |
| `ragbench-*` (optional) | `galileo-ai/ragbench` test split | domain RAG faithfulness (TRACe) | 100 per subset | the example's own documents |

Stratified sampling uses a seeded shuffle within each stratum; the sampled ids, seed and split
are committed in `tests/eval/manifests/<set>.json`, so a set can be rebuilt byte-for-byte from the
public data. Downloaded data and built sets live in `bench/` (gitignored; licences differ:
HotpotQA CC BY-SA 4.0, FRAMES Apache-2.0, MultiHop-RAG MIT (per its repo), FinanceBench
CC BY-NC 4.0, Wikipedia CC BY-SA 4.0, BEIR per-dataset).

## Metrics

**Retrieval (BEIR).** nDCG@10 (primary, as in BEIR), Recall@100, MRR@10, query latency p50/p95,
index build time. Chunk hits are pooled to the document by max score (MaxP). Published reference
points are quoted with their source; differences in tokenisation and chunking are stated.

**End to end, rule based (deterministic).**
- *Accuracy (contains)*: a normalised gold answer occurs in the answer as a whole-token phrase
  (SQuAD normalisation; MultiHop-RAG's official metric is this containment check).
- *Answer F1*: SQuAD/HotpotQA token F1 against the best gold answer. The agent writes full
  sentences, so EM is not meaningful and is not reported as a headline number.
- *Grounded accuracy*: correct **and** at least one verbatim citation (re-sliced from the
  canonical text) that overlaps the gold evidence (or, without gold evidence, any valid citation).
- *Citation exact rate*, *evidence F1*, *cited-document recall* (share of gold documents some
  citation points into), *abstention precision/recall* (null and unanswerable questions).

**End to end, LLM judged** (RAGAS; judge = Cloudflare Workers AI `@cf/openai/gpt-oss-120b`, a
different model family from the system under test, temperature 0):
- *Answer accuracy*: semantic equivalence with the gold answer (FRAMES uses an LLM autorater; we
  use the FRAMES autorater prompt for FRAMES and RAGAS answer accuracy elsewhere).
- *Faithfulness*: share of the answer's claims supported by the retrieved context
  (`EvalResult.contexts`: what the agent printed and read).
- *Context recall*: share of the gold answer's claims attributable to the retrieved context.
- The judge is validated before it is trusted: Cohen's κ between judge correctness and
  rule-based containment on items where the rule is reliable (short gold answers), plus a
  manual audit of 30 disagreements, reported with the results.

**Cost.** Latency p50/p95, server calls, turns, input/output tokens, egress characters, $.

## Statistics

- Proportions: Wilson 95% intervals. Means of bounded scores: percentile bootstrap 95% (10k).
- A/B on the same items: exact McNemar test (binary) and paired bootstrap of the difference
  (continuous); retrieval A/B: paired two-sided randomization test on per-query nDCG@10 (10k).
- Several comparisons at once: Holm–Bonferroni at α = 0.05.
- Run-to-run noise: the dev split is run twice for the baseline; the per-item flip rate bounds
  what counts as a real change.

## Tuning rules (no test-set leakage)

1. Every change is decided on **dev** items only (dev splits of all sets together).
2. A change is kept only if it improves the primary metric on dev without a significant
   regression in the others (Holm-corrected) and the unit suite stays green.
3. The **test** split is run exactly twice: once for the frozen baseline, once for the final
   configuration. Both are reported, with McNemar on the paired test items.
4. No item-specific rules, no prompt text taken from benchmark questions, no tuning on test.

## How to run

See `## Commands` (filled in as the tooling lands).

## Deviations

(none yet)

## Results

(pending)
