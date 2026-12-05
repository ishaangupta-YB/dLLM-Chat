# KB agent handoff log

Newest entries at the bottom. Each workstream appends: what landed (files), how it was tested
(commands + counts), contract changes, open issues for the next person.

## 2026-12-05 coordinator: Phase 0 contracts
- Fast-forwarded `claude/wizardly-planck-k1doi1` (research, report, `lib/kb` core) into `claude/hopeful-babbage-7zg7s0`.
- Contracts: `lib/ai/types.ts`, `lib/kb/contracts.ts`; `ChatMessage.kb`, `Conversation.kb` in `lib/types.ts`.
- Old v3 todo moved to `docs/v3/TODO.md`; `todo.md` now tracks the KB build.
- Workstream file ownership:
  - WS-A: `lib/ai/**`, `lib/agent/runtime.ts`, `lib/server/inception.ts`, `lib/server/kb-guard.ts`, `lib/models.ts`, `app/api/kb/**`, `.env.example`, `tests/unit/ai-*.test.ts`, `tests/unit/kb-routes.test.ts`, `scripts/live-provider-check.ts`
  - WS-B: `lib/kb/store/**`, `lib/kb/ingest/**`, `tests/unit/kb-store*.test.ts`, `tests/unit/kb-ingest*.test.ts`, `tests/fixtures/kb/**`
  - WS-C: `lib/kb/service/**`, `lib/kb/index/vectors.ts`, `lib/kb/index/outline.ts`, `lib/kb/embed/**`, `tests/unit/kb-service*.test.ts`, `tests/unit/kb-vectors.test.ts`
  - WS-D: `lib/kb/rlm/**`, `lib/kb/agent/**` (except `use-kb-agent.ts`), `lib/kb/decide/**`, `lib/kb/cite/verify.ts`, `lib/kb/cite/registry.ts`, `lib/kb/guard/**`, `lib/kb/memory/**`, `tests/unit/kb-rlm*.test.ts`, `tests/unit/kb-agent*.test.ts`, `tests/unit/kb-decide*.test.ts`, `tests/unit/kb-guard*.test.ts`
  - WS-E: `components/kb/**`, `components/chat/**`, `components/ai-elements/**`, `components/ui/**`, `lib/kb/agent/use-kb-agent.ts`, `lib/kb/ui-store.ts`, `lib/chat/use-chat-controller.ts`, `lib/store/chat-store.ts`, `tests/e2e/kb-*.spec.ts`
  - Shared, coordinator only: `package.json`/lockfile (ask the coordinator via your report for deps; install with `npm i <pkg> --save` is allowed but note it), `next.config.ts`, `lib/types.ts`, contracts, `todo.md`.

## 2026-12-05 WS-C: retrieval service + embeddings (Phase 2)
**Files.** `lib/kb/service/kb-service.ts` (`createKbService(store, opts?): LocalKbService`), `lib/kb/service/kb.worker.ts` (Comlink.expose of the service over `createBrowserStore()`, embedder from a nested embed worker), `lib/kb/index/{vectors,shard,outline}.ts`, `lib/kb/index/bm25.ts` (CSR shards + `exportShard/addShard/chunksOf`), `lib/kb/chunk.ts` (`CHUNKER_VERSION`), `lib/kb/embed/{types,models,transformers-embedder,init,embed.worker,client,hash-embedder}.ts`, tests `tests/unit/kb-{service,vectors,embed,embed-live}.test.ts` + `kb-service-helpers.ts`, benchmarks `scripts/kb-bench/{bm25,vectors,embed-real}.ts`.

**API.** `LocalKbService = KbService & { pin(docIds), embedProgress(), setEmbedProgressListener(cb|null) (pass Comlink.proxy), whenEmbedded(), dispose() }`. Options: `embedder` (Embedder | Promise | lazy factory, called when the first doc loads), `autoEmbed`, `maxReadChars` (12k, hard max 50k), `grepTimeBudgetMs` (250), `queryEmbedTimeoutMs` (3000), `embedBatchSize` (16), `chunk`, `persist`, `onEmbedProgress`. `Embedder = { modelId, dim, dtype?, embed(texts, 'query'|'document'): Promise<Float32Array[]> }`.
- Searchable docs: status `ready` or `embedding` with a canon. Scope change unloads docs leaving scope, so BM25 stats depend only on the scope. Reload when `sha256|pipelineVersion|chars` changes; `refresh(docId)` forces it.
- `remove(docId)` unloads and calls `store.deleteDoc` (the only delete path in the read API; not scope-checked). `canon()` returns undefined for out-of-scope docs; every other primitive throws `kb.<fn>: …` errors (RangeError for bad spans/ranges).
- Grep hits: span = exact match, `text` = canon slice of match plus context. Search hits: `text === canon.slice(start, end)`.
- Semantic needs every target doc embedded and a warm embedder, else BM25 (source `bm25`); hybrid uses vectors for whichever docs are embedded.
- After embedding, the service writes `vec:<docId>` and sets `embeddingModel` on the record (and `embedding` → `ready`).

**For WS-B.** The service reads `bm25:<docId>` as your JSON `Bm25ShardSnapshot` (works today), a whole-index JSON snapshot, or the binary form. Prefer `putSegment(bm25SegmentName(id), encodeBm25Shard(buildBm25Shard(canon)))` from `lib/kb/index/shard.ts`: ~10x faster to load at 10M tokens. Stale or invalid shards (canonLength or chunker mismatch, bad spans) are rebuilt from canon and written back.

**Embeddings.** WebGPU (adapter with buffers ≥256 MB, not mobile): `onnx-community/embeddinggemma-300m-ONNX`, dtype `q4` (the card says fp16 activations are unsupported, so not q4f16), `sentence_embedding` output truncated to 256d, prefixes `task: search result | query: ` / `title: none | text: `. Otherwise WASM: `Snowflake/snowflake-arctic-embed-xs` (the official repo ships transformers.js ONNX; dtype `q8` = `onnx/model_quantized.onnx`), CLS pooling (per its `1_Pooling/config.json`, not mean), query prefix `Represent this sentence for searching relevant passages: `. deviceMemory < 4 GB → off (BM25 only). If the WebGPU model fails to load, it falls back to WASM.
- Assets: `NEXT_PUBLIC_KB_MODEL_BASE` = `/models/` (self-hosted under `public/models/<repo id>/…`, remote off) or `https://mirror/` (`env.remoteHost`). `NEXT_PUBLIC_KB_ORT_WASM_BASE` sets the onnxruntime-web wasm path; otherwise transformers.js loads it from cdn.jsdelivr.net. `NEXT_PUBLIC_KB_EMBED` = auto|webgpu|wasm|off. **Coordinator:** the CSP `connect-src` currently allows neither huggingface.co (plus its CDN hosts) nor cdn.jsdelivr.net. Self-host, or add those hosts.

**Tests.** `npx vitest run tests/unit/kb-*`: 13 files, 168 passed, 2 skipped (live). Full `npx vitest run`: 887 passed, 2 skipped. Live: `KB_LIVE_EMBED=1 npx vitest run tests/unit/kb-embed-live.test.ts` (passes; arctic-xs downloads in about 1 s here). tsc and eslint are clean for WS-C files.

**Benchmarks** (Node 22, 4 vCPU; `npx vite-node --config vitest.config.ts scripts/kb-bench/<x>.ts`, add `node --expose-gc` for memory):
- BM25 1M tokens: build 0.5 s, 10 MB, query 0.3 ms, binary shard 8.8 MB, load 0.11 s. 10M tokens: build 5.1 s, **64 MB** (was ~1.35 GB with per-term arrays), query 2.4 ms (4.7 ms for common terms), 88 MB of shards, load 1.2 s.
- Vectors 100k×384: query 8.6 ms (default 5 % rescore), binary scan alone 5.6 ms, 58 MB in memory, 43 MB of segments, load 41 ms. 1M×256: 69 ms, 249 MB.
- Real arctic-xs, 1,834 repo chunks (~500 chars): 37–40 chunks/s on CPU (q8), query embed 2–4 ms. Recall@10 of binary+int8 vs exact float: 0.85 at 3 %, 0.90 at 5 %, 0.95 at 10 % (Hamming pre-scan was 0.74 at 3 %, hence the asymmetric scan). Clustered synthetic data: ≥0.95. Isotropic random data needs about 20–25 % rescoring.

**Open issues.** Browser numbers (WASM/WebGPU chunks/s) have not been measured; the KB worker has not been run in a real browser (nested worker plus Turbopack `new URL` should work but is untested). Embedder failure is sticky for the session (no retry until a new service starts). A doc's vectors are added only once the whole doc is embedded. `embedding` status set by ingestion is flipped to `ready` by the service after vectors exist.
