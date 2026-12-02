# v3 setup: E2B sandboxes, browser use, computer use

Everything below is what the owner does once. The code needs nothing else.

## 1. Vercel environment variables (Project → Settings → Environment Variables, Production + Preview)

| Name | Value | Required |
| --- | --- | --- |
| `INCEPTION_API_KEY` | your Mercury key | yes (already set for v2) |
| `E2B_API_KEY` | your E2B key (the same value as `SANDBOX_KEY`; either name works) | yes, for sandboxes |
| `SANDBOX_TOKEN_SECRET` | 32+ random characters, e.g. output of `openssl rand -base64 48` | yes in production (sandbox routes return 503 without it) |
| `SANDBOX_ACCESS_CODE` | a code you choose; users type it once in Settings → Sandbox & computer use | optional: without it, everyone can use your E2B key within the caps (2 running per network, 1 per user per type, 6 total). Set it to restrict. `SANDBOX_OPEN=0` closes the server key entirely |
| `CRON_SECRET` | 32+ random characters | recommended (protects the daily reaper; Vercel sends it to the cron automatically) |
| `WEBHOOK_KEY` | random string; the same value goes in the E2B webhook's signature secret (step 3). `E2B_WEBHOOK_SECRET` is also accepted | optional |
| `MCP_API_KEYS` | comma-separated long random keys for `/api/mcp` (cloud browser for other agents, see [MCP.md](MCP.md)) | optional; the built-in tester key works without it |
| `MCP_DISABLE_DEFAULT_KEY` | `1` to turn off the built-in tester key | optional |
| `ANTHROPIC_API_KEY` | Anthropic key | optional, enables Desktop (vision) for everyone; users can instead add their own in Settings |

Do not set `SANDBOX_MOCK` in Vercel (it is ignored there anyway). With no access code the server key is public: keep the E2B monthly spend limit set (step 2).

Global Config (already connected as `d-llm-chat-global-config`): optional. Add an item with key `sandbox`:

```json
{ "enabled": true, "maxRunning": 6, "dailyBudgetUsd": 5, "open": false }
```

`enabled: false` turns every sandbox feature off within ~30 s, with no redeploy. Vercel injects the connection string as `EDGE_CONFIG` or `GLOBAL_CONFIG`; both are read.

Redeploy after changing env vars.

## 2. E2B console (https://e2b.dev/dashboard)

1. **Set a monthly spend limit** (Limits / Billing page). This is the only hard backstop for your bill. Your $100 credit covers roughly 750 hours of a code sandbox or 600 hours of a desktop at the template sizes below.
2. **Templates are already built** on your team with your key: `dllm-vite-react` (2 vCPU / 2 GiB), `dllm-desktop` (2 vCPU / 4 GiB), `dllm-nextjs` (2 vCPU / 4 GiB, not wired into the UI yet). Rebuild only if you change `lib/sandbox/templates/**`: `npm run templates:build`. Roll back with `npm run templates:build -- --rollback desktop <tag>`.
3. Nothing else is required in the console. Your team cannot resize sandboxes at create time, which is why sizes live in the templates.

## 3. Optional: lifecycle webhook (cost log and daily budget)

Not needed for cleanup: E2B's own timeouts and paused-retention delete everything, and running-sandbox caps are read live from E2B. The webhook only feeds the `[sandbox-cost]` log lines and the daily budget check.

Console (Webhooks → Add a webhook):

- **URL**: `https://dllmchat.vercel.app/api/sandbox/webhook` (exactly this path; any other path is a 404 and E2B retries it 3 times).
- **Events**: `KILL` and `PAUSE` are the only ones used. `ALL` works too (other events are acknowledged and ignored) but costs extra function calls.
- **Signature secret** (step 2): the exact value of `WEBHOOK_KEY` in Vercel.

Or via the API:

```bash
curl -X POST https://api.e2b.app/events/webhooks -H "X-API-Key: $E2B_API_KEY" -H "Content-Type: application/json" -d '{"name":"dllm-chat","url":"https://dllmchat.vercel.app/api/sandbox/webhook","enabled":true,"events":["sandbox.lifecycle.killed","sandbox.lifecycle.paused"],"signatureSecret":"SAME_VALUE_AS_WEBHOOK_KEY"}'
```

What the endpoint does: verifies `e2b-signature` (base64 SHA-256 of secret + raw body, constant-time compare) before parsing, rejects signature versions other than `v1`, caps the body at 64 KB, dedupes retries by event `id`, counts only events stamped with the current UTC day, and logs no sandbox ids or owner hashes (a sandbox id opens its public preview). No `WEBHOOK_KEY` means 503 and nothing is recorded.

Limitation: the daily budget total is kept in memory per server instance, so on Vercel it is approximate. The E2B console spend limit is the real cap.

## 3b. Android engine (Code mode → engine picker → Android)

- Builder: template `dllm-android-builder` (JDK 17, Android SDK 35, Gradle 8.11.1, Kotlin 2.1 + Compose starter with every dependency cached and the Gradle daemon warm; 4 vCPU / 6 GiB, about $0.30/h). Already built on your team; rebuild with `npm run templates:build -- android` after changing `lib/sandbox/templates/android/**`. Pauses after 10 minutes idle, deleted by E2B after 3 days paused. Network: Google Maven, Maven Central, Gradle and GitHub only.
- Device: E2B's stock `android-16` template (Android 16, x86_64, 720x1280, 8 vCPU / 4 GiB, about $0.47/h). Started on the first run of the app, killed after 5 minutes idle or 30 minutes per run. A small server inside it streams the screen (MJPEG, ~5 fps) and takes taps/typing; both URLs carry per-device secrets derived from `SANDBOX_TOKEN_SECRET` and go only to the owner.
- An Android session uses two sandboxes, so the per-network cap is 3 running sandboxes.
- Turns longer than ~170 s stop between steps and the browser continues them automatically (Vercel's 300 s function limit).
- Live tests (cost a few cents, need SANDBOX_KEY and SANDBOX_TOKEN_SECRET): `npx vitest run --config tests/live/vitest.live.config.ts`.

## 3c. Cloud browser MCP server

Other agents can use the browser through `/api/mcp`; see [MCP.md](MCP.md).

## 4. Try it

1. If you set `SANDBOX_ACCESS_CODE`: open the app → Settings → Sandbox & computer use → enter it. Otherwise skip this step.
2. Code mode → engine picker → Sandbox (React + Vite) → ask for an app. Preview is the live dev server.
3. Chat → Computer pill → Browser → ask "Open news.ycombinator.com and list the top 3 stories". Watch the live card; try Take over and Hand back.

## Destruction policy (what keeps the bill safe)

| | Code sandbox | Desktop (browser / computer) |
| --- | --- | --- |
| Idle timeout | 10 min, then **pause** | 5 min, then **kill** |
| Kept alive by | heartbeat every 60 s while the tab is visible | heartbeat + every agent step |
| Hard cap per run | 45 min, then pause | 20 min, then kill |
| Tab hidden 2 min or closed | pause | kill |
| Wakes from public URL traffic | never (`autoResume: false`) | n/a |
| Paused sandboxes deleted after | 7 days (E2B paused retention) | never paused |
| Per user | 1 running per kind (an older one is paused/killed first) | same |
| Global | 6 running at once (`maxRunning`) | shared |
| Create rate | 3 per 10 min per user | shared |
| Backstop | daily reaper cron (`/api/sandbox/reap`, 04:00 UTC) + E2B spend limit | same |

Worst case with everything abused: 6 sandboxes running at once, about $0.13 to $0.17 per hour each, about $1 per hour total, stopped by the spend limit.

## Known limits

- Mercury's API stops serving on 2026-12-28. Everything model-driven stops then unless the provider is changed (all calls go through `lib/server/inception.ts`).
- Browser success rates with Mercury in the loop were not measured (no Mercury key in the build environment). The browser tools passed 15/15 scripted tasks live.
- Vision computer use was not run against a real Anthropic key.
- VNC authentication uses at most 8 password characters (protocol limit). Stream URLs are only sent to the owner and desktops die within 20 minutes.
- Anyone with a sandbox's public preview URL can view that preview (the id is 20 random characters). Never put secrets in a sandbox.
