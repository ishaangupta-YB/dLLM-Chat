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

## 2026-12-05 WS-B: storage + ingestion (Phase 1, 3)
**Files.** `lib/kb/store/{db,blobs,opfs,kb-store,memory,dexie-store,persist,index}.ts`; `lib/kb/ingest/{router,pipeline,api,ingest.worker,index,pdf,route-pages,ocr,image,docx,html,markdown,pptx,sheet,ooxml,xml,layout,summary}.ts`; tests `tests/unit/kb-store.test.ts`, `tests/unit/kb-ingest-{formats,ocr,pipeline}.test.ts`; fixtures `tests/fixtures/kb/{builders.ts,fake-opfs.ts,scanned.pdf,scan.png,ocr-page.json}`; `scripts/kb-make-fixtures.ts` (regenerates the binary fixtures; needs network for the models).

**Store.** `createBrowserStore(opts?)` / `createMemoryStore(opts?)` → `KbStoreExt` (KbStore + `blobKind()`); `openKbDb()` → `KbDatabase` (Dexie, `dllm-kb` v1). Tables: `collections`, `docs` ([collectionId+sha256], status), `canon`, `segments` (docId parsed from `<kind>:<docId>[:suffix]`), `blobs` (IndexedDB fallback), and for WS-D: `runs`, `events` ([runId+seq]), `toolResults` (stepId), `egress` (++id), `chatMemory`, `kbMemory` ([collectionId+kind+key]), `pendingApprovals`; record types exported from `lib/kb/store`. Originals always, canon JSON >1M chars and segments >256 KiB go to OPFS (`dllm-kb/` dir; createWritable, else sync access handles) or the `blobs` table when OPFS is missing/refuses a probe write. Manifest swap: new blob under a fresh key → row update → old blob deleted. Stored blocks drop their text (re-sliced from canon). `deleteDoc` removes record, canon, original and every `<kind>:<docId>…` segment (**WS-C: keep that naming for vectors**); `deleteCollection` cascades. `persist.ts`: `requestPersistence`, `isPersisted`, `storageEstimate`, `hasRoomFor` (the worker requests persistence on first ingest).

**Ingest.** `ingestFile(store, file, collectionId, opts?)`, `resumePending(store, opts?)`, `reingestDoc(store, docId, opts?)`, `createIngestApi(store)` (what the worker exposes). Status: queued → parsing → [ocr] → indexing → ready | error ('Cancelled' on abort). Segments: `bm25:<docId>` = `encodeBm25Shard(buildBm25Shard(canon))` (binary, per the WS-C request), `meta:<docId>` JSON `{v, pipelineVersion, pages, pageSizes, pageInfo[{n,w,h,route,reasons,chars,confidence?,ocrFailed?}], warnings, ocr}` (viewer: page sizes; UI: warnings, low-confidence pages), `ocrpage:<docId>:<n>` checkpoints (deleted when done). Rejected files (binary, archive, old Office, media, HEIC, >512 MB) resolve to an **unsaved** error record. Dedup: same sha in the same collection returns the existing ready/embedding record. resume() skips `embedding` (WS-C's). Worker: `new Worker(new URL('./ingest/ingest.worker.ts', import.meta.url), {type:'module'})` + `Comlink.wrap<KbIngestApi>`; pass `Comlink.proxy(onProgress)`; one file at a time, `navigator.locks.request('kb-writer')` around each.

**OCR / WASM assets.** LiteParse WASM 2.22.0 + OCRia-nano-1, both lazy (only when a page/image routes to OCR). Browser: the package's own `init()` (`new URL('liteparse_wasm_bg.wasm', import.meta.url)` inside the package, emitted as an asset by Turbopack/webpack; 22.9 MB). Node: bytes read from node_modules (dynamic `node:` imports carry `webpackIgnore`). Models: `OcriaNano.fromUrl({baseUrl: NEXT_PUBLIC_KB_MODEL_BASE || HF default, scripts: NEXT_PUBLIC_KB_OCR_SCRIPTS || ['latin'], layout: NEXT_PUBLIC_KB_OCR_LAYOUT != '0', verify: true})` (Latin 1.5 MB + LayoutNet 17 MB). Note: WS-C's `NEXT_PUBLIC_KB_MODEL_BASE` means a `/models/` root holding `<repo id>/…`; the OCR loader uses it as the directory that holds the OCRia files directly, so when self-hosting set it per the embed layout and **coordinator: decide one convention** (suggest `/models/llamaindex/OCRia-nano-1/resolve/v1.0.1` style or a separate `NEXT_PUBLIC_KB_OCR_BASE`). OCR runs at 250 DPI, ≤25 target pages per `parse()` with the parser `free()`d (LiteParse batch sessions reject `targetPages`). Any failure → page keeps its sparse text layer or is skipped, with a warning; images without OCR end as error "No text found (…)". G14 rules (`route-pages.ts`): garbled >10% U+FFFD/PUA, <50 chars with an image ≥50% of the page, no text with images ≥5% or ≥200 path ops → ocr; no text otherwise → skip. pdf.js runs in a nested module worker (`lib/attachments/pdf.worker.ts`); importing `pdf.worker.mjs` into the ingest worker would bind pdf.js to the worker's own port.

**Tests.** `npx vitest run tests/unit/kb-store.test.ts tests/unit/kb-ingest-*` → 77 passed (store 32, formats 20, OCR 12 incl. 2 real OCRia runs in Node WASM, pipeline 13). Real OCR caches models in `node_modules/.cache/kb-ocria` (downloads from HF on first run; skipped offline or with `KB_OCR_SKIP=1`). `npx vitest run tests/unit/kb-*` → 193 passed, 2 skipped; full `npx vitest run` → 912 passed, 2 skipped. tsc clean for WS-B files (remaining errors are in `scripts/kb-eval/run.ts`); eslint clean.

**Throughput (Node 22).** 100-page born-digital PDF (generated, Helvetica, 1.35k chars/page): ~120–135 ms end to end into the memory store ≈ 750–820 pages/s (parse + canon + shard + store). Real PDFs with embedded fonts will be slower; measure in Chromium. Real OCR: ~1.3–1.5 s per scanned page (Node, one thread), model load ~1 s.

**Open issues.**
- Not yet run in a real browser: Turbopack emission of the LiteParse `.wasm` and the nested pdf.js worker from inside the ingest worker; OPFS on Safari (sync-handle path is unit-tested with a fake only).
- Born-digital layout-complex pages (multi-column, tables) use pdf.js reading order; the `layout` route (LiteParse without OCR) is not wired yet.
- No header/footer removal for the pdf.js path; bold-only headings are not detected (size-based only).
- Hashing reads the whole file into memory (SubtleCrypto has no streaming digest); fine to the 512 MB cap.

## 2026-12-05 WS-E: UI (Phase 7 + per-phase UI)
**Files.**
- `lib/kb/client.ts`: `getKbClient(): { service: LocalKbService; ingest: KbIngestApi; store: KbStore } | null` (null on the server). Workers start lazily (`new Worker(new URL('./service/kb.worker.ts' | './ingest/ingest.worker.ts', import.meta.url), {type:'module'})`, Comlink); `store` is a lazy main-thread `createBrowserStore()`. Helpers `ingestFiles(files, collectionId, onProgress)` (bytes transferred, `Comlink.proxy` progress, then `service.refresh(docId)` per ready doc), `resumeIngest`, `deleteDoc` (cancel + store.deleteDoc + service.remove), `watchEmbedProgress(cb)`. Test hook: `window.__kbTestClient` replaces the whole client. **Contract addition:** the client also exposes `store` (the library needs collections CRUD and `getOriginal` for the PDF page view).
- `lib/kb/ui-store.ts`: zustand (not persisted): collections, docs, ingest progress, upload count, storage estimate, `persisted`, embed progress, library open state, viewer state (doc + citation list + index) and actions (create/rename/egress/delete collection, upload, delete doc, request persist, open/step/close viewer). `strictestEgress(collections)` picks the egress mode for a multi-collection scope.
- `lib/kb/agent/use-kb-agent.ts`: `runKbTurn()` (used by the controller), `respondKbApproval()`, `useKbAgent()`. Folds events with `applyKbEvent` into `message.kb` (rAF-batched), `text` → content, `frame` → frame player (canvas resolves on finish), `answer.text` wins at the end; approvals are promises keyed by request id (denied on stop/abort); errors → `message.error`; usage → `message.usage`.
- `lib/chat/use-chat-controller.ts`: a conversation with `kb.collectionIds` (and not a voice turn) runs `runKbTurn` instead of POST /api/chat; the stop button aborts it. Normal chat path unchanged (a p=1 frame is the clean candidate so late noise cannot overwrite it, as tests/e2e/ui.spec.ts requires; the canvas resolves only on finish via player.end, which falls back to the last frame when no p=1 frame came).
- `lib/store/chat-store.ts`: `setConversationKb`, `sanitizeConversationKb` (Conversation.kb survives reload/import), `sanitizeKbView` (caps: 300 spans, 60 cells, code 2,000 / stdout 1,000 chars, quotes 600; a live run is persisted as aborted, pending approvals dropped), `capKbForPersist` (applied in `partialize`, so memory keeps the full view).
- `components/ui/trace.tsx` (Trace, TraceLine, TraceIcon, TraceTitle, TraceDescription, TraceCollapsible(+Trigger/Content keepMounted)).
- `components/kb/`: `format.ts` (pure helpers: marker parsing `[c1]`, `[c1, c2]`, `[c1][c2]` → `#kb-cite-n` links, labels, summaries, budget rows, anchoring), `kb-trace.tsx`, `citation-chip.tsx` (chips, `KbAnswer`, footnotes), `document-viewer.tsx` (desktop resizable right panel with keyboard-resizable separator; mobile bottom sheet; CSS Custom Highlight API `kb-cite` with `<mark>` fallback; re-anchors moved quotes; prev/next; Text/Page toggle for PDFs), `pdf-page.tsx` (pdf.js canvas + bbox overlay from `store.getOriginal`), `evidence-ledger.tsx`, `budget-meter.tsx`, `egress-disclosure.tsx`, `kb-approval.tsx` (clarify chips + free text; deep-scan / over-budget / sensitive-egress via ai-elements Confirmation), `partial-answer-banner.tsx`, `run-inspector.tsx`, `library-panel.tsx`, `ingest-progress.tsx`, `kb-menu.tsx` (+ menu "Knowledge base" submenu), `scope-chips.tsx`, `scope.ts`, `kb-message.tsx`.
- `components/chat/*`: assistant message renders KB parts when `message.kb` exists; composer shows scope chips + Lookup/Deep, hides the file-drop overlay while the library is open; + menu has the KB submenu; model menu grouped by provider, efforts limited to `ModelInfo.efforts`, Streaming/Diffusion toggle hidden when `!supportsDiffusion`; `chat-app` mounts the viewer and library. Fixed the pre-existing react-hooks lint errors in `composer-plus-menu.tsx`.

**Agent seam wired (81daee1).** `use-kb-agent.ts` `loadAgent()` returns `window.__kbTestAgent` when a test sets it, otherwise dynamically imports `./run` (`runKbAgent`) and `../rlm/gateway` (`createHttpGateway`) on the first KB turn. Still open: an e2e that drives the real agent end to end with `page.route('/api/kb/step'|'/api/kb/call')` fixtures (needs canned replies that follow WS-D's ```js cell / `submit({...})` protocol); current KB e2e use the injected fake agent.

**Tests.**
- `npx vitest run tests/unit/kb-ui-*.test.ts`: 23 passed (format 18, persist 5). Full `npx vitest run`: 912 passed, 2 skipped.
- e2e (dev server: `npx next dev -p 3105`, then `E2E_NO_SERVER=1 E2E_PORT=3105 npx playwright test tests/e2e/kb- --trace off`): `kb-ui.spec.ts` 5 passed (desktop 4 + mobile 1; in-page fakes via `installKbFakes` in fixtures.ts: library, upload progress, egress radio, scope chips, profile, trace, chip hover/click/Enter, Custom Highlight range == quote, focus return, ledger, inspector, budget, persistence + reload, deep-scan approval, mobile bottom sheet, no horizontal scroll). `kb-agent.spec.ts` 1 passed with the **real** ingest + KB workers (Markdown → ready, reload, viewer text via `service.canon`, no `/api/kb` or `/api/chat` request).
- tsc/eslint clean on WS-E files.
- Regression (`tests/e2e/ui.spec.ts`, `ui-misc.spec.ts` on the dev server): 30 passed, 14 failed, all environmental: no `INCEPTION_API_KEY` here, so the real-API tests fail and every stubbed test whose reply triggers an AI title gets a console error from `/api/title` → 500 `missing_api_key` (verified with curl). None involve KB code; rerun with a key.
- Screenshots reviewed (scratchpad): library, scope chips, answer + trace, hover card, viewer, ledger, inspector, approval, mobile library/answer/viewer.

**Open issues.**
- Agent seam above; the stubbed-route agent e2e is not written yet.
- Viewer text view renders a window (±4k chars, expandable) of the canon; PDF page view only when the citation has `locator.page`; slide/sheet/HTML renderers not built.
- Trace ordering across types is by kind (cells, calls, sub-spans; early gates G0–G3 first, other decisions last) because events carry no timestamps; the inspector "waterfall" uses durations, not start times.
- On touch, tapping a chip also opens its hover card behind the viewer sheet (harmless, could switch to Popover on coarse pointers).
- Export of collections not built.

## 2026-12-05 WS-D: agent core (RLM runtime, state machine, gates, verification, guards)
**Landed** (commits c284fc2, 8023081, 3666263, c8c9636, 4a6bb63, 7d7c325, b31e944, 54b4c23):
- `lib/kb/rlm/`: `vm.ts` (QuickJS asyncify, one WASM module per VM, memory/stack/CPU limits, no fetch/timers/Date, seeded `Math.random`, en-US `toLocaleString`), `vm.worker.ts` + `vm-client.ts` (Comlink worker), `prelude.ts` (frozen `kb.*`, `expand`, `llm`, `llm_map`, `rlm`, `cite`, `note`, `submit`, `Failed`, handles with index access), `primitives.ts` (zod-validated host side), `orchestrator.ts` (one js block per turn), `ledger.ts`, `evidence.ts`, `gateway.ts`, `prompts.ts`, `text.ts`, `schema.ts`, `hash.ts`, `cache.ts`.
- `lib/kb/agent/{machine,run,run-log,local-answer}.ts`, `lib/kb/decide/{gates,local-rules}.ts` (G0–G15, G4/G10/G14/G15 local only), `lib/kb/cite/{registry,verify}.ts`, `lib/kb/guard/{spotlight,injection,pii,output,policy}.ts`, `lib/kb/memory/{chat-memory,kb-memory}.ts`, `lib/kb/privacy/egress-ledger.ts`.

**Signatures**:
- `runKbAgent(opts: KbRunOptions & KbRunExtras): Promise<KbRunView>`. The extras are all optional: `runLog`, `resume`, `now`, `vmFactory`, `subModel`, `decisionModel`, `decisions: 'auto'|'local'`, `weakModel`, `redactPii` (default true), `chatMemory`, `kbMemory`, `egressSink`, `budgets`, `maxTokens`, `gateTimeouts`, `gateTimeoutScale`, `outputPolicy`, `onStats`. `kbRunId(chatId, turn, question)` gives a deterministic id.
- `createHttpGateway(fetchImpl?: typeof fetch, opts?: HttpGatewayOptions): ModelGateway`. Retry policy: 3 attempts with full-jitter backoff (500 ms base, 8 s cap); `Retry-After` is honoured; a `{t:'error', retryable}` body also counts. Stall timers: 8 s for the first chunk, 10 s between chunks. Also exported: `meterGateway(inner, egress)` and `redactingGateway(inner, redactor)`.
- `RunLog`: `append(runId, event)`, `load(runId)`, `getCached(stepId)`, `putCached(stepId, value, meta?)`, `putRun`, `getRun`, `unfinished(chatId?)`, `putApproval(runId, chatId, req, res?)`, `getApproval(id)`, `deleteRun`. Implementations: `MemoryRunLog` and `DexieRunLog(openKbDb())`. Matching Dexie adapters: `DexieChatMemoryStore`, `DexieKbMemoryStore`, `dexieEgressSink`.
- **Browser VM.** `defaultVmFactory()` uses `new Worker(new URL('./vm.worker.ts', import.meta.url), {type:'module', name:'kb-rlm-vm'})` plus `Comlink.wrap`. The worker imports `@jitl/quickjs-wasmfile-release-asyncify`, which the bundler emits as an asset; nothing is fetched from a CDN. In Node it falls back to the in-process `createQuickJsVm`.

**Behaviour notes**:
- Every event is appended to the RunLog before the agent acts on it. Model steps and gates are cached by a deterministic stepId. With `resume`, replayed events are not re-emitted and cached calls are not re-issued.
- `egressMode: 'local'` makes zero gateway calls and answers with quoted sentences.
- The deep profile, or `egressMode: 'deep'`, needs `approve` once per question. Without an approver the run is downgraded to snippets.
- When the clarify gate fires, the unanswered clarification note is shown only on non-ok answers.
- PII is redacted in every outbound payload: observations, the opening (doc summaries), gate catalogs and llm items. The guest keeps real text, and any placeholders in guest code args are restored on the host side. The final answer restores the values.
- Abstain rule: fewer than 70% of claims supported, or the first claim unsupported or contradicted. One repair turn is allowed. Sentences of the "The documents do not say…" kind need no citation when they carry no token. Unsupported sentences are dropped and the answer becomes `partial`. When G9 cannot run, claims are shown as `unverified`, never as passed.
- Budget handling: every BudgetKind ends the run as `partial` with `stoppedBy`.
  - Root agent: gets one grace call.
  - Sub-agents: fail upward.
  - Depth refusal: returned as data (Failed), never a trip.
  - Tokens budget: `maxTokens` (default 2M), because KbBudgets has no tokens field.
- Decision exhaustion trips the run's ledger like any other budget.

**Measurements**:
- QuickJS in Node: context create 3–20 ms, including WASM instantiate (about 9 ms cold); per cell 0.1–0.25 ms; host-call round trip 0.07–0.2 ms.
- Limits: an infinite loop is interrupted at the CPU deadline with variables intact; OOM is caught at 16 MB; recursion depth is about 1,500 at the 256 KB stack.

**Live (mercury-3, effort low, smoke corpus, provider layer called directly):**
- Final run: 5/6 correct with 0 syntax errors.
  - Per question: 2.6–5.6 s, 2–4 turns.
  - Calls per question: 2–4 steps + 1–2 llm (G3 chat-JSON) + 3 decide (G0, G1, G9).
- Earlier runs drove the tuning:
  - PII-placeholder quotes are now restored.
  - The arithmetic rule was added, plus `toLocaleString`.
  - Evidence is widened to sentences in abstain answers.
  - Answers no longer end in `. [1].`.
- Remaining miss: smoke-05 (list price × 12 robots) sometimes abstains, because verification judges the computed total "unsupported". G9 sees the figures but not the arithmetic.
- Command: `KB_LIVE=1 NODE_USE_ENV_PROXY=1 INCEPTION_API_KEY=proxy-injected npx vitest run --config tests/live/vitest.live.config.ts kb-agent`. Options: `KB_LIVE_ONLY=smoke-01,…`, `KB_LIVE_CODE=1`.

**Tests**:
- `npx vitest run tests/unit/kb-*`: 301 passed, 2 skipped (22 files).
- WS-D's own files, 108 tests:
  - `kb-agent-run` (26): scripted fake model on the real QuickJS VM and a real store/ingest/KbService.
  - `kb-rlm-vm` (13): escape and limits.
  - `kb-rlm-gateway` (13): retry, Retry-After and stall timers with fake timers.
  - `kb-rlm-core` (23).
  - `kb-guard` (14).
  - `kb-cite-verify` (8).
  - `kb-decide-gates` (11).
- Full `npx vitest run`: 1020 passed, 2 skipped (64 files).
- `npx tsc --noEmit -p .` is clean; eslint is clean on WS-D files.

**Contract notes**: `lib/kb/contracts.ts` is unchanged. `apply-event.ts` is unchanged. The view does not carry the answer text; read it from the `answer` event.

**Open issues**:
- Compaction of long root histories is not implemented. The observation clip and the turn caps bound the history for now.
- Over-budget approval (HiTL #4) is not implemented. Sensitive-egress approval (HiTL #3) is covered only by PII redaction, which is on by default.
- G9 cannot verify derived numbers such as totals. Possible fixes: let G9 see a "computed from" note, or verify the inputs only.
- The Web Locks single-tab guard uses `ifAvailable`. A second tab gets a failed run rather than a wait.
- Egress for observations is counted conservatively: the whole clipped observation counts once the cell has touched any doc text.

## 2026-12-06 coordinator: Phase 8 integration, eval, browser runs
**Merged.** All five workstreams are on `claude/hopeful-babbage-7zg7s0`; typecheck and lint clean (0 errors, warnings only).

**Fixes made while integrating.**
- `NEXT_PUBLIC_KB_MODEL_BASE` is one root with a folder per Hugging Face repo id; OCR can be pointed elsewhere with `NEXT_PUBLIC_KB_OCR_BASE` (`lib/kb/ingest/ocr.ts`).
- Deterministic doc ids for eval (`IngestOptions.docId`) and a `stableBody` normaliser (elapsed seconds in the turn footer) so record/replay hits exactly.
- The cost meter is priced from `lib/ai/registry.ts` (it read $0 before).
- G9 sees each quote in about 300 characters of surrounding context, with document and section (`passageInContext`); an uncited sentence whose numbers all come from cited figures by one arithmetic step counts as supported ("computed from cited figures").
- Citation chips: the verifier renumbers tokens to `[n]`; `components/kb/format.ts` now renders those (an unknown bare `[2021]` stays text).
- **In-browser embeddings were always off**: onnxruntime-web loaded from jsDelivr imports its `.mjs` through a `blob:` URL, which `script-src` blocks. `scripts/copy-ort.mjs` (postinstall, predev, prebuild) copies the asyncify/jsep builds to `public/ort/` (gitignored) and the embed worker defaults `wasmPaths` to `<origin>/ort/`. jsDelivr is gone from `connect-src`.
- **Model calls broke after the first `/api/chat` request behind a proxy** (pre-existing on main): importing undici v8 (`lib/agent/net/safe-fetch.ts`) installs its own global dispatcher, which Node's fetch prefers over the `NODE_USE_ENV_PROXY` one. safe-fetch now reinstalls an `EnvHttpProxyAgent` in that case (`tests/unit/agent-proxy-dispatcher.test.ts`).

**Eval (report §6).** `npm run eval -- --set tests/eval/sets/smoke.json --mode record|replay|live …` (vite-node; see `scripts/kb-eval/run.ts`). Mercury baseline, mercury-3 / low effort, recorded in `tests/eval/recordings/smoke/default-mercury-3-low/`:

| Metric | Value |
|---|---|
| Grounded accuracy | 12/12 (100%) |
| Citation exact rate | 100% |
| Abstention precision / recall | 100% / 100% |
| Evidence F1 (mean) | 0.82 |
| Latency p50 / p95 | 4.1 s / 10.8 s |
| Server calls (median) | 8 |
| Egress chars median / p95 | 923 / 5,040 |
| Cost (12 questions) | $0.0246 |

`npm run eval:replay` reproduces it offline (CI gate `--min-grounded 0.9`).

**Browser (Chromium, production build).**
- `KB_LIVE=1 npx playwright test tests/e2e/kb-live.spec.ts --trace off` → passes in ~25 s: five formats including a scanned PDF OCR'd in the browser (OCRia-nano-1), semantic search ready (arctic-embed-xs on WASM), cited multi-hop answer, viewer highlight on the cited span, OCR-only answer, injected instruction in the HTML not followed, no console errors.
- Full e2e against the live API: 120 passed, 4 skipped (`npx playwright test --trace off --grep-invert @live`). Unit: 1028 passed, 2 skipped.

**Open issues.**
- No root-context compaction for very long runs (the budget ledger stops them instead).
- Approvals cover deep scan and clarifications; there is no over-budget or sensitive-egress approval prompt beyond PII redaction.
- A second tab running a KB turn fails instead of waiting for the lock.
- Cloudflare Workers AI is stub-tested only (needs `CLOUDFLARE_ACCOUNT_ID` and a token).
- Diffusion canvas "lock on finish" was not done (it broke the late-noise test).
- On touch, the chip hover card stays open behind the viewer sheet.
- QASPER live slice (`scripts/kb-eval/load-qasper.ts`, 8 papers / 22 questions) not yet run.
