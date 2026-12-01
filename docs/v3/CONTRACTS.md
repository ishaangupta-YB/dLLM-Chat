# v3 contracts (Phase 0, frozen)

Branch: `claude/ecstatic-meitner-rsz19t` is the integration branch (the session may only push there).
Workstreams commit on local branches `v3-<id>` in their own worktree; the coordinator merges.

## Decisions that differ from plan.md (owner chose to stay on Mercury)
- **No AI SDK migration.** `lib/agent/runtime.ts` already handles Mercury's quirks (index-0 parallel calls,
  `finish_reason: "stop"` on tool calls, diffusion). Porting adds risk and no value while Mercury is the only
  provider. Instead the runtime got the three things the plan needed from AI SDK:
  - `AgentTool.approval(args)` → `null | {kind:'approve', request} | {kind:'block', message}`, enforced in code.
  - Signed, stateless approvals: `lib/agent/approval.ts` (`signApproval`/`verifyApproval`), `RunAgentOptions.approvals`
    and `RunAgentOptions.preApproved` (resume). Without `approvals` any approval-requiring tool is refused.
  - `RunAgentOptions.prepareMessages` (prepareStep) and `ToolContext.pause()`.
  - Subagents: `lib/agent/subagent.ts` `runSubAgent()` (fresh context in, summary out, emits `agent` start/end).
- **Vision computer use** stays optional: only when an Anthropic key is present (server `ANTHROPIC_API_KEY` or BYOK).
  Mercury drives browser use (text accessibility snapshots). Desktop "Take over" works without any vision model.
- **Secrets:** one root `SANDBOX_TOKEN_SECRET` (32+ chars), purpose subkeys in `lib/server/secrets.ts`.
- **E2B key env:** `E2B_API_KEY`, falling back to `SANDBOX_KEY`.
- **Global Config** (`@vercel/global-config`, env `GLOBAL_CONFIG` or `EDGE_CONFIG`): read-only runtime overrides, item
  `sandbox` = `{ enabled?: boolean, maxRunning?: number, dailyBudgetUsd?: number, open?: boolean }`. Kill switch
  without a redeploy. Not used for counters (writes are slow and need a Vercel API token).

## Server API (import only from `@/lib/sandbox/server`)
See `lib/sandbox/server.ts` for exact signatures: `authorize`, `authorizeOptional`, `SandboxError`, `createSandbox`,
`createDesktop`, `connectOwned`, `connectDesktop`, `desktopStreamUrl`, `heartbeatOwned`, `releaseOwned`, `touch`,
`signSandboxToken`, `verifySandboxToken`. Policy numbers: `lib/sandbox/policy.ts`. Shared types and zod body
schemas: `lib/sandbox/types.ts`.

Create options always applied by `createSandbox` (code / desktop):
`timeoutMs = idleMs`, `lifecycle = { onTimeout, autoResume: false, pausedRetentionMs }` (desktop: `onTimeout:'kill'`,
no retention), `metadata = { app:'dllm-chat', owner: ownerHash, kind, conv, v:'1' }`, `idempotencyKey = requestId`,
`network.allowPublicTraffic = true` (iframe cannot send the access header), code: `allowOut` npm/GitHub hosts +
`denyOut ['0.0.0.0/0']`; desktop: internet allowed.

## Routes (`app/api/sandbox/*/route.ts`, POST, JSON, `no-store`)
| Route | Body | Response |
| --- | --- | --- |
| `status` | `{}` | `SandboxFeatureStatus` (works without access; never errors on missing key) |
| `create` | `CreateBodySchema` | `SandboxInfoResponse` |
| `connect` | `ConnectBodySchema` | `SandboxInfoResponse` (desktop: `streamUrl`, interactive if asked) |
| `heartbeat` | `RefBodySchema` | `{ status, expiresAt?, message? }` |
| `release` | `ReleaseBodySchema` | `{ ok: true }` (also accepts `text/plain` body from `sendBeacon`; headers carried in body field `auth` since beacons cannot set headers: `{..., auth: { owner, access?, e2bKey? }}`) |
| `kill` | `RefBodySchema` | `{ ok: true }` |
| `reap` | GET, `Authorization: Bearer ${CRON_SECRET}` | `{ paused, killed, scanned }` |
| `webhook` | raw E2B event, header `e2b-signature` | `{ ok: true }` |
Errors use `jsonError` shape. Ownership failures are 404.

Client headers (browser → server): `x-dllm-owner` (owner id, `localStorage["dllm-chat:owner"]`, nanoid 32),
`x-dllm-access` (access code, keys store), `x-dllm-e2b-key` (BYOK E2B key, keys store). Client helper:
`lib/sandbox/client-api.ts` (workstream 2C) exposes `sandboxHeaders()`, `sandboxFetch(path, body)`.

## Protocol (`lib/chat/protocol.ts`)
New events: `sandbox`, `approval`, `agent`, `log` (see file). Resume: the next `/api/chat` or `/api/code` request
carries `resume: { approvals: [{ token: string, approved: boolean }] }` (max 4) and `sandboxes?: { desktop?: {id, token}, code?: {id, token} }`.
The route verifies each token with `verifyApproval(token, {owner: ownerHash, conv: conversationId}, {consume:true})`,
maps `payload.tool` to the tool instance built for this request, and passes `preApproved` to `runAgent`.
The client shows the user's choice as a normal user message ("Approved: <title>" / "Declined: <title>").

## In-sandbox browser driver (`bdrv`, workstream 1B; used by 2B)
Invocation: `commands.run("bdrv " + base64url(JSON.stringify(cmd)), { timeoutMs })`. Never interpolate model text
into a shell string. Output: one JSON line on stdout, exit code 0 even on failure.
Commands (`cmd.cmd`): `goto {url}`, `snapshot {}`, `click {ref}`, `type {ref, text, submit?}`, `select {ref, value}`,
`scroll {direction:'up'|'down'}`, `back {}`, `tabs {}`, `tab {index}`, `text {}`, `screenshot {}` (JPEG base64,
<= 150 KB, for approval cards), `inspect {ref}`, `press {key}`.
Result: `{ ok: true, url, title, ...cmdSpecific }` or `{ ok: false, error }`. `snapshot` → `{ snapshot: string,
refs: number, truncated: boolean }`, lines like `- button "Search" [ref=e12]`. `inspect` →
`{ role, name, tag, inputType?, autocomplete?, sensitive: boolean, isSubmit: boolean, formHasPassword: boolean,
formHasPayment: boolean, text, href?, domain }`. URL policy inside the driver: only http/https; block `file:`,
`chrome:`, `javascript:`, `data:`, `about:` (except about:blank), and private/link-local hosts.
Chrome runs with `--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222`; the driver connects over CDP
with `playwright-core` `chromium.connectOverCDP('http://127.0.0.1:9222')`.
