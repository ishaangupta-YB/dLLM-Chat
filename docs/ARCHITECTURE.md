# dLLM Chat architecture

> v2 additions (agent runtime, tools, MCP, presets, coding agent, attachments, ElevenLabs voice, AI titles) are summarised in [ROADMAP-v2.md](ROADMAP-v2.md), which also lists module ownership.

Next.js 16 (App Router) + React 19 + Tailwind v4 + shadcn/ui + shadcn AI Elements, backed by the
Inception Mercury API. The full API research is in `reports/Inception Mercury API implementation spec.md`.

> **Heads up:** Inception's docs announce that the Mercury API stops serving requests after
> **2026-12-28**. All upstream calls go through `lib/server/inception.ts`, so switching provider means
> changing one module plus the model registry.

## Layers

```
browser                                     server (Node runtime)                 upstream
───────                                     ─────────────────────                 ────────
components/*  ──uses──▶ lib/chat/use-chat-controller ──POST /api/chat──▶ app/api/chat/route.ts ──SSE──▶ /v1/chat/completions
     │                         │  NDJSON events (lib/chat/protocol.ts) ◀──────┘
     │                         ▼
     │                 lib/store/chat-store.ts (zustand, persisted JSON in localStorage "dllm-chat:v2")
     │
code canvas ──POST /api/fim──▶ app/api/fim/route.ts ─────────────────────────────▶ /v1/fim/completions (mercury-edit-2)
```

| Module | Responsibility |
| --- | --- |
| `lib/types.ts` | Shared domain types (`ChatMessage`, `Conversation`, `ChatSettings`, request bodies). |
| `lib/models.ts` | Model registry: `mercury-3` (default), `mercury-2.5`, `mercury-2`; reasoning efforts; `FIM_MODEL`. |
| `lib/server/inception.ts` | **Only** place that reads the API key (`INCEPTION_API_KEY` or `DLLM_API_KEY`). Normalises upstream errors (string or pydantic array). Maps upstream 401 to 502 so details never leak. |
| `lib/server/guard.ts` | Same-origin check (Origin/Referer must match Host, or `ALLOWED_ORIGINS`), per-IP rate limit, JSON body size cap, uniform `{error:{message,code,status}}`. |
| `app/api/chat/route.ts` | Validates body (zod), adds system prompt, calls Mercury with `stream:true`, `stream_options.include_usage`, `reasoning_effort`, `max_completion_tokens`, and `diffusing` or voice settings (`realtime:true`, `temperature:0.75`, effort `low`). Converts SSE into NDJSON events. Cancels upstream when the client aborts. |
| `app/api/fim/route.ts` | FIM autocomplete. Trims context to 12k chars before / 4k after the cursor. Returns `{text, latencyMs}`. |
| `lib/sse.ts` | Chunk-safe SSE parser (frames >4KB span reads). |
| `lib/chat/protocol.ts` | NDJSON events: `text` (append), `frame` (replace, `p`=1 on clean final), `finish`, `usage`, `warning`, `error`. |
| `lib/chat/frame-player.ts` | Paces diffusion frames (upstream sends them in ~1 ms bursts) so the denoise effect is visible; the clean final frame always wins. |
| `lib/chat/use-chat-controller.ts` | `send(text, {voice?, onText?})`, `regenerate(assistantMsgId)`, `editAndResend(userMsgId, text)`, `stop()`. rAF-throttled store writes while streaming. Flushes persistence after every completed message. |
| `lib/chat/segments.ts` | `parseSegments(markdown)` splits prose and fenced code (with `index` per block, `closed` false while streaming). `replaceCodeBlock(md, index, code)` writes edits back safely. |
| `lib/store/chat-store.ts` | Conversations + settings. `skipHydration`; call `useHydrated()` (hooks/use-hydrated.ts) before rendering history. Untrusted JSON is sanitised on load/import. `updateCodeBlock(convId, msgId, blockIndex, code)` saves canvas edits into the message content. |
| `lib/store/persist-storage.ts` | Debounced localStorage writes (400 ms), flushed on pagehide/visibility change and via `flushPersist()`. |

## Component contracts (Phase 2/3 work splits on these)

### Code canvas: `components/code-canvas/code-canvas.tsx`
```ts
export interface CodeCanvasProps {
  conversationId: string;
  messageId: string;
  blockIndex: number;   // CodeSegment.index
  language: string;
  code: string;
  streaming: boolean;   // true while the message is pending or the fence is unclosed
}
export function CodeCanvas(props: CodeCanvasProps): JSX.Element
```
Rendered by the chat message renderer for every code segment. Owns: CodeMirror editor, resize, maximize,
copy, download, save (button / Cmd+S / click outside), FIM ghost text (toggle reads and writes
`settings.fimEnabled`, default on). Saving calls `useChatStore.getState().updateCodeBlock(...)`.

### Voice: `components/voice/voice-mode-button.tsx`
```ts
export interface VoiceModeButtonProps { disabled?: boolean }
export function VoiceModeButton(props: VoiceModeButtonProps): JSX.Element | null
```
Placed in the prompt composer toolbar. Opens a voice overlay: browser speech recognition, then
`send(transcript, {voice: true, onText})`, then sentence-by-sentence speech synthesis. Voice turns are
saved in the same conversation history (`voice: true` on messages).

### Chat UI: `components/chat/*`
App shell, conversations sidebar, thread, message renderer, composer, settings. Renders code segments
with `<CodeCanvas>` and puts `<VoiceModeButton>` in the composer.

## Persistence format

`localStorage["dllm-chat:v2"]` = `{ state: { conversations: Record<id, Conversation>, activeId, settings }, version: 1 }`.

## Security

- The key is only read server-side (`server-only` import guard). Nothing is prefixed `NEXT_PUBLIC_`.
- API routes reject cross-origin or header-less requests, cap body size, rate-limit per IP.
- `Permissions-Policy` allows the microphone for this origin only (voice mode).

## Testing

- `npm test`: vitest unit tests (`tests/unit`).
- `npm run test:e2e`: Playwright end-to-end tests (`tests/e2e`).

## v2 modules

| Module | Responsibility |
| --- | --- |
| `lib/agent/runtime.ts` | Agent loop: streamed tool calls, parallel execution with timeouts, up to N steps, diffusion-aware |
| `lib/agent/tools/*` | `resolveTools()`: web search, fetch URL, utilities, MCP tools, preset tools |
| `lib/agent/mcp/*` | MCP client (Streamable HTTP), curated servers, schema conversion |
| `lib/agent/net/*` | SSRF guard (DNS-pinned) and safe fetch |
| `lib/agent/presets*` | Cookbook presets: research, clinic, sql |
| `app/api/title` | AI chat titles (structured outputs) |
| `app/api/code`, `lib/code-agent/*`, `components/code-agent/*` | Coding agent: file tools, bundling, versions, workspace UI |
| `app/preview-frame` | Sandboxed preview document with its own CSP (excluded from global headers) |
| `app/api/mcp/inspect`, `app/api/integrations/test` | Connector test and BYOK key validation |
| `lib/attachments/*`, `components/attachments/*` | Client-side text extraction and attachment UI |
| `lib/voice/elevenlabs*` | ElevenLabs STT/TTS engine (BYOK, called directly from the browser) |
| `lib/store/keys-store.ts` | BYOK keys in `localStorage["dllm-chat:keys"]`, never exported |

## v3: E2B sandboxes, browser use, computer use

Contracts: [docs/v3/CONTRACTS.md](v3/CONTRACTS.md). Setup and policy: [docs/v3/SETUP.md](v3/SETUP.md). Workstream reports: `reports/v3/`.

```
composer Computer pill ─▶ POST /api/chat ─▶ runAgent (orchestrator tools)
                                            ├─ browse ─▶ runSubAgent(browser) ─▶ bdrv in dllm-desktop (CDP on 127.0.0.1)
                                            ├─ computer ─▶ E2BComputerToolset + Anthropic (only with a vision key)
                                            └─ ask_user ─▶ ends the turn
live card ◀── noVNC iframe (view-only password, owner only) ◀── desktop :6080
Code mode (engine vite) ─▶ POST /api/code ─▶ code tools ─▶ dllm-vite-react :5173 ─▶ preview iframe (HMR over wss)
heartbeat / release beacon / kill ─▶ /api/sandbox/* ─▶ lib/sandbox/server.ts ─▶ E2B
daily cron ─▶ /api/sandbox/reap      E2B webhook ─▶ /api/sandbox/webhook (cost ledger)
```

| Module | Responsibility |
| --- | --- |
| `lib/sandbox/policy.ts` | Every lifetime, cap and price number. |
| `lib/sandbox/server.ts` | Only entry point for E2B: create (quota, idempotency, lifecycle, network), connect (token + metadata ownership, 404 on any mismatch), heartbeat (hard cap), release, reaper. |
| `lib/sandbox/{access,ownership,config,ledger,quota,client,mock}.ts` | Access gate (BYOK key / access code / open), HMAC tokens and VNC passwords, Global Config overrides, cost ledger, E2B adapter, `SANDBOX_MOCK=1` fake. |
| `lib/server/secrets.ts` | One root secret (`SANDBOX_TOKEN_SECRET`) stretched into purpose subkeys. |
| `lib/agent/{approval,subagent}.ts` + runtime | Signed stateless approvals, resume (`preApproved`), `pause()`, `prepareMessages`, subagents. |
| `lib/sandbox/browser/{tools,policy}.ts`, `driver/` | `browser_*` tools over the in-sandbox `bdrv` driver; approval rules enforced in code; allowed domains kept inside the desktop. |
| `lib/agents/{orchestrator,browser-agent,computer-agent,code-agent}.ts` | Agent prompts, tools, budgets. |
| `lib/sandbox/code/*` | Code-mode tools confined to `/home/user/app`, command allow-list, package download threshold, restore. |
| `lib/sandbox/templates/*`, `scripts/build-templates.ts` | E2B template definitions and builds. |
| `lib/store/sandbox-store.ts`, `components/computer/*` | In-memory sandbox refs (tokens never persisted), pill, live card, side panel, approval card, Live badge. |

## Knowledge base agent

Design: [`reports/Browser knowledge base agent.md`](../reports/Browser%20knowledge%20base%20agent.md). Contracts: `lib/ai/types.ts`, `lib/kb/contracts.ts`. Build log and open issues: [`docs/kb/HANDOFF.md`](kb/HANDOFF.md).

The agent runs in the browser, next to the documents. The server is a thin relay for model calls.

```
upload ─▶ ingest worker (parse, OCR, canon, chunk, BM25 shard) ─▶ IndexedDB (Dexie `dllm-kb`) + OPFS
                                                                        │
KB-scoped chat turn ─▶ useKbAgent ─▶ runKbAgent (state machine, budgets, gates, RunLog checkpoints)
                                     ├─ QuickJS-WASM cell ─▶ kb.* primitives ─▶ KB service worker (BM25, vectors, hybrid)
                                     │                                          └─ embed worker (transformers.js, /ort)
                                     ├─ POST /api/kb/step  (one streamed model step, NDJSON)  ─┐
                                     ├─ POST /api/kb/call  (batched llm / decide calls)       ─┴▶ model client ─▶ Mercury | Cloudflare
                                     └─ verify (align quotes, G9 NLI) ─▶ answer + citations ─▶ chips, viewer, ledger
```

| Module | Responsibility |
| --- | --- |
| `lib/ai/{registry,model-client,decision,config}.ts`, `lib/ai/providers/*` | Provider adapters (Mercury, Cloudflare), capabilities and prices, failover before first output, decision engines. |
| `app/api/kb/{step,call}`, `lib/server/kb-guard.ts` | Origin check, rate buckets, size caps, tool allowlist; request bodies are never logged. |
| `lib/kb/store/**` | `KbStore` over Dexie + OPFS (memory store for tests and eval). |
| `lib/kb/ingest/**` | Format router and parsers, LiteParse + OCRia OCR for image-only pages, sha256 dedup, resumable worker queue. |
| `lib/kb/service/**`, `lib/kb/index/**`, `lib/kb/embed/**` | Read-only `KbService`: list, outline, read, grep, BM25, semantic, hybrid (RRF), neighbors; embeddings on WebGPU or WASM. |
| `lib/kb/rlm/**` | QuickJS sandbox, prompts, primitives, HTTP gateway (retries, egress ledger). |
| `lib/kb/agent/**` | Run loop, state machine, budget ledger, stuck detection, RunLog, event reducer (`apply-event.ts`). |
| `lib/kb/decide/**` | Gates G0–G15 with local fallbacks. |
| `lib/kb/cite/**` | Quote alignment, G9 verification, abstain policy. |
| `lib/kb/guard/**`, `lib/kb/privacy/**` | Spotlighting, injection detection, PII redaction, output link allowlist. |
| `components/kb/**`, `lib/kb/ui-store.ts` | Library panel, scope chips, trace, citation chips, document viewer, ledger, budget meter, approvals, inspector. |
| `scripts/kb-eval/**`, `tests/eval/**` | Eval runner, scoring, record/replay, smoke set, QASPER loader. |

Privacy: documents never leave the device in "local only" mode; in "snippets" mode only retrieved passages (capped per question, PII redacted) are sent to the model; "deep scan" asks first. Model files are downloaded from Hugging Face (or a self-hosted root); no document text goes there.
