# dLLM Chat

A fast chat app for Inception Labs' **Mercury** diffusion language models, built with Next.js 16, React 19, Tailwind v4, shadcn/ui and shadcn **AI Elements**.

> **Note:** Inception's docs say the Mercury API stops serving requests after **December 28, 2026**
> ([wind-down notice](https://docs.inceptionlabs.ai/support/wind-down)). All upstream calls go
> through one module (`lib/server/inception.ts`), so pointing the app at another
> OpenAI-compatible provider only means changing that module and `lib/models.ts`.

## Demo Video
https://github.com/user-attachments/assets/646b2b61-3ae7-42d8-91bd-28699df7b674

## Features

- **Mercury 3** (newest, 1M context) plus Mercury 2.5 and Mercury 2, with selectable reasoning effort (`instant`, `low`, `medium`, `high`).
- **Streaming and Diffusion modes.** Streaming appends text as it arrives. Diffusion shows each denoising frame of the answer as it settles into place, paced so the effect stays visible (also between agent tool steps).
- **Agent tools.** Web search with numbered citations and a sources list (Tavily with your own key, or a free search fallback), page reading, calculator and time, all shown as live tool cards.
- **MCP connectors.** Free remote MCP servers (DeepWiki, Context7, Exa, Microsoft Learn, Hugging Face, AWS Knowledge, Cloudflare and Astro docs) can be switched on or off, and you can add your own server URL (with SSRF protection and a "test connection" tool list).
- **Cookbook agents.** Presets built from the Inception cookbooks: Research (search agent), Clinic support (customer support agent with demo data) and SQL analyst (natural-language SQL over a sample database).
- **Coding agent mode.** A Chat | Code switch opens a Lovable-style builder: chat on the left, live preview and code on the right, file tree, editor with autocomplete, device widths, console, version history and zip download. Previews run in an isolated sandbox. The **Sandbox (React + Vite)** engine runs real TypeScript/React projects in an E2B microVM with a live HMR preview, `npm install`, type checks and dev-server logs.
- **Browser use (v3).** Turn on Computer → Browser in the composer and the agent drives a real Chromium in an E2B desktop sandbox, reading pages as text accessibility snapshots (works with Mercury). Watch it live in the message, take over, hand back, stop. Risky clicks (pay, buy, delete, send, confirm order), new domains and form submits with password or payment fields stop for your approval; typing into password or card fields is blocked.
- **Computer use (v3, optional).** Full desktop control with screenshots when an Anthropic key is present (server `ANTHROPIC_API_KEY` or your own in Settings). Typing and key presses always need approval.
- **Knowledge base agent.** Upload PDFs (scanned pages are OCR'd in the browser with OCRia-nano-1), Word, PowerPoint, Excel/CSV, HTML, Markdown and text into collections, then scope a chat to them. Documents, indexes (BM25 + local embeddings) and the agent's code sandbox (QuickJS-WASM) stay in the browser; the server only relays model calls. Answers carry citation chips that open the exact span in a document viewer; claims are checked against their quotes and the agent abstains when the documents do not say. Per-collection egress modes (local only, snippets, deep scan with consent), a budget meter, evidence ledger and run inspector. Design: [`reports/Browser knowledge base agent.md`](reports/Browser%20knowledge%20base%20agent.md).
- **Two model providers.** Mercury (Inception) is primary; Cloudflare Workers AI is the optional second provider and failover target.
- **File attachments.** Attach text, code, CSV, JSON, PDF or DOCX files (drag and drop, paste or picker). Text is extracted in the browser because Mercury 3 is text-only.
- **Editable code canvas with FIM autocomplete** on every code block in chat (Mercury Edit, fill-in-the-middle).
- **Voice mode.** Hands-free voice chat with browser speech, or ElevenLabs speech-to-text and text-to-speech with your own key (Realtime Voice Assistant cookbook).
- **AI chat titles.** After the first reply a second, structured-output call names the chat, and the sidebar updates live.
- **Conversation history** grouped by date with search, rename, pin, delete and JSON export/import, saved in `localStorage` after every message.
- **Bring your own keys.** Third-party keys (Tavily, ElevenLabs) are stored only in your browser and never saved on the server.
- **Security.** The Inception key is server-only. API routes enforce same-origin requests, validate input, cap sizes and rate-limit. Strict CSP, sandboxed previews, untrusted tool output is labelled as data.

## Getting started

```bash
npm install
```

```bash
cp .env.example .env.local   # then set INCEPTION_API_KEY
```

```bash
npm run dev
```

Open http://localhost:3000.

### Environment variables

| Name | Required | Purpose |
| --- | --- | --- |
| `INCEPTION_API_KEY` | yes (or `DLLM_API_KEY`) | Inception API key. Server only. |
| `MERCURY_VOICE_MODEL` | no | Enterprise Mercury Voice model id for voice turns. Defaults to `mercury-3` + `realtime`. |
| `ALLOWED_ORIGINS` | no | Extra origins allowed to call `/api/*` (comma separated). Same-origin is always allowed. |
| `INCEPTION_BASE_URL` | no | Override `https://api.inceptionlabs.ai/v1`. |
| `E2B_API_KEY` | for sandboxes (or `SANDBOX_KEY`) | E2B key for Code sandboxes, browser and computer use. Server only. Users can also bring their own in Settings. |
| `SANDBOX_TOKEN_SECRET` | for sandboxes in production | 32+ random characters. Root secret for sandbox ownership tokens, signed approvals and VNC passwords. Changing it invalidates live sessions. |
| `SANDBOX_ACCESS_CODE` | no | When set, users must enter this code in Settings to use the server's E2B key. Unset: open to everyone within the caps (2 running per network, 1 per user per type, 6 total). |
| `SANDBOX_OPEN` | no | `1` opens the server key even when an access code is set; `0` closes it entirely. |
| `CRON_SECRET` | recommended | Protects `/api/sandbox/reap` (Vercel sends it automatically to the daily cron). |
| `MCP_API_KEYS` | no | Comma-separated API keys for the cloud browser MCP server at `/api/mcp` ([docs/v3/MCP.md](docs/v3/MCP.md)). |
| `MCP_DISABLE_DEFAULT_KEY` | no | `1` turns off the built-in tester key for `/api/mcp`. |
| `MCP_ALLOWED_ORIGINS` | no | Extra browser origins allowed to call `/api/mcp`. |
| `WEBHOOK_KEY` | no (or `E2B_WEBHOOK_SECRET`) | Signature secret of the E2B lifecycle webhook at `/api/sandbox/webhook` (cost log and daily budget). |
| `GLOBAL_CONFIG` / `EDGE_CONFIG` | no | Vercel Global Config connection string. Item `sandbox` = `{ "enabled": true, "maxRunning": 6, "dailyBudgetUsd": 5, "open": false }` overrides policy without a redeploy (`enabled:false` is a kill switch). |
| `ANTHROPIC_API_KEY` | no | Enables vision computer use for everyone. `AI_VISION_MODEL` overrides the model. |
| `E2B_TEMPLATE_VITE` / `E2B_TEMPLATE_DESKTOP` | no | Template names (default `dllm-vite-react` / `dllm-desktop`). |
| `MODEL_PROVIDER` / `FALLBACK_PROVIDER` | no | `mercury` (default) or `cloudflare`. The fallback is tried only before any output was streamed. |
| `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` | for Cloudflare | Workers AI account and token. Server only. `CLOUDFLARE_MODEL` / `CLOUDFLARE_DECISION_MODEL` / `CLOUDFLARE_BASE_URL` override the defaults. |
| `NEXT_PUBLIC_KB_MODEL_BASE` | no | Self-hosted root for KB model files (a folder per Hugging Face repo id). Default: Hugging Face. |
| `NEXT_PUBLIC_KB_OCR_BASE` / `NEXT_PUBLIC_KB_OCR_SCRIPTS` / `NEXT_PUBLIC_KB_OCR_LAYOUT` | no | OCR model folder, scripts (`latin,cjk,rtl,world`) and LayoutNet tables (`1`). |
| `NEXT_PUBLIC_KB_ORT_WASM_BASE` | no | onnxruntime-web files. Default: same-origin `/ort/` (copied from `node_modules` by `scripts/copy-ort.mjs` on install, dev and build). |
| `NEXT_PUBLIC_KB_EMBED` | no | `auto` (WebGPU, else WASM), `webgpu`, `wasm` or `off` (keyword search only). |

Sandbox setup, policy and costs: [docs/v3/SETUP.md](docs/v3/SETUP.md).

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Dev server |
| `npm run build` / `npm start` | Production build / server |
| `npm test` | Unit tests (vitest) |
| `npm run test:e2e` | End-to-end tests (Playwright) |
| `npm run typecheck` | TypeScript |
| `npm run eval -- --set tests/eval/sets/smoke.json --mode live` | Knowledge-base eval against a running server (`--mode record\|replay\|live`, `--model`, `--effort`, `--profile`) |
| `npm run eval:replay` | KB smoke eval from recordings, offline (CI gate) |
| `npm run templates:build` | Build the E2B templates (needs `E2B_API_KEY`/`SANDBOX_KEY`; `-- vite\|desktop\|nextjs`, `-- --rollback <name> <tag>`) |

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). The API research behind the implementation is in
[`reports/Inception Mercury API implementation spec.md`](reports/Inception%20Mercury%20API%20implementation%20spec.md).
