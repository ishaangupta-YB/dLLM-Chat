# Workstream 1A: sandbox platform core

Branch `v3-1a` (from `claude/ecstatic-meitner-rsz19t` @ 6099e41). Every commit passes typecheck, lint (0 errors) and unit tests (333).

## What was built
- `lib/sandbox/server.ts`: the real implementation of every frozen signature (`authorize`, `authorizeOptional`, `SandboxError`, `createSandbox`, `createDesktop`, `connectOwned`, `connectDesktop`, `desktopStreamUrl`, `heartbeatOwned`, `releaseOwned`, `touch`, `signSandboxToken`, `verifySandboxToken`). Also adds `connectRef`, `reapSandboxes`, `countRunning` and `HARD_CAP_MESSAGE`.
- `ownership.ts`: `ownerHash`, HMAC tokens (timing-safe, with a length check), `tokenKind`, derived VNC passwords, idempotency key.
- `access.ts`: the gate. Order: guard, root secret (production), owner, BYOK, server key, access code, kill switch, budget. Exposes `checkAccess(input, {skipLimits})` for release and kill (the kill switch and budget never block those) and `safeEqual`.
- `config.ts`: Global Config item `sandbox` (zod), memoized for 30 s. It never throws.
- `ledger.ts`: daily UTC total from webhook events, deduplicated by event id, plus `verifyE2bSignature`.
- `quota.ts`: per-owner create bucket, `planCapacity` (global cap, same-kind replacement, retry reuse), `reapDecision`, backend selection.
- `client.ts`: `SandboxBackend` over `e2b` and `@e2b/desktop`, our own noVNC stream start, error redaction. `mock.ts`: in-memory backend plus canned `bdrv` responses.
- Routes `app/api/sandbox/{status,create,connect,heartbeat,release,kill,reap,webhook}`. Each uses runtime nodejs, force-dynamic, `no-store`, a body size cap and the zod schemas.
- Mock pages `/sandbox-mock/{preview,vnc}`. They return 404 unless mock mode is on.
- `vercel.json` adds a daily reap cron (04:00 UTC). The CSP gets `frame-src 'self' https://*.e2b.app`. `/sandbox-mock/*` is excluded from the global headers, like `preview-frame`.
- `scripts/live-sandbox-check.ts`.

## Deviations from the spec (on purpose)
1. **Idempotency key:** the SDK accepts only `[a-z0-9-]{1,255}`, so the key is `${ownerHash}-${sha256(kind:requestId)[:24]}` instead of `owner:requestId`. Retries are also recognised statelessly through a metadata field `rq` (same hash). Retrying with the same requestId returns the same running sandbox without spending a create token. The fallback desktop template uses `<key>-fb`, because E2B returns 409 when a key is reused with a different body (seen live).
2. **No `cpuCount`/`memoryMB` at create:** E2B answered `400: Resizable templates are not enabled for your team` for both `base` and `desktop`, even with matching values. Resources must come from the template build (1B). The stock `desktop` template runs at **8 vCPU / 8 GiB**, which costs 4x.
3. **Desktop stream does not use `stream.start({requireAuth:true})`.** The SDK keeps the password only in process memory. Verified live: after `Desktop.connect`, `getAuthKey()` and `getUrl()` both throw, so another serverless instance could never rebuild the URL. In the SDK, `view_only` is also only a noVNC client hint. Instead, `ensureStream` writes an x11vnc `-passwdfile`: one full-control password, then `__BEGIN_VIEWONLY__`, then one view-only password. Both are 8 alphanumeric characters, HMAC-derived from the root secret and the sandbox id. x11vnc listens with `-localhost`, and noVNC listens on 6080. The view URL carries the view-only password and the interactive URL the full one. If anything other than our x11vnc is running, it is killed first.
4. **Mock gate:** `SANDBOX_MOCK=1 && VERCEL !== '1'`. It is not tied to NODE_ENV, because the e2e suite runs `next start`, which is production. In mock mode no E2B key or root secret is needed. The access gate still applies, so e2e should set `SANDBOX_MOCK=1 SANDBOX_OPEN=1`.
5. **The global cap applies to the server key only.** A BYOK key bills its owner. The per-owner bucket applies to everyone.

## Live measurements (2026-12-01, owner key, every sandbox killed, 0 left)
The script ran twice. `dllm-vite-react` and `dllm-desktop` did not exist yet, so it used `base` and `desktop`.

| Check | Result |
| --- | --- |
| code create (base) | 545-894 ms |
| heartbeat (getInfo + setTimeout) | 152 ms |
| pause | 414 ms (3.9 s in an earlier probe) |
| resume via `Sandbox.connect` | 188-677 ms |
| kill | ~90 ms |
| `startedAt` after resume | **resets** to the resume time, so the hard cap is per run |
| `setTimeout` | sets the end time to now + ms (it can shorten) |
| pause twice | returns false (idempotent); pause or getInfo on a missing id raises `SandboxNotFoundError`; kill of a missing id returns false |
| code egress | registry.npmjs.org 200, example.com blocked |
| lifecycle stored | `{onTimeout:'pause', autoResume:false, pausedRetentionMs}` |
| desktop create (stock `desktop`) | 3.4-3.9 s |
| desktop with `exposeLocalhostPorts:false` | works (envd 0.12.1). noVNC on 6080 reachable (200). Port 5900 through the proxy gives 502 |
| stream start | 1.7 s |
| VNC auth over wss websockify | full password ok, view password ok, wrong password failed |
| stream after a fresh `Desktop.connect` | still running (ours) |
| missing template error | `SandboxError 404: template 'x' not found`. While a build is in progress: `404: tag 'default' does not exist for template ...`. Both now trigger the desktop fallback |

**Live route smoke** (`next dev --webpack` with the real key, `E2B_TEMPLATE_VITE=base`, `SANDBOX_OPEN=1`):
- status enabled.
- code create 381 ms (2.4 s cold). A retry returned the same id.
- heartbeat returned ready. A foreign owner got 404.
- Beacon release (text/plain, auth in the body) paused the sandbox. Connect resumed it in 419-578 ms. Kill returned ok, and the next heartbeat said killed.
- desktop create fell back to stock `desktop`. The view-only stream URL returned 200.
- Interactive connect took 745 ms and gave a URL without `view_only` on the same host, which returned 200. Kill worked.

Turbopack dev fails in this worktree because `node_modules` is a symlink; `--webpack` works.

## Not verified live
- **Whether x11vnc actually blocks input on the view-only password.** Authentication with it succeeds, but I did not observe input being refused.
- The real `dllm-vite-react` preview and HMR (template not built yet).
- The webhook against real E2B deliveries. It is unit-tested against the documented payload and signature.
- The reaper and cron on Vercel. They are unit-tested.
- Global Config on Vercel. It is unit-tested with a mocked `get`.

## Open issues
- The ledger and create bucket are per instance, in memory, and lost on cold start (by design: there is no database). The E2B console spend limit is the real backstop.
- `status` does not report the client's BYOK Anthropic key. `computerUse` reflects the server `ANTHROPIC_API_KEY` only, and the client must OR in its own key.
- The VNC password is in the stream URL query string (as in the SDK). It is returned only to the owner.

## Requests for other workstreams
- **1B (templates):**
  - Build `dllm-desktop` with 2 vCPU / 4 GiB. Create-time resources are refused, and the stock template is 8/8.
  - Keep noVNC at `/opt/noVNC` (`utils/novnc_proxy`), with `x11vnc`, `netstat` and `pgrep` available.
  - Do **not** start x11vnc in the start command (ours replaces any other, but the work is wasted).
  - Use envd >= 0.12.0, which `exposeLocalhostPorts:false` needs.
  - The mock `bdrv screenshot` returns `{ data: <jpeg base64>, mime: 'image/jpeg' }`. Please use the same field name or tell 2B and me.
- **2A/2B/2D:** use `connectOwned`/`connectDesktop` with the token. `connectRef` returns a full `SandboxRef` if useful. `touch(sandbox, kind)` after each agent step.
- **2C:** the release/kill routes ignore the kill switch and budget. `heartbeat` may return `{status:'paused'|'killed', message}` with the hard-cap text to show as a toast. In mock mode `previewUrl`/`streamUrl` are relative (`/sandbox-mock/...`).
- **Coordinator / e2e:** run with `SANDBOX_MOCK=1 SANDBOX_OPEN=1`.
- **Owner env:** `E2B_API_KEY` (or `SANDBOX_KEY`), `SANDBOX_TOKEN_SECRET` (32+ chars, required in production), `SANDBOX_ACCESS_CODE` or `SANDBOX_OPEN=1`, `CRON_SECRET`, optionally `E2B_WEBHOOK_SECRET` (register the webhook at `/api/sandbox/webhook` for killed and paused events), and optionally `GLOBAL_CONFIG` with an item `sandbox`.
