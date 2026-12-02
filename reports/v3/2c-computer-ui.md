# v3 workstream 2C: Computer UI and chat client integration

Branch `v3-2c`, fast-forwarded to `claude/ecstatic-meitner-rsz19t` (Phase 0 contracts) before any work. The worktree had started from v2 (`1f7a82d`).

## What was built

### State: `lib/store/sandbox-store.ts` (zustand, not persisted)
- `byConversation[conversationId].{desktop,code}`: `SandboxRef` with token and `streamUrl`, held in memory only. `setRef`, `updateById`, `markEnded` (drops `streamUrl` and ends a take-over), `removeConversation`.
- Feature status cache: `refreshStatus({force})` wraps `fetchSandboxStatus()`, keeps the result for 60 s and shares one in-flight request. `invalidateStatus()`. It is fetched lazily when the Computer menu opens, so existing suites never call `/api/sandbox/status`, and it is re-fetched when the E2B key, access code or Anthropic key changes.
- `panelConversationId` (side panel), `takeover` (`connecting | active | error`, interactive URL).
- `screenshots[approvalId]`: approval screenshots stay in memory and never reach localStorage.
- Helpers: `desktopForRequest`, `runningRefs`, `liveSummary` (elapsed time plus `estimateCostUsd` with `RESOURCES`), `formatElapsed`, `formatCost`, `approvalExpiresAt` / `isApprovalExpired`. Expiry is read from the token's unsigned `exp` payload. If the payload can't be read, it falls back to first-seen + 10 min. An empty token counts as expired.

### Controller: `lib/chat/use-chat-controller.ts`
- `/api/chat` now carries `sandboxHeaders()`, `conversationId`, `sandboxes.desktop` (this conversation's live desktop only), and `resume` when it is set. `tools.browser/desktop` and `keys.anthropic` (only when Desktop is on) come from `buildToolConfig`. These fields are added only when they are true, so the v2 request shapes, and the tests that check them, are unchanged. The Computer tools apply even when the Tools master switch is off.
- `SendOptions.browser` turns Browser on for a single send (used by the empty-state chips). `SendOptions.resume` is the resume payload.
- Events:
  - `sandbox`: stores or patches the ref, resets `startedAt` when a sandbox starts again, marks killed or error as ended, and sets `message.sandboxId`.
  - `approval`: appends a `PendingApproval` with status `pending` and stores the screenshot in the sandbox store.
  - `agent`: start and end of an `AgentRunRecord`.
  - `log`: ignored in chat.
  - `finish: 'approval'`: no "empty response" error. Replies that only contain an agent run or an approval don't get one either.
  - Aborting closes any running agent runs.
- `decideApproval(messageId, approvalId, approved)`:
  - If the token has expired, it marks the card expired and shows a toast.
  - Otherwise it records the decision and clears the single-use token from the stored card.
  - It then sends "Approved: <title>" / "Declined: <title>" with `resume.approvals: [{ token, approved }]`.
- Diffusion, voice, regenerate and edit paths are untouched.
- `lib/store/chat-store.ts`: new `updateApproval` action. The v3 sanitizers were kept as they were.

### Components: `components/computer/`
- `computer-pill.tsx`
  - A `MonitorPlay` "Computer" pill next to Tools, with Browser and Desktop switches bound to `settings.tools`.
  - A 6 px primary dot shows until the menu is first opened (`localStorage["dllm-chat:seen-computer"]`, read and written in try/catch).
  - Desktop shows "Needs an Anthropic key" when there is no BYOK key and `computerUse` is false. Other unavailable states are access code, no key, budget and kill switch.
  - Items that need a fix show "Open Settings", which opens the API keys tab.
- `approval-card.tsx`
  - Exports `ApprovalCard({ approval, onDecide, disabled?, onAskAgain? })`. The extra prop is optional, so 2A's import is unaffected.
  - Built on the AI Elements `Confirmation` primitives.
  - Shows title, detail, risk badge and a screenshot thumbnail that opens in a dialog.
  - Decline and Approve are native buttons. Approve turns destructive-coloured for high-risk steps.
  - Shows the approved, declined or expired outcome. Expired cards offer "Ask again".
- `agent-run-block.tsx`: a Browser / Computer / Code run with task, status, duration and summary. A `[step-limit]` summary shows as "Paused" with a Continue button that sends "Continue".
- `live-card.tsx`
  - A 16:10 view-only thumbnail (`stream-frame.tsx`: scaled 1280x800 iframe, `pointer-events:none`, `sandbox="allow-scripts allow-same-origin"`, `referrerPolicy="no-referrer"`, `allow=""`).
  - A status line such as "Browsing booking.com · step 2". It is built from `browser_*` / `computer_*` tool events and the `browse` start URL.
  - Expand, Take over and Stop buttons. Stop calls `controller.stop()` and then `sandboxFetch('kill')`.
  - The border is `--primary` at 30%. It pulses once (1.5 s, Web Animations API) each time a step starts, and never under `prefers-reduced-motion`. `data-pulses` exposes the count for tests.
  - Ended sessions collapse to one line. Only the newest reply that used a sandbox shows the card.
- `side-panel.tsx`
  - A right-side Sheet with the large stream.
  - Take over: stops the agent's request, calls `connect` with `interactive: true`, shows "You're in control" and focuses the interactive frame.
  - Hand back: drops the interactive URL and sends "Continue". Errors offer "Try again". Stop session is also available.
  - Focus goes back to the element that opened the panel, because there is no Radix trigger.
- `live-badge.tsx`: header badge showing "Live m:ss · $x.xx" while any sandbox in this tab is running. Clicking it selects that conversation and opens its panel.
- `sandbox-keepalive.tsx`: runs `useSandboxLifecycle` for each running desktop (heartbeat while visible, beacon release on hide or close). When the server reports `paused` or `killed`, it marks the session ended and shows the server's message as a toast.
- `session.ts`:
  - Activity summary, status line, and `safeStreamUrl`, which accepts https URLs and same-origin relative URLs such as the `/sandbox-mock/...` ones `SANDBOX_MOCK` returns.
  - Session actions: `stopSession`, `takeOver`, `handBack`.
- `use-computer-status.ts`: availability rules. Desktop is available when `computerUse` is true or a BYOK Anthropic key is present.

### Changes to existing files
- Wired into `composer.tsx` (pill), `chat-header.tsx` (Live badge, Chat mode only), `chat-app.tsx` (keep-alive and side panel) and `assistant-message.tsx`. In the message the order is: live card, tool calls, agent runs, answer, approval cards.
- `empty-state.tsx`: two browser chips, each with a Globe icon and a "Browser" tag. Clicking one sends with `browser: true` for that request only.
- `settings-dialog.tsx`: a "Sandbox & computer use" section in API keys with the sandbox access code, E2B key ("billed to you") and Anthropic key. It uses the same `KeyField` masking and storage as the other keys and says the keys stay in this browser. "Remove all keys" covers the new keys too.

## Tests
- Unit: `tests/unit/sandbox-store.test.ts` has 13 tests. They cover refs, `markEnded`, `desktopForRequest`, `runningRefs`, the live summary and cost, the status cache (dedupe, TTL, force, invalidate, owner header, error path) and approval expiry (payload exp, empty token, fallback). The full unit run passes (284 tests).
- E2E: `tests/e2e/computer-ui.spec.ts` has 14 tests and they all pass on the desktop project. `/api/chat` is either the fixtures' scripted NDJSON stream or `page.route` for a one-shot body, and every `/api/sandbox/*` route and the VNC page are mocked. Covered:
  - Pill: dot, lazy status fetch, toggle persisted, keyboard toggle, no dot after reload.
  - Desktop "Needs an Anthropic key", then Settings, then a key makes it available.
  - The access-required explanation.
  - Sandbox keys stored outside the chat store and sent as `x-dllm-access` / `x-dllm-e2b-key` headers, plus `keys.anthropic` in the request.
  - Live card: status text, iframe attributes, pulse, Live badge, agent run, heartbeat body, Expand plus Escape returning focus, badge opens the panel, the next request carries `sandboxes.desktop`.
  - Stop: kill request and ended state.
  - A heartbeat reporting killed ends the session with a toast.
  - Take over: the `connect` request uses `interactive: true`, the frame is interactive and focused, and the request stops. Hand back sends "Continue".
  - No pulse under reduced motion.
  - Step-limit Continue.
  - Approve by keyboard: the second request carries `resume.approvals[0].token` and the user message, and neither the token nor the screenshot is left in localStorage.
  - Decline.
  - Expired token: the card shows expired with "Ask again" and no request is sent.
  - A browser chip turns Browser on for that one send.
- Run with `CAPTURE_SHOTS=1` to regenerate the screenshots.

### Existing suites (`ui`, `ui-misc`, `ui-sidebar`, `attachments`, `agent-tools`, non-real-API tests)
None of the failures I saw in this environment are caused by 2C. To confirm, I would need a baseline run on the integration branch with an Inception key.
- No `INCEPTION_API_KEY` is set here. `/api/title` returns 500 ("Server is missing its API key"). The console guard therefore fails every stubbed test that completes a turn with AI titles on, and the real-API tests fail too.
- `ui-sidebar` "settings survive a reload" expects `tools` without `browser:false, desktop:false`. The Phase 0 `sanitizeTools` adds those fields. The test needs updating; this predates 2C.
- `agent-tools` "toggling tools off" failed once while the server was starting, then passed on its own. Its exact `tools` assertion still holds.

## Screenshots (`reports/v3/screenshots/`)
- `composer-pill.png`
- `computer-menu.png`
- `computer-menu-needs-key.png`
- `settings-sandbox-keys.png`
- `live-session-full.png`
- `live-card-message.png`
- `side-panel.png`
- `take-over.png`
- `live-card-ended.png`
- `approval-card.png`
- `approval-expired.png`
- `agent-run-step-limit.png`
- `empty-state-chips.png`

## Deviations
- Empty state: the two browser chips were added rather than replacing two existing chips, because `ui.spec`, `ui-misc` and `ui-sidebar` (not mine) look up all four existing chips by name. To follow plan 2.4 exactly, the owner of those tests can drop two chips.
- Take-over focus goes into the interactive iframe. Escape then reaches the remote desktop rather than the sheet, which is intended. The Close and Hand back buttons stay reachable with Tab.

## Requests for other workstreams
- 1A / coordinator: the CSP needs `frame-src https://*.e2b.app` (plan 6.3). Without it, the live stream iframes are blocked in production. Same-origin mock URLs work.
- 2B: computer tools should be named `browser_*` (and `computer_*` for 2D) so the status line and step count work. Pass the page URL as the `url` argument or in the result JSON (`{"url": ...}`) to get the domain. Step-limit summaries should start with `[step-limit]`.
- Coordinator: update the `ui-sidebar` persistence expectation for the v3 tools fields, and provide an Inception key, or set `aiTitles: false`, so the stubbed suites run green.
