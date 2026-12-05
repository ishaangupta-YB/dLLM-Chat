# In-browser retrieval infrastructure for a large private KB (BM25, embeddings, hybrid, reranking, storage, compute, local LLMs)

Method note: npm metadata was pulled live from the npm registry on 2026-12-05. Model file sizes come from the Hugging Face tree API, and retrieval scores from the model cards (fetched with curl on 2026-12-05). WebLLM model VRAM figures come from `src/config.ts` on the web-llm `main` branch. I ran two local benchmarks in this session on Node v22.23.5 with 4 vCPUs (Linux container). They are labelled **[LOCAL-BENCH]** below.
- **Lexical benchmark.** The corpus was the 475 Next.js docs Markdown files (406k words of real English), cut into 200-word chunks. 3-word queries were sampled from the corpus. Scale 2 ≈ 4,068 chunks ≈ 1.06M tokens. Scale 20 ≈ 40,680 chunks ≈ 10.6M tokens; it used repeated text with 10% of tokens mutated to grow the vocabulary. Repeated text makes posting lists unusually long, so treat the 10M query latencies as near worst case.
- **Vector benchmark.** Random normalised vectors, single-threaded scalar JS with no WASM SIMD.
- **Caveats.** Browser numbers will differ: V8 is the same engine, but the browser has a smaller heap limit and Worker overhead. The scripts are in /tmp/claude-0/s/323075103991/scratchpad/bench/ (bench.mjs, vec.mjs). That folder is ephemeral.

Network limits during research:
- WebFetch could not resolve huggingface.co, but curl to its raw/API endpoints worked.
- The GitHub REST API was blocked for transformers.js and usearch, so I could not read transformers.js v4 release notes or the usearch WASM docs.
- Only small parts of the WebSearch results were usable.

## Lexical search libraries (MiniSearch, Orama, FlexSearch, wink-bm25, Lunr, custom BM25, Rust/WASM)

### Takeaway
Recommended setup: a custom BM25 inverted index with typed-array postings, in a dedicated Worker, sharded per document. MiniSearch 7.2 (real BM25+) is the ready-made fallback. In my benchmark the custom index built 2.4x faster than MiniSearch at ~1M tokens and 3.8x faster at ~10M, and queried 2.8x / 9x faster. Its memory use was close to FlexSearch's. MiniSearch is the best off-the-shelf choice up to about 5–10M tokens. Orama 3.x is the slowest and heaviest at scale: 611 ms per query and 370 MB serialised at 10M tokens. FlexSearch is the fastest but does not do BM25 ranking. Beyond 10M tokens, and certainly at 50M, none of the in-memory JS libraries is comfortable without sharding.

### Cited Findings
- **npm versions and status (2026-12-05):**
  - minisearch 7.2.0 (last modified 2025-09-16, MIT, unpacked 0.83 MB)
  - @orama/orama 3.1.18 (2026-07-27, Apache-2.0, 2.19 MB unpacked); @orama/plugin-embeddings 3.1.18 (4.3 MB)
  - flexsearch 0.8.212 (2025-09-06, Apache-2.0, 2.33 MB)
  - wink-bm25-text-search 3.1.2 (last modified 2022-11-21, MIT, 0.11 MB); effectively unmaintained
  - lunr 2.3.9 (2023-07-10); unmaintained
  - Sources: [npm minisearch](https://www.npmjs.com/package/minisearch), [npm @orama/orama](https://www.npmjs.com/package/@orama/orama), [npm flexsearch](https://www.npmjs.com/package/flexsearch), [npm wink-bm25-text-search](https://www.npmjs.com/package/wink-bm25-text-search), [npm lunr](https://www.npmjs.com/package/lunr)
- **`tantivy-wasm` does not exist on npm** (404 on 2026-12-05). I found no maintained Tantivy-in-browser package. — [npm registry](https://registry.npmjs.org/tantivy-wasm)
- **Ranking functions, checked in the installed source code:**
  - MiniSearch 7.2.0 uses BM25+ (`BM25Score`, default params k=1.2, b=0.7, d=0.5).
  - Orama 3.1.18 implements `BM25(tf, …)` in `components/algorithms.js`, has a `remove` method, and ships stemmers/tokenisers for about 30 languages.
  - wink-bm25-text-search implements BM25F (field weights).
  - FlexSearch's README advertises a "custom score function" and contextual/resolution scoring, not BM25.
  - Sources: [MiniSearch repo](https://github.com/lucaong/minisearch), [Orama repo](https://github.com/oramasearch/orama), [wink-bm25-text-search repo](https://github.com/winkjs/wink-bm25-text-search), [FlexSearch README](https://raw.githubusercontent.com/nextapps-de/flexsearch/HEAD/README.md)
- **[LOCAL-BENCH] ~1.06M tokens (4,068 chunks).** Query = mean of 50 queries, top 20; serialised = JSON/export size.

  | Library | Build | Heap | Query | Serialised |
  |---|---|---|---|---|
  | MiniSearch (exact) | 1.09 s | +46 MB | 2.3 ms | 5.5 MB |
  | MiniSearch (prefix + fuzzy 0.2) | 0.91 s | +46 MB | 13.5 ms | — |
  | Orama | 1.26 s | +75 MB | 14.6 ms | 36.2 MB (persist plugin, JSON) |
  | FlexSearch (strict, resolution 9) | 0.72 s | +16 MB | 0.25 ms | 3.0 MB |
  | Custom BM25 (Map dict + Uint32Array postings) | 0.40 s | +18 MB | 0.82 ms | 4.1 MB (raw binary) |

  — local benchmark (bench.mjs)
- **[LOCAL-BENCH] ~10.6M tokens (40,680 chunks):**

  | Library | Build | Heap | Query | Serialised |
  |---|---|---|---|---|
  | MiniSearch | 17.6 s | +411 MB | 64 ms | 61 MB |
  | MiniSearch (fuzzy) | — | — | 359 ms | — |
  | Orama | 19.5 s | +715 MB | 611 ms | 370 MB |
  | FlexSearch | 9.0 s | +75 MB | 2.4 ms | 34 MB |
  | Custom BM25 | 4.6 s | +186 MB | 7.1 ms | 43 MB |

  The custom BM25 implementation was naive: a dense score array plus a full sort, with no top-k heap and no WAND. — local benchmark
- **FlexSearch's own benchmark reports extra memory allocated during search, not index size:** MiniSearch 4,777, Orama 5,355, FlexSearch 16. An older run listed Orama at 12,881. — [FlexSearch README](https://raw.githubusercontent.com/nextapps-de/flexsearch/HEAD/README.md) (vendor benchmark)

### Inferences
- **Scaling to ~50M tokens.** Extrapolating linearly from the 10M results, the scale is ~200k chunks of 200 words:
  - MiniSearch: ~2 GB heap and ~90 s build, which is not viable in one tab.
  - Orama: ~3.5 GB.
  - Custom BM25 with typed arrays: ~0.9 GB, and lower with delta+varint-compressed postings, which typically gives 3–5x on postings.
  - FlexSearch: ~0.4 GB, but not BM25.
  - So at 50M tokens the index should be (a) a custom compact BM25, (b) sharded per file or per group of files with lazy loading of shards from OPFS, or (c) SQLite FTS5 in WASM on OPFS (disk-backed, real BM25 via `bm25()`). FTS5 is the strongest candidate for the 10–50M range because the index lives on disk rather than in the JS heap. I did not measure it here.
- **Incremental updates.** All the libraries support add. MiniSearch supports `discard`/`remove` (lazy compaction), and Orama supports `remove`. A per-document shard design makes deletes trivial: drop the shard and adjust the global N and avgdl stats used for IDF. That suits "hundreds of files" updated one at a time.
- **Query features for an agent primitive:**
  - Phrase search can be done as a BM25 candidate pass, then a regex/substring check over the chunk text, which is cheap because chunks are small.
  - Prefix and fuzzy are available in MiniSearch and Orama, but cost 5–6x latency.
  - For RLM-style tools, exact `grep` over raw text (a linear scan of ~50 MB of text, roughly tens of ms in a Worker) is a useful separate primitive that does not depend on any index.
- **Multilingual tokenisation:** use `Intl.Segmenter` (word granularity) for CJK/Thai, and Orama's or Snowball stemmers for European languages. For BM25 it is often better to skip stemming and index both the stemmed and the raw form.
- **Bundle size.** Unpacked npm sizes overstate it. MiniSearch is known to be small (roughly 6–7 KB gzipped by common reports; I did not verify this), and a custom BM25 is under 3 KB.

### Gaps
- I did not benchmark Lunr (immutable index, so no incremental add; unmaintained since 2020/2023), wink-bm25 (needs a `consolidate()` step before search, so it is not incremental), or SQLite FTS5 WASM.
- No browser-measured numbers; all lexical numbers are from Node.
- No verified gzipped bundle sizes (bundlephobia not reachable).

## Embedding models in the browser (transformers.js)

### Takeaway
Default: **snowflake-arctic-embed-xs** (23 MB int8, 384-d, BEIR 50.15) or **granite-embedding-small-english-r2** (52 MB int8, 384-d, BEIR 50.9, 8k context). Either can be ready within seconds and works on WASM.

Quality upgrade on WebGPU devices: **EmbeddingGemma-300m** (175–197 MB q4/q4f16, 768-d with Matryoshka down to 128-d, MTEB-Eng v2 68.36, multilingual 61.15). Use it for multilingual KBs.

Qwen3-Embedding-0.6B (568–614 MB quantised) is too heavy as a default. Multilingual fallback: multilingual-e5-small (118 MB int8).

### Cited Findings
- **ONNX file sizes on Hugging Face (2026-12-05), with quality scores:**

  | Model | Download sizes (ONNX) | Quality (model card) |
  |---|---|---|
  | EmbeddingGemma-300m (onnx-community) | fp32 1,235 MB; fp16 617 MB; q8 "quantized" 309 MB; q4 197 MB; q4f16 175 MB | MTEB-Eng v2 mean: 68.36 (768d), 67.80 (512d), 66.89 (256d), 65.09 (128d). MTEB-Multilingual v2 mean: 61.15 (768d), 59.68 (256d) |
  | bge-small-en-v1.5 (Xenova) | int8 34 MB; q4f16 36 MB; fp16 67 MB | — |
  | bge-base-en-v1.5 | int8 110 MB; q4f16 96 MB; fp16 218 MB | — |
  | gte-small (Supabase) | int8 34 MB; fp16 67 MB | — |
  | snowflake-arctic-embed-xs | int8 23 MB; fp16 45 MB | BEIR nDCG@10 50.15; 22M params; 384-d |
  | snowflake-arctic-embed-s | int8 34 MB | BEIR 51.98; 33M params; 384-d |
  | snowflake-arctic-embed-m | — | BEIR 54.90; 110M params; 768-d |
  | snowflake-arctic-embed-m-v2.0 | int8 311 MB; q4f16 451 MB | BEIR 55.4 at 768d, 54.4 at 256d (MRL); MIRACL 55.2 |
  | mxbai-embed-xsmall-v1 | int8 24 MB; q4f16 33 MB | — |
  | all-MiniLM-L6-v2 | int8 23 MB; q4f16 30 MB | BEIR 41.95 |
  | multilingual-e5-small | int8 118 MB; fp16 235 MB | — |
  | nomic-embed-text-v1.5 | int8 137 MB; q4f16 111 MB; fp16 274 MB | MTEB 62.28 (768d), 61.04 (256d), 59.34 (128d); 8192 seq |
  | Qwen3-Embedding-0.6B | int8 614 MB; q4f16 568 MB; fp16 1.2 GB | MTEB-Eng v2 mean 70.70, retrieval 61.83 |
  | jina-embeddings-v3 | fp16 1,147 MB only | — |
  | potion-base-8M (static) | 30 MB | — |
  | granite-embedding-small-english-r2 | int8 52 MB; q4f16 57 MB | BEIR 50.9 |

  Other card details: bge-small-en-v1.5 BEIR 51.68 is quoted on the arctic card. The arctic card also quotes BEIR 53.25 for bge-base-en-v1.5 and for nomic-embed-text-v1.5 (53.01 in a second table). Qwen3-Embedding-0.6B has 1024-d with MRL and 32k context. granite-embedding-small-english-r2 has 47M params and 384-d.
  — [HF tree API / model pages: embeddinggemma ONNX](https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX), [arctic-xs](https://huggingface.co/Snowflake/snowflake-arctic-embed-xs), [arctic-m-v2.0](https://huggingface.co/Snowflake/snowflake-arctic-embed-m-v2.0), [mxbai-xsmall](https://huggingface.co/mixedbread-ai/mxbai-embed-xsmall-v1), [nomic v1.5](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5), [Qwen3-Embedding-0.6B ONNX](https://huggingface.co/onnx-community/Qwen3-Embedding-0.6B-ONNX), [Qwen3-Embedding-0.6B card](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B), [multilingual-e5-small](https://huggingface.co/Xenova/multilingual-e5-small), [jina v3](https://huggingface.co/jinaai/jina-embeddings-v3), [potion-base-8M](https://huggingface.co/minishlab/potion-base-8M), [granite small r2](https://huggingface.co/ibm-granite/granite-embedding-small-english-r2)
- **Snowflake's arctic-embed-m-v2.0 card:** "MRL for this model is 256" dims, and "Combine MRLed vectors with vector compression (Int4) to power retrieval in 128 bytes per doc" with about 3% degradation. — [arctic-m-v2.0](https://huggingface.co/Snowflake/snowflake-arctic-embed-m-v2.0)
- **IBM's granite card** reports GPU encoding speed of 199 docs/s for granite-small-r2 versus 138 for bge-small and e5-small-v2 (server GPU, not browser). — [granite small r2](https://huggingface.co/ibm-granite/granite-embedding-small-english-r2)
- **Package versions (2026-12-05):** @huggingface/transformers 4.3.2 (modified 2026-11-25; 10 MB unpacked). @mlc-ai/web-llm 0.2.89 (2026-11-17). — [npm @huggingface/transformers](https://www.npmjs.com/package/@huggingface/transformers), [npm @mlc-ai/web-llm](https://www.npmjs.com/package/@mlc-ai/web-llm)
- **WebGPU vs WASM throughput (Transformers.js WebGPU embedding benchmark, community runs):**
  - Discussion #3: batch 32 took 12,587 ms on WASM vs 385 ms on WebGPU, about 2.5 vs 83 chunks/s (BERT-class model). Discussion #6 is similar: 14,899 ms vs 365 ms.
  - The benchmark author reported a 64x speedup.
  - Community runs reach 30–89x speedups.
  - Sources: [benchmark space](https://huggingface.co/spaces/Xenova/webgpu-embedding-benchmark/discussions/3), [disc. 6](https://huggingface.co/spaces/Xenova/webgpu-embedding-benchmark/discussions/6), [disc. 105](https://huggingface.co/spaces/Xenova/webgpu-embedding-benchmark/discussions/105)
  - A daily.dev summary claims WASM beats WebGPU for models under 100M params. I could not verify this against a primary source, and the benchmark tables contradict it at batch ≥ 8. — [daily.dev](https://app.daily.dev/posts/webgpu-vs-webasm-browser-inference-benchmarks-gnqxjm0ln)

### Inferences
- **Throughput budget.** Assume ~1,000–5,000 chunks for 1M tokens at 200–1,000 tokens per chunk, and ~100k–250k chunks for 50M tokens.
  - At roughly 80 chunks/s on WebGPU (BERT-small class, batch 32; the benchmark used seq ≤ 512), 1M tokens embeds in about 1 minute. 50M tokens would take about 30–60 minutes of background work.
  - On WASM (~2–10 chunks/s for small models), 50M tokens is impractical, measured in hours.
  - So embeddings must be **lazy and prioritised**, not eager. BM25 is built immediately at ingestion. Embeddings fill in progressively: recent and pinned documents first, then the rest during idle time. On WASM-only devices, embed only document/section summaries or the chunks the agent actually touches ("embed-on-read"), and rely on BM25 for the rest.
- **Model choice.** A 23–52 MB int8 model is cached once and loads in about 1–3 s from Cache Storage. EmbeddingGemma q4f16 (175 MB) is good value on WebGPU desktops: about +17 points on MTEB-Eng over MiniLM-class models, and with Matryoshka at 256d plus binary quantisation it stores 32 bytes per vector.
  - Key rule: whichever model indexes the docs must also embed queries, so switching models means re-embedding. Store `model_id` + `dim` + `dtype` per vector table.
- **Caching.** transformers.js uses Cache Storage by default for model files (`env.useBrowserCache`). Further steps:
  - Pre-fetch the model in the Worker after the first idle period.
  - Show a progress callback.
  - Never block the first BM25 query on the model download.
  - Optionally mirror files into OPFS and serve them via `env.customCache` (exact v4 API not verified).

### Gaps
- I could not read transformers.js v4 release notes (GitHub API blocked), so I could not confirm v4 changes (e.g. WebGPU defaults, new ONNX Runtime Web version, Node/Deno/Bun WebGPU).
- No browser-measured chunks/s for EmbeddingGemma, Qwen3-Embedding, granite-r2 or arctic-xs. The MTEB retrieval scores for mxbai-embed-xsmall, gte-small and multilingual-e5-small were not captured from their cards. Jina v3 small, nomic v2 and EmbeddingGemma's exact BEIR retrieval subscore were not verified.

## Vector search in the browser (brute force int8/binary vs HNSW, sqlite-vec, PGlite)

### Takeaway
At 100k chunks, brute force in a Worker is enough. A binary scan of 256–768 dims takes 2.5–5 ms in plain JS; then rescore the top ~200–500 with int8 or float vectors. That gives exact-quality top-k with no ANN index to build, persist or update, which keeps incremental updates trivial. At 1M chunks, binary scan plus rescoring is still about 20–60 ms in JS. HNSW is not needed until well beyond the KB sizes in scope, and the HNSW WASM packages are largely unmaintained.

### Cited Findings
- **[LOCAL-BENCH] Single-threaded scalar JS:**

  | Corpus | float32 | int8 | binary (Hamming, popcount) | Memory |
  |---|---|---|---|---|
  | 100k × 384 | 46.7 ms/query | 42.4 ms | 2.5 ms | f32 154 MB / int8 38 MB / binary 4.8 MB |
  | 100k × 768 | 124.5 ms | 84.5 ms | 5.0 ms | — |
  | 1M × 256 | 390 ms | 310 ms | 19.7 ms | f32 1,024 MB / int8 256 MB / binary 32 MB |
  | 1M × 768 | 1,038 ms | 832 ms | 62 ms | int8 768 MB / binary 96 MB |

  — local benchmark (vec.mjs)
- **Package status (npm, 2026-12-05):**
  - hnswlib-wasm 0.8.2: last modified 2023-07-08, 3 MB.
  - voy-search 0.6.3: 2023-09-20; Rust/WASM k-d tree.
  - usearch 2.26.5: 2026-10-18, actively maintained, 25 MB unpacked; browser/WASM support not verified.
  - sqlite-vec-wasm-demo 0.1.9: 2026-05-18; labelled a "demo".
  - @electric-sql/pglite 0.6.1: 2026-11-27, 27 MB unpacked.
  - @sqlite.org/sqlite-wasm 3.54.1-build1: 2026-10-19.
  - wa-sqlite 1.0.0: 2024-01-05 on npm.
  - @lancedb/lancedb 0.42.1: Node-native, not browser.
  - Sources: [npm hnswlib-wasm](https://www.npmjs.com/package/hnswlib-wasm), [npm voy-search](https://www.npmjs.com/package/voy-search), [npm usearch](https://www.npmjs.com/package/usearch), [npm sqlite-vec-wasm-demo](https://www.npmjs.com/package/sqlite-vec-wasm-demo), [npm @electric-sql/pglite](https://www.npmjs.com/package/@electric-sql/pglite), [npm @sqlite.org/sqlite-wasm](https://www.npmjs.com/package/@sqlite.org/sqlite-wasm), [npm wa-sqlite](https://www.npmjs.com/package/wa-sqlite)
- **Matryoshka truncation costs:** arctic-m-v2.0 loses −1.8% BEIR at 256d versus 768d. EmbeddingGemma at 256d is 66.89 versus 68.36 at 768d. — [arctic-m-v2.0](https://huggingface.co/Snowflake/snowflake-arctic-embed-m-v2.0), [EmbeddingGemma ONNX](https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX)

### Inferences
- **Speedups to expect.** WASM SIMD (i8x16 dot) usually gives 4–8x over scalar JS for int8, and a worker pool across cores adds roughly linear gains. That would put int8 at 1M × 256 well under 100 ms. These are estimates, not measured here.
- **Recommended layout:**
  - binary codes in memory (e.g. 768-d → 96 B per vector; 100k chunks = 9.6 MB)
  - int8 vectors in OPFS, paged in for rescoring
  - float32 not stored at all, or stored only for the current model
  - Binary-only recall is typically noticeably lower; rescoring the top 2–5% with int8 restores most of it. I did not measure recall here, because random vectors are meaningless for recall. The recall claim is a gap.
- **When HNSW would pay off.** Only at more than ~1M vectors with many queries per second, and it would cost build time, about 1.5–2x vector memory for graph links, and awkward deletes. Orama's vector search is brute force inside its heap-heavy structure (no evidence of a quantised path). PGlite+pgvector adds a ~27 MB package and a full Postgres WASM. sqlite-vec WASM is only a demo build. None is justified for this KB size.

### Gaps
- No measured recall@10 for binary vs int8 rescoring on real embeddings.
- No measured WASM SIMD numbers.
- usearch's browser WASM status is unverified (GitHub blocked).

## Hybrid fusion and reranking

### Takeaway
Use reciprocal rank fusion (RRF, k≈60) of BM25 and vector top-50 as the default. It needs no score calibration, and it degrades gracefully to BM25-only while embeddings are still being built. A cross-encoder reranker in the browser is affordable only for the small MiniLM (23 MB int8). bge-reranker-v2-m3 (571 MB int8) is too heavy. Since Mercury runs at about 1,000 tok/s, a listwise rerank of about 30 short snippets is fast, but it sends those snippets to the server. Make it an opt-in or agent-decided step, not a default.

### Cited Findings
- **Reranker sizes (ONNX on HF):**

  | Model | int8 | q4f16 | fp16 | fp32 |
  |---|---|---|---|---|
  | ms-marco-MiniLM-L-6-v2 (Xenova) | 23 MB | 30 MB | — | 91 MB |
  | mxbai-rerank-xsmall-v1 | 87 MB (quantized) | — | — | 284 MB |
  | bge-reranker-v2-m3 | 571 MB | 702 MB | 1,136 MB | 2,271 MB |

  — [ms-marco-MiniLM-L-6-v2](https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2), [mxbai-rerank-xsmall-v1](https://huggingface.co/mixedbread-ai/mxbai-rerank-xsmall-v1), [bge-reranker-v2-m3 ONNX](https://huggingface.co/onnx-community/bge-reranker-v2-m3-ONNX)
- **Qwen3-Embedding-0.6B card:** MTEB-Eng v2 rerank subscore 48.18 and retrieval 61.83. The series also includes dedicated rerankers. — [Qwen3-Embedding-0.6B](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)

### Inferences
- **Cross-encoder cost.** It runs one forward pass per (query, chunk) pair. At WebGPU embedding-class throughput (~80 pairs/s at seq 512, from the benchmark above), reranking 50 candidates takes about 0.6 s. On WASM it takes 5–20 s, which is not acceptable. So enable the local reranker only on WebGPU, on at most ~30 candidates, with truncated text (256 tokens).
- **Query-type routing (cheap heuristics, no model):** quoted strings, identifiers, codes, numbers or filenames should be BM25-heavy or phrase/grep. Natural-language questions use RRF. Very short queries of 1–2 rare terms use BM25. The RLM agent can choose the primitive explicitly, which removes most of the need for automatic routing.
- **Weighted fusion** (min-max normalised scores, α≈0.3–0.5 lexical) can beat RRF when tuned, but needs per-corpus tuning. RRF is the safer default.
- **ColBERT-style late interaction** stores one vector per token, about 100–200 vectors per chunk, i.e. a 100–200x storage blow-up. For 50M tokens even 1-bit 128-d tokens would be about 800 MB. It is not feasible as the primary index. It might work as an on-demand rerank of the top-50 by computing token vectors at query time, but that costs as much as a cross-encoder.
- **Privacy trade-off.** The Mercury listwise rerank sends N snippets × ~100 tokens (about 3k tokens; well under 1 s at ~1,000 tok/s plus network latency). Those snippets are a superset of what will eventually be sent anyway, so the marginal privacy cost is that some irrelevant snippets also leave the device. Expose it as an explicit primitive with a setting such as "allow server rerank".

### Gaps
- No browser-measured cross-encoder latency.
- No BEIR rerank scores fetched for ms-marco-MiniLM or mxbai-rerank-xsmall.
- No Mercury rerank quality data.

## Storage (IndexedDB, OPFS, SQLite WASM, PGlite), quotas, eviction, backup

### Takeaway
Storage split:
- **OPFS:** raw files, extracted text, and binary index segments (postings, vectors). Write via `createSyncAccessHandle` inside the indexing Worker.
- **IndexedDB:** small metadata/manifest, through Dexie 4.4 or idb-keyval.
- **SQLite WASM:** only if FTS5 is adopted for the 10M+ token tier.

Call `navigator.storage.persist()` after the user's first upload, because Safari's 7-day script-storage deletion is the biggest risk. Provide an export/import file (zip of manifest + OPFS segments) as the real backup.

### Cited Findings
- **Chromium quota:** an origin can use up to 60% of total disk in both best-effort and persistent modes. — [MDN Storage quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)
- **Firefox quota:** best-effort is min(10% of disk, 10 GiB group limit). Persistent is 50% of disk, up to 8 TiB. Firefox shows a permission prompt for `persist()`. — [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)
- **Safari/WebKit quota:**
  - Browser apps: about 60% of disk per origin, 80% overall.
  - Embedded WebViews: about 15%; Home Screen web apps get 60%.
  - Older Safari versions used a 1 GiB initial quota with a prompt.
  - Safari and Chromium grant or deny `persist()` automatically, based on engagement.
  - Source: [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)
- **Safari proactive eviction:** "If an origin has no user interaction … in the last seven days of browser use, its data created from script will be deleted". Eviction deletes all of an origin's storage types at once. Storage-pressure eviction skips persistent origins. — [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)
- **Package versions:** dexie 4.4.7 (2026-10-23), idb-keyval 6.3.0 (2026-07-08), @sqlite.org/sqlite-wasm 3.54.1-build1 (2026-10-19), PGlite 0.6.1 (2026-11-27). — [npm dexie](https://www.npmjs.com/package/dexie), [npm idb-keyval](https://www.npmjs.com/package/idb-keyval)

### Inferences
- **Why OPFS for big blobs and index segments.** `FileSystemSyncAccessHandle` (Worker-only) gives synchronous, in-place reads and writes at offsets, which suits append-only segment files and paged int8 vectors. IndexedDB adds structured-clone and transaction overhead for multi-MB blobs. OPFS has no transactions, so use a manifest with an atomic swap: write the new segment, then update the manifest record in IndexedDB in one transaction, then garbage-collect old segments.
- **Schema versioning.** Version via Dexie `version(n).upgrade()` for metadata. Put `formatVersion` + `embeddingModelId` in the manifest. If either changes, rebuild lazily in the background (BM25 rebuild is cheap; about 5 s per 10M tokens measured above) instead of migrating in place.
- **Persistence and Safari messaging.** Whether Home Screen web apps are exempt from the 7-day rule is not stated in the MDN text fetched. For Safari, prompt users to export a backup and/or install the PWA; that mitigation is not verified.
- **Export and import.** Stream OPFS files into a zip (e.g. with a streaming zip lib), save via the File System Access API `showSaveFilePicker` (Chromium) or a download fallback. Import reverses this. Derived indexes can be excluded from the backup and rebuilt to keep it small.

### Gaps
- No measured OPFS vs IndexedDB throughput numbers in this session.
- Safari OPFS sync-access-handle quirks and the official sqlite3 WASM OPFS VFS requirements (opfs-sahpool needs no COOP/COEP; the "opfs" VFS needs SharedArrayBuffer) are from background knowledge, not verified this session.

## Compute orchestration (Workers, COOP/COEP)

### Takeaway
Use one dedicated "KB Worker" per tab that owns the OPFS handles, the BM25 and vector indexes, and the search API (via Comlink 4.4.2 or postMessage). Add a separate model Worker for transformers.js, and a separate WebLLM worker if one is used. Avoid requiring COOP/COEP: it would break third-party iframes such as *.e2b.app sandbox previews unless they opt in. Single-threaded WASM plus WebGPU is enough for this workload.

### Cited Findings
- **COEP requirement and options.** Cross-origin isolation (needed for SharedArrayBuffer and WASM threads) requires COEP `require-corp` or `credentialless` plus COOP `same-origin`. COEP applies to resources inside iframes and nested frames. `credentialless` loads no-CORS resources without cookies instead of requiring an opt-in. — [MDN COEP](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Embedder-Policy)
- **Comlink 4.4.2** (last modified 2024-11-07). — [npm comlink](https://www.npmjs.com/package/comlink)

### Inferences
- **Worker types:**
  - SharedWorker could share one index across tabs. However, it is not available in Chrome on Android (background knowledge, unverified), and OPFS sync handles are only available in dedicated Workers. Prefer a dedicated Worker plus a Web Locks–based leader election (`navigator.locks`) so only one tab writes.
  - Service Worker: use only for caching and offline, never for compute (it can be killed at any time).
- **Concurrency without SharedArrayBuffer.** Run a pool of 2–4 Workers that each own a shard of vectors, and transfer ArrayBuffers (zero-copy transfer) for query vectors and results.
- **Cancellation.** Put a query generation id on every message, and let workers check a "latest id" between batches (yield via `await scheduler.yield()` / `setTimeout(0)` every ~5–10 ms of work). For embedding jobs, process small batches (8–32) so cancellation or prioritisation takes effect within one batch.
- **If isolation is ever needed** (e.g. multithreaded ONNX WASM): scope COOP/COEP headers in `next.config` `headers()` to a dedicated route (e.g. `/kb`) only, with `credentialless`. Next.js 16 on Vercel supports per-path headers. Embedded e2b iframes would then need `Cross-Origin-Resource-Policy`/COEP compatibility or to live on non-isolated pages. This is an inference; not tested.

### Gaps
- No verification of current Safari/Firefox support for COEP `credentialless`, or of the iframe `credentialless` attribute status in late 2026.
- No measured gain from multithreaded ONNX WASM vs single-threaded.

## Local LLMs (WebLLM, Chrome built-in AI) and capability detection

### Takeaway
A local LLM is not worth it for core routing: Mercury at ~1,000 tok/s is faster than any in-browser 1–4B model and smarter. Use local models only when privacy forbids sending even the query or snippets, or for offline use.
- **Small option:** Qwen3-0.6B or 1.7B (q4f16: 1.4 GB / 2.0 GB VRAM) are the smallest WebLLM models with usable classification and routing.
- **Quality option:** Qwen3-4B or Qwen3.5-4B (3.4–3.9 GB VRAM).
- **Chrome Prompt API (Gemini Nano):** a zero-download option on qualifying desktop Chrome. It requires more than 4 GB VRAM or 16 GB RAM with 4+ cores, plus 22 GB free disk. It is not available on Android, iOS or most ChromeOS devices, so it cannot be a dependency.

### Cited Findings
- **WebLLM prebuilt models (`vram_required_MB`, main branch, 2026-12):**
  - Qwen3: 0.6B q4f16 1,403 MB; 1.7B q4f16 2,037 MB; 4B q4f16 3,432 MB; 8B q4f16 5,696 MB
  - Qwen3.5: 0.8B q4f16 1,629 MB; 2B 2,245 MB; 4B 3,868 MB; 9B 6,433 MB
  - Llama-3.2: 1B q4f16 879 MB; 3B q4f16 2,264 MB
  - gemma3-1b-it q4f16 711 MB; gemma-4-E2B-it q4f16 3,387 MB
  - SmolLM3-3B q4f16 2,053 MB; SmolLM2-360M q4f16 376 MB
  - Phi-4-mini q4f16 3,438 MB; Phi-3.5-mini q4f16 3,672 MB
  - Source: [web-llm config.ts](https://github.com/mlc-ai/web-llm/blob/main/src/config.ts)
- **WebLLM speed (WebLLM paper, MacBook Pro M3 Max):** 41.1 tok/s on Llama-3.1-8B (native MLC 57.7) and 71.1 tok/s on Phi-3.5-mini (native 89.3), retaining up to about 80% of native speed. A 4-bit 3B model decodes about 90 tok/s on an M3 laptop. — [WebLLM paper arXiv 2412.15803](https://arxiv.org/abs/2412.15803)
- **Prompt API requirements:**
  - Gemini Nano is downloaded separately on first use.
  - Hardware: GPU with strictly more than 4 GB VRAM, or CPU with ≥16 GB RAM and ≥4 cores (CPU support rolling out in Chrome 140).
  - Disk: ≥22 GB free on the profile volume.
  - Not supported on Chrome for Android, iOS, or non-Chromebook-Plus ChromeOS.
  - Web pages get a newer sampling mode still in origin trial; extensions get topK/temperature.
  - The docs show Chrome 138 and 148 badges.
  - Source: [Chrome Prompt API docs](https://developer.chrome.com/docs/ai/prompt-api)
  - A secondary DEV post says the API has been stable since May 2026 on Chrome 138+. That is unverified, and it may refer to extensions. — [DEV Community](https://dev.to/max_quimby/chromes-gemini-nano-prompt-api-a-step-by-step-guide-26n3)
- **CPU support for Nano:** [Chrome blog](https://developer.chrome.com/blog/gemini-nano-cpu-support)

### Inferences
- **Capability ladder (detect once, store in the KB manifest):**
  1. `navigator.gpu?.requestAdapter()` succeeds, and adapter limits allow `maxBufferSize`/`maxStorageBufferBindingSize` ≥ 256 MB: use the WebGPU embedding tier (EmbeddingGemma q4f16 or arctic-xs fp16) and the optional local reranker.
  2. No WebGPU: use the WASM tier with arctic-xs or granite-small int8, embed-on-read, and BM25 as primary.
  3. `navigator.deviceMemory` ≤ 4, or a mobile user agent: BM25 only, plus lazily embedded summaries. Cap the in-memory index and page shards from OPFS.
  4. `navigator.storage.estimate()` gives available quota, which you can show to the user.
  5. `'LanguageModel' in self` together with `LanguageModel.availability()`: optional Nano features.
- **When a local LLM is worth it.** Mercury decodes at ~1,000 tok/s. A local 1–4B model gets about 30–90 tok/s on good laptops and needs a 0.9–3.9 GB download. So a local LLM is only worth it for (a) strictly-local mode, where no snippets may leave the device, or (b) offline use. For routing and classification, rules plus the agent's own tool choice are cheaper.

### Gaps
- No measured WebLLM tok/s for Qwen3-0.6B/1.7B or Llama-3.2-1B on reference hardware. A secondary blog's figure of ~66.8 tok/s for "Llama 3.2 1B on M3 Pro" is unverified. — [pinggy blog](https://pinggy.io/amp/blog/run_llm_in_browser_webgpu/)
- No download sizes separate from VRAM figures; for q4 they are roughly comparable.
- The exact stable milestone for the web (non-extension) Prompt API in late 2026 is unclear from the sources.
- No quality evals of small models for routing.
