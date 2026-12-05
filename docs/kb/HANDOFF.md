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

## 2026-12-05 WS-A: provider layer + KB server routes
**Landed** (commits d192e80..591839b):
- `lib/ai/registry.ts` (capabilities, prices, effort maps; Mercury 3/2.5/2, `@cf/openai/gpt-oss-120b|20b`, `@cf/zai-org/glm-5.3`, `@cf/meta/llama-3.3-70b-instruct-fp8-fast`), `config.ts` (env), `errors.ts` (shared `UpstreamError`, re-exported by `lib/server/inception.ts`), `http.ts`, `retry.ts`, `json.ts`.
- `lib/ai/providers/{openai-sse,mercury,openai-compatible,cloudflare,extras}.ts`: shared SSE→`ModelDelta` parser (Mercury index-0 reuse renumbered, frames, `reasoning_content`/`reasoning` dropped, error/warning chunks), non-streamed parser keyed by id, Cloudflare envelope unwrap; Workers AI json_schema runs non-streamed and degrades json_schema → json_object → prompted JSON on "JSON Mode couldn't be met".
- `lib/ai/model-client.ts`, `lib/ai/decision.ts`, `lib/server/kb-guard.ts`, `app/api/kb/{step,call}/route.ts` (nodejs, maxDuration 60).
- `runAgent` streams via `streamModelStep` (sticks to the provider that answered). Title route uses `completeJson` (decision model); FIM stays Mercury-only and answers `503 fim_unavailable` (Retry-After 60) when Mercury is unconfigured, gone or down.
- `.env.example`: `MODEL_PROVIDER`, `FALLBACK_PROVIDER`, `CLOUDFLARE_ACCOUNT_ID|API_TOKEN|BASE_URL|MODEL|DECISION_MODEL`.

**Signatures** (server-only):
- `getProvider(id?: ProviderId): ModelProvider`; `resolveModel(modelId?, {provider?, role?: 'chat'|'decision'}): {provider, model, spec, note?}`
- `streamModelStep(req: StepRequest): Promise<StepResult>`; `StepRequest = Omit<ChatRequest,'model'> & {model?, provider?, role?, failover? = true, onDelta?(d: ModelDelta), extra?}`; `StepResult = CompletionResult & {provider, model, failedOver}`
- `completeChat(req: Omit<StepRequest,'onDelta'|'diffusing'>): Promise<StepResult>`; `completeJson<T>(req, {schema?, name?, validate?}): Promise<StepResult & {json: T}>` (zod via `z.fromJSONSchema`, one repair, else `UpstreamError(502,'invalid_json')`)
- `getDecisionProvider(provider?: ProviderId): DecisionProvider`; `new DecideAdapter({headersTimeoutMs?})`, `new ChatJsonAdapter({provider?, model?, maxCompletionTokens?})`
- Reliability: retry 408/429/5xx/network, full jitter base 500 ms cap 8 s, 3 attempts (Retry-After honoured); failover only before output, on network/5xx/404/410/missing creds/Mercury shutdown signals (auth errors after 2026-12-28); failed provider skipped 30 s (transient) / 10 min (gone), per instance. Bodies never logged.

**Contract notes** (no contract file changed):
- `lib/types.ts` `ChatModelId` widened with the four `@cf/...` ids (coordinator-owned file; minimal edit).
- `ModelInfo` (lib/models.ts) gains `provider`, `supportsDiffusion`, `efforts`. **WS-E:** hide/disable the diffusion toggle when `!getModel(model)?.supportsDiffusion` (server ignores `diffusing` there anyway), and show only `efforts` (others are mapped, e.g. instant→low; Llama has none). GLM 5.3 has `badge: 'Paid plan'`.
- `/api/kb/*` pre-stream failures: non-200 status + body `{t:'error', message, retryable}` (one JSON line). Step stream errors arrive as a final `{t:'error'}` line. `tool_call` events are emitted once per complete call, only for tool names offered in the request. Models must be registry ids (or the configured `CLOUDFLARE_MODEL`/`CLOUDFLARE_DECISION_MODEL`). Buckets per IP: step 20 burst / 2 s⁻¹, call 30 / 3 s⁻¹ (llm costs ceil(items/6)).
- Decide extract returns **code-point** offsets; adapters convert to UTF-16 (contract) and re-check every span against `state`. `score` from Decide is 0-based; mapped to 1..levels (default 5).

**Live results** (Mercury via proxy, `NODE_USE_ENV_PROXY=1 INCEPTION_API_KEY=proxy-injected`; Node fetch ignores HTTPS_PROXY without it):
- `npx vite-node -c vitest.config.ts scripts/live-provider-check.ts`: 6/6 PASS (chat stream 0.8 s, diffusion 2 frames, 2 parallel tool calls finish=tool_calls, json_schema 0.3 s, Decide 4 types 0.65 s, chat-JSON decisions 0.56 s). Without keys: both providers SKIP, exit 0.
- `npx vitest run --config tests/live/vitest.live.config.ts ai-provider`: 8 passed, 8 skipped (Cloudflare).
- Decide shapes: noul `{noul}`; choice `{choice:"o0", probabilities:{o0..}, confidence}`; score `{score (0-based), legend:{"0":..}, probabilities:{"0":..}, confidence}`; extract `{spans:{field:[{text,start,end,confidence}]}, not_stated:{field}}`; usage `{input_tokens, output_tokens, cost}`. A cold Decide took ~59 s and once 504'd ("Decision service timed out") after 60 s; Decide timeout is 20 s and falls back to chat JSON.
- Diffusion: the last frame usually has progress 1.0 but one run ended on a 0.0 frame; lock the canvas on `finish`, not on `p === 1`.

**Tests**: `npx vitest run` → 886 passed, 2 skipped (55 files) incl. new `ai-sse` 13, `ai-model-client` 15, `ai-decision` 10, `kb-routes` 11. `npx tsc --noEmit -p .` clean for WS-A files; `npx eslint` clean on WS-A files.

**Open issues**:
- Cloudflare untested live (no credentials): verify `reasoning_effort` is honoured on `/ai/v1/chat/completions` for gpt-oss/GLM, whether `content: null` is accepted (we send `""`), usage reporting, and the exact JSON-mode error text. Llama 3.3 price (0.29/2.25 per M) and gpt-oss max output (32K) are from memory of the pricing pages: confirm.
- Rate limits and provider health are per instance (in-memory).
- `title` now makes a second (repair) call if the first reply is not JSON; `invalid_json` → 502 `empty` as before.
