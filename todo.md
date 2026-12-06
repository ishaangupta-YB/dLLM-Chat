# todo: in-browser knowledge-base agent (single source of truth)

Branch: `claude/stoic-planck-2r8hp4` (continues `claude/hopeful-babbage-7zg7s0`; `main` fast-forwarded to bc6ea02 on 2026-12-06 at the owner's request). Design: `reports/Browser knowledge base agent.md`.
Contracts: `lib/ai/types.ts`, `lib/kb/contracts.ts` (change only with a note in `docs/kb/HANDOFF.md`).
Handoffs and per-workstream notes: `docs/kb/HANDOFF.md`. Earlier v3 todo: `docs/v3/TODO.md`.

Owner decisions (2026-12-05): Mercury (dLLM) stays primary; **Cloudflare Workers AI** is the second
provider (`@cf/openai/gpt-oss-120b` agent, `@cf/openai/gpt-oss-20b` decisions, configurable);
**OCRia-nano-1 is cleared** for use (default OCR via LiteParse WASM; tesseract.js not needed).
Defaults chosen by the agent: snippets egress mode (120k chars/question), deep scan with consent,
KB as a chat capability (scope chips), model files self-hostable, ≤10M tokens in memory.

Legend: [ ] todo · [~] in progress · [x] done (with test evidence in HANDOFF)

## Phase 0: contracts and foundations (coordinator)
- [x] Bring the research, report and `lib/kb` core (span model, chunker, BM25, grep, RRF, quote alignment; 35 tests) onto this branch
- [x] Contracts: `lib/ai/types.ts` (ModelProvider, DecisionProvider), `lib/kb/contracts.ts` (KbStore, KbService, routes, agent events, budgets)
- [x] `ChatMessage.kb` (run view) and `Conversation.kb` (scope) in `lib/types.ts`
- [x] Dependencies installed once (coordinator): dexie, quickjs-emscripten-core + asyncify/sync wasm variants, @huggingface/transformers, @llamaindex/liteparse-wasm (OCRia), jszip, turndown, linkedom, readability, papaparse, comlink, fake-indexeddb
- [x] CI workflow `.github/workflows/ci.yml` (lint, typecheck, unit, build, KB e2e)
- [x] Live Mercury access in the cloud env (proxy-injected key; run with `INCEPTION_API_KEY=proxy-injected`)

## WS-A: provider layer + server routes (Phase 0 / 4 server half) — done: 49 tests, live Mercury 6/6 + 8 live tests; Cloudflare stub-tested only (no creds)
- [x] `lib/ai/providers/{mercury,cloudflare}.ts`, `lib/ai/registry.ts` (capabilities, prices, effort mapping), `lib/ai/model-client.ts` (primary + failover)
- [x] `lib/ai/decision.ts`: DecideAdapter (Mercury /v1/decisions), ChatJsonAdapter (strict JSON, verbalised confidence)
- [x] `runAgent` streams through the provider layer (chat, code, title, android unchanged in behaviour)
- [x] Cloudflare models selectable in the model menu (provider field in `lib/models.ts`)
- [x] `/api/kb/step`, `/api/kb/call`, `lib/server/kb-guard.ts` (origin, buckets, caps, allowlist, no body logs)
- [x] Unit + route tests; live smoke scripts gated on keys

## WS-B: storage + ingestion (Phase 1, 3) — done: 77 tests incl. 2 real OCRia runs; scanned PDF OCR'd in the browser
- [x] `lib/kb/store/{dexie,opfs,memory,persist}.ts` (KbStore)
- [x] Parsers: PDF (pdf.js text layer + bboxes), DOCX (mammoth HTML), PPTX (JSZip), XLSX/CSV, HTML, MD/TXT, images
- [x] OCR: LiteParse WASM + OCRia-nano-1 for `needsOcr` pages (G14 rules), batches ≤25 pages
- [x] Ingest pipeline: sha256 dedup, canon, chunk, BM25 segment, summary; worker + resumable queue + progress
- [x] Golden tests per format; browser check that ingestion makes no network requests (besides model files)

## WS-C: retrieval service + embeddings (Phase 2) — done: BM25 10M tok 2.4 ms/query, 64 MB; vectors 100k×384 8.6 ms; arctic-embed-xs 37–40 chunks/s CPU, recall@10 0.90; ready in Chromium (ORT self-hosted in public/ort)
- [x] `lib/kb/service/kb-service.ts` (KbService over KbStore; in-process + worker), outline, neighbors, read caps
- [x] `lib/kb/index/vectors.ts` (binary + int8 rescoring), `lib/kb/embed/*` (transformers.js v4, lazy, WebGPU/WASM)
- [x] Hybrid = RRF(bm25, semantic); semantic falls back to BM25 until ready
- [x] Ranking + perf tests

## WS-D: RLM runtime, harness, decisions, verification (Phase 4, 5, 6 logic) — done: scripted-model + VM escape tests, live Mercury agent tests
- [x] QuickJS-WASM VM in a worker (memory/stack/CPU caps, frozen capabilities, no fetch/Date)
- [x] Orchestrator: prompts, one cell per turn, handles, llm_map batching, rlm() depth + pass-through guard, grace turn, submit()
- [x] Budgets ledger (reserve-before-call), stuck detection (repeat, novelty, oscillation), safe mode (tool calls)
- [x] State machine + IndexedDB checkpoints/resume, gateway (retries, backoff, egress ledger)
- [x] Gates G0–G15 with local fallbacks; citations: align + G9 verification; abstain policy
- [x] Guardrails: datamarking, injection detector, PII redaction, output link allowlist
- [x] Scripted-model tests (syntax error, repeat, oscillation, explosion, budgets, resume), VM escape tests

## WS-E: UI (Phase 7 + per-phase UI) — done: 24 UI unit tests, 6 KB e2e (desktop + mobile)
- [x] Trace grammar components; KB library panel + ingest progress; + menu entries; scope chips
- [x] `useKbAgent` + controller integration (KB-scoped chats run in the browser)
- [x] Citation chips, document viewer (highlight), evidence ledger, budget meter, egress disclosure, approvals/clarify, run inspector
- [x] e2e with stubbed `/api/kb/*`

## Phase 8: integration, eval, hardening (coordinator)
- [x] Merge workstreams; full typecheck/lint/unit/e2e (unit 1028 passed; e2e 120 passed vs live API)
- [x] Real-browser run: ingest real PDFs (incl. scanned) and ask questions end to end (`tests/e2e/kb-live.spec.ts`, KB_LIVE=1)
- [x] Eval harness pieces: `tests/eval/{types,score,replay}.ts` (10 tests), smoke set (12 items, 4 docs incl. injected HTML), QASPER dev-slice loader (`scripts/kb-eval/load-qasper.ts`)
- [x] Eval runner `scripts/kb-eval/run.ts` + Mercury baseline: smoke 12/12 grounded, 100% exact citations, p50 4.1 s, $0.0246 total; replay gate in CI
- [x] Code review (high): 7 findings, 6 fixed (numeric-derivation guard, reasoning-token double count, no step retry after output, step heartbeat, title plain-text fallback, failover warnings in the KB trace)
- [ ] Security review
- [x] Bare `[n]` in answer prose no longer renders as a chip (renumber escapes prose brackets)
- [ ] Docs: README env vars, ARCHITECTURE KB section
- [ ] QASPER live slice (8 papers / 22 questions)

## Open issues (see HANDOFF 2026-12-06)
- [ ] Root-context compaction for long runs
- [ ] Over-budget / sensitive-egress approval prompts
- [ ] Second tab waits for the KB lock instead of failing
- [ ] Cloudflare Workers AI live check (needs account id + token)
- [ ] Diffusion canvas lock on finish
- [ ] Touch: chip hover card stays open behind the viewer

## Phase 9: benchmark + optimisation (coordinator, 2026-12-06) — protocol: `docs/kb/BENCH.md`
Agents work on disjoint files; agent reports go to `reports/kb-bench/<ws>.md`; only the coordinator commits.
- [x] Main fast-forwarded after green gates (tsc, eslint, 1033 unit, replay 12/12, build)
- [x] Protocol pre-registered (datasets, samples, splits, metrics, stats, tuning rules); eval type contract extended (`tests/eval/types.ts`)
- [x] B1 datasets (agent): HotpotQA, MultiHop-RAG, FRAMES (+Wikipedia), FinanceBench (+PDFs), BEIR, RAGBench loaders → `bench/sets`, manifests in `tests/eval/manifests`
- [ ] B2 retrieval bench (agent): BEIR nDCG@10 for BM25 / dense / hybrid vs published; retrieval tuning proposals
- [ ] B3 judge + stats (agent): RAGAS on Cloudflare gpt-oss-120b, FRAMES autorater, judge validation (κ), stats library
- [x] B4 runner (coordinator): embeddings in Node, concurrency, per-item collections, contexts/tokens capture, eval rate-limit override
- [ ] B5 baseline: dev ×2 (noise), test ×1
- [ ] B6 optimise on dev (error analysis → changes → A/B with McNemar)
- [ ] B7 final test run, analysis, docs
- [x] T1 open items (merged): root-context compaction, over-budget + sensitive-egress approvals, second tab waits for the KB lock
- [x] T2 open items (merged 58918bd): no hover card on tap (coarse pointers), frame player locked after finish; kb-ui + ui e2e 23/23 incl. real-API tests on the main dev server
- [x] T3 Cloudflare Workers AI live check: creds work (`CF_ID`/`CF_TOKEN`), gpt-oss-120b answers
- [x] T4 security review: 0 critical, 2 high, 5 medium, 4 low (`reports/kb-bench/T4-security.md`)
- [x] T5 security fixes (agent; merged on `merge-t5` as dad00c7: gateway order redact → consent → meter → model). Open: CSP img-src for E2B live view, rlm() task string unwrapped
- [ ] Code review of all new code
- [x] Decide: extract type hangs upstream (76 s) while noul/choice/score answer <1 s → per-type circuit breaker; Cloudflare chat-JSON decisions fixed (reply shape)
- [x] Bugs found on dev (fixed, unit-tested): scope list capped at 1,000 docs (99ebd86); G2 catalog by name / over the item cap (2c61e7c); sentence splitter cut answers at "M.F.A.", "Mrs.", "John F.", "E!" so cited claims were judged uncited and correct answers abstained (68eced4); kb.read threw on end > length and Failed values were invisible (68eced4); local G0 refused every question naming a "Dan" (6db4557)
- [ ] A/B v1c (2c61e7c, clean) vs v2 (68eced4) on HotpotQA dev, then the other sets
- [ ] Candidates queued: answer-form prompt (4beb375 on merge-t5), G9 deadline (>50% of G9 calls time out at 1.5 s)
- [ ] Re-record the smoke replay set after the last behaviour change (T5 + prompt changes break `eval:replay` hashes)
- [ ] Docs: README env vars, ARCHITECTURE KB section, BENCH results
