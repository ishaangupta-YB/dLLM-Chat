# dLLM Chat v3: E2B sandboxes, browser use and computer use

Status: plan only, nothing built. Owner reviews before Phase 1 starts.
Research date: 2026-12-01. Every product fact below was checked against the E2B docs (`https://docs.e2b.dev/llms-full.txt`), the published npm type definitions, or Inception's docs. Links are in the appendix. If a fact here disagrees with the docs on the day you build, the docs win: update this file in the same commit.

Read before writing code: `docs/ARCHITECTURE.md`, `docs/ROADMAP-v2.md`, `AGENTS.md` (Next.js 16 has breaking changes; read `node_modules/next/dist/docs/` first), then this file top to bottom.

---

## 0. Three facts that shape everything

1. **The Mercury API stops serving on 2026-12-28, 27 days from the research date.** Inception's wind-down page confirms it for every Mercury model. Anything built here on Mercury alone stops working a few weeks after it ships. So Phase 0 puts every model call behind a provider registry and picks a replacement provider. That is a hard gate, not a nice-to-have.
2. **Mercury chat models are text only.** Pixel-based computer use (screenshot in, click coordinates out) needs a vision model trained for it. E2B's only first-class computer-use driver is `@e2b/claude-toolsets`, which targets Claude Sonnet 5.5 through Anthropic's `computer_toolset_20260801`. Browser use does **not** need vision: it can run on the page's accessibility tree as text, so any tool-calling text model can drive it.
3. **This app has no user accounts and is public on Vercel.** If the server holds an E2B key, anyone who finds the URL can start sandboxes on the owner's bill. Ownership tokens, a global concurrency cap, an access gate and the E2B console spend limit are part of Phase 1, not hardening work for later.

---

## 1. What E2B can actually do (verified)

| Capability | What it is | How we use it |
| --- | --- | --- |
| Sandbox | Firecracker microVM, full Linux, created in about a second. Default 2 vCPU, 512 MiB, timeout 5 min. | One per Code project, one per browser or computer session |
| Templates | Prebuilt images defined in TS (`Template().fromNodeImage(...).runCmd(...).setStartCmd(cmd, waitForPort(n))`), built with `Template.build(t, name, {cpuCount, memoryMB})`. Start command runs and is snapshotted, so sandboxes boot with the server already up. | `dllm-vite-react` (dev server warm, deps installed), `dllm-desktop` (desktop + Chromium + driver) |
| Commands | `sandbox.commands.run(cmd, {background, cwd, timeoutMs, onStdout, onStderr})`, reconnect with `commands.connect(pid)`, PTY | Agent `run_command`, dev-server logs, builds |
| Filesystem | `files.read/write/list/remove`, `files.watchDir`, pre-signed upload/download URLs | Agent file tools, live file mirror to the UI |
| Public URLs | `sandbox.getHost(port)` returns `https://{port}-{id}.e2b.app`. `network.maskRequestHost: 'localhost:${PORT}'` rewrites the Host header. | Live preview iframe of Vite or Next |
| Private traffic | `network.allowPublicTraffic: false` means every request needs header `e2b-traffic-access-token`. **New projects default to private since 2026-10-30.** | An iframe cannot send that header, so preview and VNC sandboxes must opt into public traffic explicitly (see section 6) |
| Egress control | `network.allowOut`, `denyOut` (CIDR, IPs, hostnames), per-host header injection with `Secret.fill(...)`. Private ranges and link-local are always blocked. | Code sandboxes: npm registries only. Browser sandboxes: internet with deny list. |
| Lifecycle | `lifecycle: { onTimeout: 'kill' \| 'pause' \| {action:'pause', mode:'filesystem'}, autoResume, pausedRetentionMs }`. `setTimeout(ms)` resets the clock from now. `pause()`, `Sandbox.connect(id)` resumes, `kill()`. | Destruction policy (section 5) |
| Paused retention | 1 hour to 100 years, per sandbox, SDK `e2b` >= 2.67.0. Without it a paused sandbox lives forever. | Auto-delete stale projects |
| Metadata and list | `metadata: Record<string,string>` at create. `Sandbox.list({query:{metadata, state, template, startedAfter}})` | Ownership, reaper, quotas |
| Idempotency | `idempotencyKey` on create | Double-click and retry safety |
| Lifecycle webhooks | Events `created`, `updated`, `paused`, `resumed`, `killed`. Header `e2b-signature` = base64(sha256(secret + rawBody)) without `=` padding. `killed`/`paused` carry `execution.{vcpu_count, memory_mb, execution_time}`. | Cost ledger and alerting |
| Desktop SDK `@e2b/desktop` 2.5.0 | Ubuntu 22.04 + XFCE, `screenshot()`, `leftClick(x,y)`, `write(text)`, `press(key)`, `scroll`, `drag`, `stream.start({requireAuth})`, `stream.getUrl({viewOnly, authKey})` (noVNC, password goes in the query string) | Live view and computer use |
| `@e2b/claude-toolsets` 0.0.4 | `E2BBrowserToolset` (accessibility tree, forms, tabs) and `E2BComputerToolset` (pixels) for Anthropic's tool runner. URL policy plus egress allow-list. `confirm` hook for HITL. | Computer use mode (Phase 2D) |
| `@e2b/ai-sdk-sandbox` 0.3.0 (experimental) | Implements the AI SDK 7 sandbox interface. `session.restricted()` gives tools file and exec access but no lifecycle or network control. | Optional, see section 4.3 |
| Cloud browser (Kernel) | Remote Chromium on Kernel's infrastructure, CDP, live view URL, CAPTCHA and proxies. Needs a second vendor and key. | Not in v3. Option if in-sandbox Chromium is blocked by sites |
| Limits (Hobby / Pro) | Continuous runtime 1 h / 24 h (pause resets it). Concurrency 10 / 100. Create rate 1/s / 5/s. 8 vCPU, 8 GiB max. Paused sandboxes do not count toward concurrency or compute. | Caps in section 5 |
| Price | Per second while running: $0.0504 per vCPU-hour + $0.0162 per GiB-hour. Paused or killed costs no compute. $100 free credit. Console has a monthly spend limit per project. | 2 vCPU / 2 GiB ≈ $0.13/h. 2 vCPU / 4 GiB ≈ $0.17/h. |

What E2B does **not** give us: vision, an agent loop, or user auth. Those are ours.

---

## 2. Product scope

### 2.1 Code mode: real React apps (Phase 2A)
- A new engine in the existing Code mode: **"Sandbox (React + Vite)"**, replacing the "coming soon" label. The current in-browser HTML/CSS/JS engine stays the default and keeps working without E2B.
- The agent writes TypeScript/React files, installs packages, runs `tsc` and `vite build`, reads dev-server errors and fixes them. The preview is the live Vite dev server with HMR, in the existing Preview pane.
- Next.js engine: a second template (`dllm-nextjs`) behind a flag, after Vite is stable. It needs about 4 GiB RAM and boots slower. No DB, no server-side secrets, as the owner asked.
- Persistence without a DB: the browser keeps the file mirror (already the case for Code projects). If the sandbox is gone (retention expired or killed), "Restore" creates a fresh sandbox and writes the files back. Zip download keeps working.

### 2.2 Browser use in chat (Phase 2B)
- In normal Chat, the user turns on **Browser** in the composer, or the model calls `browse` when a task needs a real browser (logged-out sites, multi-step navigation, forms, extracting data from pages that need JS).
- Runs Chromium inside an E2B desktop sandbox. The agent sees the page as an accessibility snapshot with element refs (text), acts by ref (`click e12`, `type e7 "query"`), and gets a new snapshot. **This works on any tool-calling text model, including Mercury until 2026-12-28.**
- The user watches live in a card inside the message (noVNC, view only). "Take over" switches the stream to interactive and pauses the agent. "Hand back" resumes it.

### 2.3 Computer use in chat (Phase 2D)
- Full desktop control with screenshots (LibreOffice, terminal, file manager, plus Chrome popups the page cannot see).
- Requires a vision computer-use model. Plan: `@e2b/claude-toolsets` with Claude Sonnet 5.5, available only when an Anthropic key is configured (server env, or BYOK in the existing keys store). Without a key the toggle shows "Needs an Anthropic key" and links to Settings. Never fake it with a text model.

### 2.4 Subtle highlighting (owner asked: noticeable, not loud)
- Composer toolbar: one new **Computer** pill next to Tools (icon `MonitorPlay`, label "Computer"). Its menu has two items: Browser, Desktop. A 6 px primary-colour dot appears on the pill until the user opens it once (`localStorage["dllm-chat:seen-computer"]`). No banners, no animation loops, no confetti.
- Empty chat state: two of the existing suggestion chips become browser examples ("Find 3 flights LHR to NYC next Friday under £400", "Compare pricing on these two sites"), each with a small `Globe` icon.
- While a session runs, the message shows a compact **live card**: a 16:10 thumbnail of the stream, a status line ("Browsing booking.com · step 4"), and three buttons: Expand (opens the right-side panel), Take over, Stop. The border uses `--primary` at 30% opacity with a 1.5 s single pulse when a step starts. Respect `prefers-reduced-motion` (no pulse).
- Header: a small "Live" badge with elapsed time and estimated cost while any sandbox of this tab is running. Clicking it focuses the session.

---

## 3. Recommended stack (the owner asked which agent framework)

### 3.1 Verdict: Vercel AI SDK 7, not Deep Agents, LangChain or DSPy

The repo already depends on `ai` ^7 (AI Elements), runs on Next.js on Vercel, and is TypeScript end to end. AI SDK 7.0.186 (checked in its type definitions) ships everything this plan needs:

| Need | AI SDK 7 feature (verified in `ai@7.0.186` .d.ts) |
| --- | --- |
| Agent loop | `ToolLoopAgent` (stops on no tool calls, on pending approval, or `stopWhen`; default 20 steps), `streamText({stopWhen, prepareStep})` |
| Parallel tools | `toolCallConcurrency` |
| HITL | `toolApproval` on `streamText`/`generateText` (per tool status or function; statuses include `'user-approval'`), stream parts `tool-approval-request` / `tool-approval-response`, and `experimental_toolApprovalSecret` to sign approval round trips so clients cannot forge approvals. Tool-level `needsApproval` is deprecated in favour of `toolApproval`. |
| Context control | `prepareStep` (trim, summarize, switch model or tools per step), `activeTools` |
| Sandbox interface | `experimental_sandbox` (E2B implements it in `@e2b/ai-sdk-sandbox`) |
| Provider swap | One `LanguageModel` interface. Mercury via `@ai-sdk/openai-compatible` (Inception's documented path), any replacement via its official provider |
| Subagents and handoffs | A subagent is a tool whose `execute` runs another `ToolLoopAgent` with its own system prompt, tools and fresh context, and returns a summary. A handoff is the orchestrator choosing that tool. This is the same pattern Deep Agents uses, without the dependency. |

Why not the others:
- **LangChain Deep Agents.** The E2B integration (`langchain-e2b`) is Python. The JS package `deepagents` (1.17.1) exists, but it brings LangGraph, its own message types and a checkpointer that needs a database to make HITL interrupts survive between requests. That contradicts "no DB", duplicates what AI SDK 7 already does, and would need adapters to our NDJSON protocol and AI Elements UI. It earns its place only if we later want long-running, server-persisted multi-day agents.
- **LangGraph alone.** Same checkpointer problem, more code for the same loop.
- **DSPy.** It is a Python framework for optimizing prompts and programs against metrics, not a runtime for interactive streaming agents in Next.js. Worth revisiting offline to tune the browser agent's prompts once we have eval traces. Not part of the product.
- **Mastra / OpenAI Agents SDK.** Both are capable, but each adds a second abstraction over the same model calls, and the OpenAI SDK is tuned for OpenAI's own models.

### 3.2 What happens to the existing `lib/agent/runtime.ts`
It hand-rolls Mercury's SSE quirks (diffusion frames, `index: 0` parallel calls, `finish_reason: "stop"` on tool calls). Diffusion (`diffusing: true`) is Mercury-only and disappears on 2026-12-28 anyway.
- New sandbox features are built on AI SDK 7 from day one, behind the provider registry.
- Phase 0 adds `lib/ai/provider.ts` and a thin adapter, `lib/ai/stream-to-protocol.ts`, that converts AI SDK `fullStream` parts into the existing NDJSON events (`text`, `step`, `tool_start`, `tool_end`, `sources`, `file`, `usage`, `error`), plus the new events in section 7. The UI keeps its current protocol and store, so no `useChat` migration is needed.
- `/api/chat` and `/api/code` move to the AI SDK runtime in Phase 0 (the provider swap forces it). Diffusion mode stays available only while the provider is Mercury, and the toggle hides itself otherwise.

### 3.3 Owner decision D1: the replacement model provider (blocks Phase 0 finish)
The plan is provider-agnostic. The owner picks the env defaults:
- `AI_PROVIDER` / `AI_MODEL` for chat, code and browser agents (text, tool calling, fast). Must handle 20+ tool steps reliably.
- `AI_VISION_PROVIDER` / `AI_VISION_MODEL` for computer use. Recommendation: `anthropic` / `claude-sonnet-5-5`, because it is the model `@e2b/claude-toolsets` is built and documented for.
- Recommendation for the text default: the same Anthropic account with a faster, cheaper model (Claude Haiku 5.5) to keep one vendor, one key and one bill. If the owner prefers another vendor, only `lib/ai/provider.ts` changes.
- Until D1 is decided, development runs on Mercury (works until 2026-12-28) through the same registry, so no phase is blocked on the decision except shipping to production after 12-28.

---

## 4. Architecture

```
browser                                   Vercel (Node runtime, Fluid)                       E2B
───────                                   ────────────────────────────                       ───
chat composer ─Computer pill─▶ POST /api/chat ──▶ orchestrator ToolLoopAgent
                                               ├─ tool browse(task) ──▶ browser subagent ──▶ desktop sandbox
                                               │                         (aria snapshot via   (Chromium + driver)
                                               │                          commands.run)
                                               └─ tool computer(task) ─▶ claude-toolsets ──▶ same desktop sandbox
live card ◀── iframe noVNC (view only, password) ◀───────────────────────────────────────── :6080 public, pw
code mode ──▶ POST /api/code  ──▶ code ToolLoopAgent ── file/exec tools ─────────────────▶ vite sandbox :5173
preview pane ◀── iframe https://5173-<id>.e2b.app ◀──────────────────────────────────────── public, unguessable
heartbeat ──▶ POST /api/sandbox/heartbeat ──▶ setTimeout(+10 min)
tab close ──▶ sendBeacon /api/sandbox/release ──▶ pause() or kill()
E2B webhook ─▶ POST /api/sandbox/webhook (signature check, cost log)
reaper (Vercel cron) ─▶ GET /api/sandbox/reap ──▶ Sandbox.list(metadata app=dllm-chat) ──▶ pause or kill offenders
```

### 4.1 New modules and ownership

| Module | Responsibility |
| --- | --- |
| `lib/ai/provider.ts` | Registry: `getModel('chat' \| 'code' \| 'browser' \| 'vision' \| 'title')`. Reads env, falls back to Mercury via `createOpenAICompatible`. The only file that reads model API keys (plus BYOK passed in). |
| `lib/ai/stream-to-protocol.ts` | AI SDK stream parts to NDJSON events. Truncation rules as in `runtime.ts` (12k chars to model, 1.2k display). |
| `lib/sandbox/client.ts` | `server-only`. The only file that reads `E2B_API_KEY`. `createSandbox(kind, owner, opts)`, `connectOwned(id, owner)`, `pauseOwned`, `killOwned`, `listOwned`. Always applies the policy from `policy.ts`. |
| `lib/sandbox/policy.ts` | All numbers in section 5 as constants, one place to change them. |
| `lib/sandbox/ownership.ts` | Anonymous owner id and HMAC capability tokens (section 6.1). |
| `lib/sandbox/quota.ts` | Global and per-owner concurrency checks via `Sandbox.list`. |
| `lib/sandbox/templates/*.ts` + `scripts/build-templates.ts` | Template definitions and the build script (`npm run templates:build`, run by the owner with their key, never in CI without approval). |
| `lib/sandbox/browser/driver/` | The in-sandbox driver (Node + `playwright-core`) baked into the desktop template: `bdrv snapshot`, `bdrv click <ref>`, `bdrv type <ref> <text>`, `bdrv goto <url>`, `bdrv back`, `bdrv scroll`, `bdrv select`, `bdrv tabs`, `bdrv text`. Prints JSON. |
| `lib/sandbox/browser/tools.ts` | AI SDK tools that call the driver through `commands.run`. |
| `lib/sandbox/code/tools.ts` | `read_file`, `write_file`, `edit_file`, `delete_file`, `list_files`, `run_command`, `install_packages`, `dev_logs`, `check` (tsc + vite build). Emits `file` events. Reuses `lib/code-agent/files.ts` validators. |
| `lib/agents/*.ts` | `orchestrator.ts`, `browser-agent.ts`, `computer-agent.ts`, `code-agent.ts`: prompts, tool sets, step budgets, approval rules. |
| `app/api/sandbox/{create,connect,heartbeat,release,kill,status,reap,webhook}/route.ts` | Thin routes over `lib/sandbox/*`, all with `guard()` except `webhook` (signature) and `reap` (cron secret). |
| `components/computer/*` | Computer pill, live card, side panel, take-over controls, approval card, cost badge. |
| `components/code-agent/*` (extend) | Engine picker, sandbox status, terminal/log tab, restore flow. |

### 4.2 Why the browser driver runs inside the sandbox
Chrome's CDP port must never be public (it gives full browser control). The driver connects to `localhost:9222` inside the sandbox, and our server talks to the sandbox only through the authenticated E2B SDK (`commands.run`). Each action is one command (~100 to 300 ms overhead). Chromium stays running between commands, so tabs, cookies and scroll position persist across steps.

Ref snapshots: Phase 2B starts with a 1-day spike to pick the snapshot method. Candidates: Playwright's `locator.ariaSnapshot()` plus our own injected script that stamps `data-dllm-ref` on interactive elements, or Playwright's AI snapshot mode if the pinned `playwright-core` version exposes it publicly. Acceptance criteria: under 6k tokens for a typical news homepage, stable refs within one snapshot, and refs that resolve after scrolling. The decision and measurements go into `research_notes/v3/browser-snapshot.md`.

### 4.3 `@e2b/ai-sdk-sandbox`: optional, not on the critical path
It is experimental (0.3.0, last published 2026-08-28) and depends on `@ai-sdk/harness`. Its `restricted()` pattern (tools get file and exec access but cannot kill the box or change network policy) is the right security shape, so `lib/sandbox/code/tools.ts` copies that shape with the plain `e2b` SDK. Revisit the package when it leaves experimental.

---

## 5. Destruction and cost policy (the owner's "kill after an hour" question)

Short answer: yes, and E2B makes the safe version easy. The rule is **nothing runs unless a visible tab is actively using it, and nothing lives forever.** The risk with E2B is never forgetting to kill. The default `onTimeout` is `kill` after 5 minutes. The real traps are paused sandboxes kept forever (no retention by default) and public URLs that auto-resume a paused sandbox on any request.

All values live in `lib/sandbox/policy.ts`.

| Rule | Code sandbox (Vite/Next) | Desktop sandbox (browser/computer) |
| --- | --- | --- |
| Resources (template build) | 2 vCPU, 2 GiB (Next: 2 vCPU, 4 GiB) | 2 vCPU, 4 GiB |
| Idle timeout (`timeoutMs`) | 10 min, extended by heartbeat | 5 min, extended by heartbeat or agent step |
| On timeout | `pause` (keeps memory, so the dev server resumes instantly) | `kill` (browsing state is disposable and may hold logged-in cookies) |
| `autoResume` | `false`. Otherwise anyone hitting the public preview URL wakes it and bills us. We resume explicitly with `Sandbox.connect` when the owner opens the project. | n/a (killed) |
| Paused retention | `pausedRetentionMs = 7 days`, then E2B deletes it. Files survive in the browser mirror. | n/a |
| Hard cap per run | 45 min continuous, then forced `pause` with a toast "Paused to save resources. Click to resume." (Hobby allows 60 max.) | 20 min per session, then `kill`, and the agent reports what it finished |
| Heartbeat | Client POSTs `/api/sandbox/heartbeat` every 60 s while `document.visibilityState === 'visible'` and the project is open. The server calls `setTimeout(idle)`. | Same, plus each agent step extends the timeout |
| Tab hidden or closed | `visibilitychange` hidden for 2 min, or `pagehide`: `navigator.sendBeacon('/api/sandbox/release')`, which calls `pause` | Kill on release |
| Concurrency | Per owner: 1 running code sandbox. Global: `MAX_RUNNING` = 6 on Hobby (leaves headroom under 10) | Per owner: 1. Shares the global cap. |
| Create rate | Per-owner token bucket: 3 creates per 10 min. Retry with `idempotencyKey`. | Same bucket |
| Reaper | `/api/sandbox/reap`, protected by `CRON_SECRET`. Lists `metadata.app=dllm-chat`, then pauses code runs past the hard cap and kills desktops past theirs, plus anything with unknown metadata. On Vercel Hobby, cron runs once a day, so the reaper is a backstop. E2B timeouts are the primary guard and need no cron. | same |
| Backstop | Owner sets a monthly spend limit in the E2B console (Limits page). Required before Phase 1 merges. | same |
| Ledger | Webhook `killed`/`paused` events compute cost from `execution`, log `[sandbox-cost]` lines, and keep an in-memory daily total. Over `DAILY_BUDGET_USD`, new creates are refused with a clear message. | same |

Worst case with these numbers on Hobby: 6 sandboxes x 45 min x $0.17/h ≈ $0.77 per hour of full abuse, capped by the console spend limit. A normal session costs a few cents.

---

## 6. Security

### 6.1 Ownership without accounts
- On first use the browser generates `ownerId = nanoid(32)`, stored in `localStorage["dllm-chat:owner"]` (never exported, like the BYOK keys).
- `POST /api/sandbox/create` returns `{sandboxId, token}`, where `token = base64url(HMAC_SHA256(SANDBOX_TOKEN_SECRET, sandboxId + "." + sha256(ownerId) + "." + kind))`.
- Sandbox metadata: `{ app: 'dllm-chat', owner: sha256(ownerId).slice(0,32), kind, conv: conversationId, v: '1' }`. Raw owner ids never leave the browser except to our server.
- Every sandbox route requires `sandboxId + token + ownerId`, recomputes the HMAC with `crypto.timingSafeEqual`, and checks `metadata.owner` from `Sandbox.getInfo`. A wrong value returns 404 (not 403), so routes do not reveal which ids exist.

### 6.2 Access gate (owner decision D2)
Pick one before production:
- **(a) BYOK E2B key**, stored in the existing keys store and sent per request. No cost to the owner. Recommended for the public deployment.
- **(b) Owner key plus access code**: env `SANDBOX_ACCESS_CODE`. The user enters it once in Settings, and it is sent as a header. Without it, sandbox features show "Ask the owner for access".
- **(c) Owner key, open to everyone**, relying on the quotas above. Not recommended.
The server supports (a) and (b) together. (c) is just (b) with the code unset, and needs an explicit `SANDBOX_OPEN=1` so nobody ends up there by accident.

### 6.3 Network
- Code sandboxes: `allowOut` limited to npm (`registry.npmjs.org`), plus `registry.yarnpkg.com`, `github.com`, `codeload.github.com` and `objects.githubusercontent.com` for git dependencies, plus the CDNs the templates need. `denyOut: ['0.0.0.0/0']` for everything else. The agent can request a new host through an approval card ("Allow fonts.googleapis.com?"). On approval the server updates the sandbox network policy from the full session, which the model never holds.
- Desktop sandboxes: internet allowed (the job is browsing), with `denyOut` for cloud metadata IPs (already blocked by E2B) and a configurable deny list. The browser URL policy blocks `file:`, `chrome:`, `javascript:` and data URLs.
- Public traffic: Code and desktop sandboxes set `allowPublicTraffic: true` **explicitly**, because new E2B projects default to private and an iframe cannot send `e2b-traffic-access-token`. Mitigations:
  - The hostname contains a 20-char random sandbox id.
  - Desktop streams use `stream.start({ requireAuth: true })` and a per-session password. The URL with the password is returned only to the owner.
  - The live view defaults to `viewOnly: true`.
  - `exposeLocalhostPorts: false` (needs `e2b` >= 2.67.0), so only intended ports are reachable.
  - The Vite dev server binds `0.0.0.0:5173` on purpose. Nothing else listens on all interfaces.
- CSP (`next.config.ts`): add `frame-src https://*.e2b.app` for the app pages only. The existing `app/preview-frame` CSP stays as it is.
- The preview iframe uses `sandbox="allow-scripts allow-forms allow-same-origin allow-popups"`. It is a different origin, so `allow-same-origin` gives it no access to our storage. `referrerpolicy="no-referrer"`.

### 6.4 Prompt injection and HITL
Pages the browser reads are untrusted. The browser subagent's system prompt says so, and the policy below is enforced in code, not only in the prompt:

| Action | Rule |
| --- | --- |
| Submitting a form with a password field, payment fields, or a "buy / pay / delete / send / confirm order" button | `toolApproval` returns `'user-approval'`. The approval card shows a screenshot thumbnail and the exact target. |
| Typing into a field the driver labels sensitive (`type=password`, `autocomplete=cc-*`) | Blocked for the agent. The card says "Take over to type this yourself". |
| Navigating to a new domain not in the original task | Approval on first visit per domain (owner can set "Allow all for this session") |
| File download or upload | Approval |
| `run_command` in code mode outside the allow-list (`npm`, `npx vite`, `npx tsc`, `ls`, `cat`, `node -e`) | Approval |
| `install_packages` | Auto-approved for packages on npm with more than 1,000 weekly downloads (checked server-side). Otherwise approval. |
| Computer use `type` / `key` / `hold_key` | `confirm` hook of `E2BComputerToolset` routes to the same approval card |

Approvals are signed with `experimental_toolApprovalSecret` (`AGENT_APPROVAL_SECRET`), so a client cannot forge one. The run stops with a pending approval. The client shows the card, then sends the next request with the approval response appended. No server state is needed, which fits "no DB".

---

## 7. Protocol additions (`lib/chat/protocol.ts`)

Keep backward compatibility, and add:
- `{t:'sandbox', id, kind, status:'starting'|'ready'|'paused'|'killed'|'error', previewUrl?, streamUrl?, expiresAt?, message?}`
- `{t:'approval', id, toolName, title, detail, risk:'low'|'medium'|'high', screenshot?: string /* data URL, ≤ 200 KB */, approvalToken}`
- `{t:'agent', id, name:'browser'|'computer'|'code', status:'start'|'end', summary?}` (subagent boundaries for the UI)
- `{t:'log', stream:'stdout'|'stderr', v}` (dev-server and command output in Code mode, capped at 4 KB per event and 200 events per run)

Types go in `lib/types.ts` (`SandboxRef`, `PendingApproval`, `AgentRunRecord`). The store sanitisers validate them on load.

---

## 8. Multi-agent design

```
orchestrator (chat model)            tools: web_search, fetch_url, mcp..., browse, computer, ask_user
   ├─ browse(task, start_url?)   ─▶ browser subagent  (browser model; tools: snapshot, click, type, goto, back,
   │                                                   scroll, select, tabs, extract, done)      ≤ 25 steps
   ├─ computer(task)             ─▶ computer subagent (vision model via claude-toolsets)          ≤ 30 steps
   └─ ask_user(question)         ─▶ ends the turn with a question (HITL for missing info)
code agent (Code mode, separate route): file and exec tools, check, dev_logs                  ≤ 30 steps per request
```

- **Context isolation.** A subagent starts with only `{task, start_url, constraints}`, never the full chat. It returns `{summary, data?, sources[], screenshots?: 1 max}`. The orchestrator's context grows by one summary, not 25 snapshots.
- **Snapshot hygiene.** `prepareStep` in the browser subagent keeps only the latest full snapshot and replaces older ones with one-line action logs. This keeps a long run under about 30k tokens.
- **When to call whom** (orchestrator prompt plus tool descriptions): plain question, so answer; facts from the web, so `web_search`/`fetch_url` (cheap); needs JS, login-free navigation, forms or multi-page flows, so `browse`; needs a desktop app or the browser toolset fails on a native dialog, so `computer` (only if a vision key exists); ambiguous goal or missing personal data, so `ask_user`.
- **Budgets.** Steps per agent as above. Wall clock: each HTTP request runs at most `maxDuration` (300 s; with Fluid compute on Pro up to 800 s). Long runs checkpoint at the step limit: the server emits `{t:'agent', status:'end', summary:'paused at step N'}`, and the client shows "Continue" (auto-continue once if the user is watching). The sandbox persists between requests, so no state is lost.
- **Parallelism.** `toolCallConcurrency: 3` for read-only tools. Browser actions are serialized (one page). There is one desktop per owner, so two `browse` calls in one turn run one after the other, and the prompt tells the model to batch.

---

## 9. Templates (Phase 1, owner runs the build)

`dllm-vite-react`:
- `fromNodeImage('22-slim')`, workdir `/home/user/app`.
- Scaffold Vite React TS, Tailwind v4, shadcn init plus a curated component set, `lucide-react`. `npm ci` baked in.
- `vite.config.ts`: `server: { host: '0.0.0.0', port: 5173, strictPort: true, allowedHosts: true, hmr: { clientPort: 443, protocol: 'wss' } }`.
- `setStartCmd('npm run dev', waitForPort(5173))`. Build with `cpuCount: 2, memoryMB: 2048`.
- Phase 1 verification: HMR over `wss://5173-<id>.e2b.app` works through the E2B edge. If it does not, try `maskRequestHost: 'localhost:${PORT}'` and record the result in `research_notes/v3/templates.md`.

`dllm-desktop`:
- Start from E2B's documented desktop template definition (Ubuntu 22.04, XFCE, x11vnc, noVNC on 6080).
- Add Chromium launched on start with `--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --user-data-dir=/home/user/.chrome --no-first-run`, maximised, plus the `bdrv` driver with `playwright-core` pinned.
- Resolution 1280x800 (claude-toolsets default, about 1,400 tokens per screenshot). `cpuCount: 2, memoryMB: 4096`.
- Verify the default `desktop` template first. If it already ships Chrome (claude-toolsets starts Chrome on it), extend it instead of rebuilding.

`dllm-nextjs` (Phase 3, flag): E2B's documented Next.js example, updated to the current Next with `next dev --turbopack -H 0.0.0.0`, 2 vCPU / 4 GiB.

Template names and versions go in env (`E2B_TEMPLATE_VITE`, `E2B_TEMPLATE_DESKTOP`) and use E2B tags so a bad build can be rolled back.

---

## 10. Phases and parallel workstreams

Same working model as v2: contracts first, then parallel workstreams with strict file ownership, then integration.

### Git and commit rules for every agent
- Integration branch: `feat/sandbox-v3`, cut from `main`. Each workstream works on `feat/sandbox-v3-<letter>` cut from the integration branch at the start of its phase.
- Commit small and often: at least one commit per finished task, conventional messages (`feat(sandbox): ...`, `test(browser): ...`). Every commit passes `npm run typecheck && npm run lint && npm test`.
- Stay inside your owned files. Anything you need outside them goes in your final report under "Requests for other workstreams", not into the code.
- Never commit secrets. Never run template builds, `Sandbox.create` against the owner's key, or anything that costs money unless the task says so and `E2B_LIVE=1` is set by the owner.
- The coordinator merges workstream branches into `feat/sandbox-v3` at each phase gate, runs the full suite and fixes integration. Only the owner merges to `main`.
- At the end, each agent writes `reports/v3/<workstream>.md`: what was built, tests, measurements, open issues.

### Phase 0: provider and contracts (sequential, 1 agent; blocks everything)
1. `lib/ai/provider.ts` + `lib/ai/stream-to-protocol.ts`. Port `/api/chat`, `/api/code` and `/api/title` to AI SDK 7. Keep Mercury as the default until D1. Diffusion stays only for Mercury.
2. Unit tests for the adapter with recorded fixture streams (text, parallel tools, tool error, approval request).
3. Contracts: protocol events (section 7), types, `lib/sandbox/policy.ts` constants, `AgentDefinition` type, empty route files with zod schemas and 501 responses, stub components with final props.
4. Env docs in README: `E2B_API_KEY`, `SANDBOX_TOKEN_SECRET`, `AGENT_APPROVAL_SECRET`, `CRON_SECRET`, `SANDBOX_ACCESS_CODE`, `E2B_WEBHOOK_SECRET`, `AI_PROVIDER`, `AI_MODEL`, `AI_VISION_PROVIDER`, `AI_VISION_MODEL`, `E2B_TEMPLATE_*`, `DAILY_BUDGET_USD`.
Gate: full v2 e2e suite green on the new runtime against Mercury, and one smoke run on the D1 provider if it has been decided.

### Phase 1: sandbox platform (2 agents in parallel)
- **1A Platform core.** Owns `lib/sandbox/{client,policy,ownership,quota}.ts`, `app/api/sandbox/**`, `vercel.json` cron entry. Implements create, connect, heartbeat, release, kill, status, reap and webhook with full unit tests (E2B SDK mocked) and one live test file gated by `E2B_LIVE=1`.
- **1B Templates.** Owns `lib/sandbox/templates/**`, `scripts/build-templates.ts`, `lib/sandbox/browser/driver/**`. Writes both templates and the driver. Gives the owner the exact build command. After the owner builds, verifies HMR, VNC auth and driver commands live, and records timings (cold create, connect after pause).
Gate: a live script creates a Vite sandbox, edits `App.tsx`, sees HMR, pauses, resumes and kills; creates a desktop, gets a view-only stream URL, runs `bdrv goto/snapshot/click`, kills. Owner has set the E2B spend limit.

### Phase 2: features (4 agents in parallel)
- **2A Code sandbox engine.** Owns `lib/sandbox/code/**`, `lib/agents/code-agent.ts`, `components/code-agent/**` (engine picker, sandbox status, logs tab, restore), `app/api/code/**`. The existing HTML engine keeps working unchanged.
- **2B Browser agent.** Owns `lib/sandbox/browser/tools.ts`, `lib/agents/browser-agent.ts`, the snapshot spike note. Delivers the `browse` subagent tool with approval rules from section 6.4. Eval set: 15 scripted tasks (search, paginate, fill a demo form on a local test page, extract a table), success rate and median steps recorded in the report.
- **2C Computer UI.** Owns `components/computer/**`, `components/chat/composer.tsx` (Computer pill only), the empty-state chip change, header Live badge, approval card. Built against Phase 0 stub events with a mock stream, so it does not wait for 2B or 2D.
- **2D Computer use.** Owns `lib/agents/computer-agent.ts`, the `computer` tool, and Anthropic BYOK wiring in `lib/store/keys-store.ts` (extend only). Uses `E2BComputerToolset` on the shared desktop sandbox, with `confirm` routed to approvals. Disabled cleanly without a vision key.
Gate: the coordinator integrates. The e2e suite runs with the E2B and model layers mocked, and a manual live checklist (section 11) is run by the coordinator with the owner's keys.

### Phase 3: orchestration and polish (2 agents)
- **3A Orchestrator.** `lib/agents/orchestrator.ts`, routing rules, `ask_user`, budgets and continue flow, cost badge data.
- **3B Next.js engine + hardening.** `dllm-nextjs` template behind a flag, rate-limit and quota tests, reaper live test, accessibility pass on new UI (keyboard reachable take-over and approve, focus management in the side panel), docs (`docs/ARCHITECTURE.md` v3 section).
Gate: owner review, then merge to `main`.

---

## 11. Testing

- **Unit (vitest):** policy maths, HMAC tokens (tamper cases), quota decisions, webhook signature (valid, invalid, padding), stream adapter fixtures, approval classification for each rule in 6.4, driver output parsing. E2B and model SDKs are mocked. No network.
- **E2E (Playwright, existing setup):** a mock sandbox service (env `SANDBOX_MOCK=1`) returns fake URLs pointing to a local static page and a local fake VNC page, so the full UI (live card, take over, approvals, restore, Live badge) runs free and deterministic in CI.
- **Live (manual or `E2B_LIVE=1`, owner's key, never in CI by default):**
  1. Vite app built end to end from a prompt ("todo app with local storage and dark mode"): preview loads, HMR on edit, `check` passes, zip downloads.
  2. Pause by closing the tab, reopen, project resumes within 3 s.
  3. Retention: create with a 1 h retention in a test project and confirm deletion via `Sandbox.list` the next day.
  4. Browser task with an approval: a form on a local test page with a "Confirm order" button stops at the approval card.
  5. Take over and hand back during a browser run.
  6. Computer use (with a vision key): "open a spreadsheet, put 1..10 in column A, sum it".
  7. Abuse: 7 parallel creates from two owners. The global cap holds and the error message is clear.
  8. Cost ledger matches the E2B console within 5% for a 30 minute session.
- **Key leak checks:** extend the v2 checks so `E2B_API_KEY`, `SANDBOX_TOKEN_SECRET`, the VNC password and model keys never appear in client bundles, NDJSON streams (except the owner's own stream URL), logs or git history.

---

## 12. Risks and open questions

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Mercury shuts down 2026-12-28 | Everything model-driven stops | Phase 0 provider registry, D1 decided this week |
| Public URLs are reachable by anyone with the link | Someone could view a preview or (with password) a desktop | Random ids, VNC password, view-only default, kill desktops fast, no secrets in sandboxes, `autoResume: false` |
| Abuse of the owner's E2B key on a public site | Bill | D2 gate, quotas, daily budget, console spend limit |
| Sites block datacenter IPs or show CAPTCHAs | Browser tasks fail | Agent reports clearly and suggests take over. Kernel cloud browser is the escape hatch (adds a vendor). |
| Vercel request limit (300 s) vs long agent runs | Runs cut mid-task | Step checkpoints plus Continue. The sandbox keeps state between requests. |
| Hobby plan: 1 h runtime, 10 concurrent, cron daily | Limits at scale | Policy constants sized for Hobby. Pro raises them with one constants change. |
| `@e2b/claude-toolsets` is 0.0.x | API churn | Pin the exact version, wrap behind `lib/agents/computer-agent.ts` |
| Text-only snapshot misses canvas-heavy sites | Browser agent blind on some pages | Fall back to `computer` when a vision key exists; otherwise say so |
| localStorage (about 5 MB) holds the Code file mirror | Large projects fail to save | Move project files to IndexedDB in Phase 2A (already flagged in v2) |

Owner decisions needed:
- **D1:** replacement model provider and models (section 3.3). Needed before 2026-12-28 production.
- **D2:** access gate for sandbox features (section 6.2). Needed before production.
- **D3:** E2B plan (Hobby is enough to build and demo; Pro at $150/month raises concurrency to 100 and runtime to 24 h).
- **D4:** confirm the policy numbers in section 5 (idle 10 min, hard cap 45 min, retention 7 days, desktop 20 min).

---

## Appendix A: Sources

- E2B docs index and full text: https://docs.e2b.dev/llms.txt, https://docs.e2b.dev/llms-full.txt
- Use cases: https://docs.e2b.dev/use-cases/coding-agents, https://docs.e2b.dev/use-cases/computer-use, https://docs.e2b.dev/use-cases/remote-browser
- Lifecycle and persistence: https://docs.e2b.dev/sandbox, https://docs.e2b.dev/sandbox/persistence, https://docs.e2b.dev/sandbox/auto-resume, https://docs.e2b.dev/faq/sandbox-lifetime
- Billing: https://docs.e2b.dev/billing, https://docs.e2b.dev/faq/calculate-sandbox-price, https://docs.e2b.dev/faq/paused-sandboxes-concurrency
- Network: https://docs.e2b.dev/network/public-url, https://docs.e2b.dev/network/restrict-public-access, https://docs.e2b.dev/network/internet-access
- Webhooks: https://docs.e2b.dev/sandbox/lifecycle-events-webhooks
- Templates: https://docs.e2b.dev/template/quickstart, https://docs.e2b.dev/template/examples/desktop, https://docs.e2b.dev/template/examples/nextjs
- Agent integrations: https://docs.e2b.dev/agents/vercel-ai-sdk, https://docs.e2b.dev/agents/claude-toolsets, https://docs.e2b.dev/agents/deep-agents, https://docs.e2b.dev/agents/dspy
- Surf (reference computer-use app): https://github.com/e2b-dev/surf
- Mercury wind-down: https://docs.inceptionlabs.ai/support/wind-down

## Appendix B: Versions checked on 2026-12-01 (pin exact versions when installing)

| Package | Version | Notes |
| --- | --- | --- |
| `e2b` | 2.67.1 | 2.67.0+ needed for `pausedRetentionMs` and `exposeLocalhostPorts` |
| `@e2b/desktop` | 2.5.0 | Default template `desktop`. `stream.start({requireAuth})`, `getUrl({viewOnly, authKey})` |
| `@e2b/claude-toolsets` | 0.0.4 | Peer `@anthropic-ai/sdk >= 0.132.0` |
| `@e2b/ai-sdk-sandbox` | 0.3.0 | Experimental. Not on the critical path. |
| `ai` | 7.0.186 | `ToolLoopAgent`, `toolApproval`, `experimental_toolApprovalSecret`, `prepareStep`, `toolCallConcurrency`, `experimental_sandbox` |
| `@ai-sdk/openai-compatible` | 3.0.97 | Mercury until 2026-12-28 |
| `playwright-core` | 1.65.1 | For the in-sandbox driver |
| `deepagents` (JS) | 1.17.1 | Evaluated, not chosen (section 3.1) |
