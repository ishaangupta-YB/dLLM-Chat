# 2A: Code mode, real React apps in an E2B sandbox

Branch `v3-2a`, based on the integration branch (merged after 1A landed).

## What was built
- `lib/sandbox/code/paths.ts`: path rules for the Vite engine. It wraps `validatePath` from `lib/code-agent/files.ts`, which is unchanged. Allowed extensions: ts, tsx, js, jsx, mjs, cjs, css, html, json, md, svg, txt. It refuses node_modules, dist, build, .git, .vite, coverage and `.env*`, and refuses writes to lockfiles. Also defines `VITE_LIMITS`: 200 files, 3 MB synced, snapshot capped at 150 files / 400 KB.
- `lib/sandbox/code/shell.ts`: `shellQuote` / `shellJoin` (POSIX single quotes), and `tokenizeCommand`. The tokenizer honours quotes and rejects any unquoted shell operator (`; & | < > $ \` ( ) { } * ? [ ] ! # ~ \`), newlines and NUL. The model's command is turned into an argv and quoted again before it is run. Also `stripAnsi` and `tail`.
- `lib/sandbox/code/policy.ts`: `commandDecision`.
  - Runs without approval: `npm run <script> [-- safe args]`, `npm ls`, `npm test`, `npx vite|tsc <project args>`, and `ls|cat|head|tail|wc` on project paths, plus `pwd`.
  - Everything else needs approval at medium risk, including `node -e`. I chose to require approval for it.
  - `parsePackageSpec` accepts scoped names and an optional `@version` (exact, `^`, `~`, `x`, `latest`, `next`). It refuses git URLs, paths and tarballs.
  - Packages with 1000 or fewer weekly downloads, or whose lookup fails, need approval.
- `lib/sandbox/code/logs.ts`: `log` events are capped at LOG_EVENT_MAX_CHARS per event and LOG_EVENTS_MAX per request (shared by all tools), with a final notice when the cap is hit. Live output is buffered so short writes do not use up the budget.
- `lib/sandbox/code/tools.ts`: `createSandboxCodeTools`. Tools: read/write/edit/delete/list files, run_command (120 s), install_packages (`npm install --save --no-audit --no-fund`, 180 s, mirrors package.json afterwards), dev_logs (tail of `/home/user/.dllm/vite.log`, at most 200 lines / 8 KB), and check (`npm run check`, returns trimmed errors without ANSI codes).
  - Every call touches the sandbox first (`touch()`).
  - Writes and deletes emit `file` events.
  - Downloads are checked with `safeFetch` against api.npmjs.org, with a 4 s timeout and a cache.
  - Extra approvals I added:
    - Changing `scripts` in package.json needs approval, because `npm run` is allow-listed.
    - Deleting a config file needs approval (low risk).
- `lib/sandbox/code/sync.ts`: `syncMirrorToSandbox` runs one `sha1sum` and writes only the files that are missing or different. The browser mirror wins, which covers hand edits, version restores and Restore. `emitSourceSnapshot` runs after a create and sends the template's src/**, index.html, package.json, vite.config.ts and tsconfig*.json for paths the mirror does not have.
- `lib/sandbox/code/schema.ts` and `engine.ts`, called from `app/api/code/route.ts`. The route has one added line that forwards when `engine === 'vite'`; the HTML path is unchanged.
  - If `authorizeOptional` returns null, the response is an error event explaining how to enable sandboxes.
  - The engine connects with `connectOwned`. On a 404 it emits `sandbox killed` and creates a new sandbox (Restore). It then emits `sandbox` with the token and previewUrl, syncs files, and sends the snapshot.
  - Approvals are signed with owner, conv and sid. On resume each token is checked with `verifyApproval(..., {consume:true})` and must name a tool from this request and the current sid. The verified approvals are passed to `runAgent` as `preApproved`. The step budget is `STEPS.code`.
  - `syncOnly: true` restores files without calling the model.
  - `SandboxError`s become clean error events.
- `lib/agents/code-agent.ts`: system prompt for the Vite template (React 19, TS, Tailwind v4, verify with check + dev_logs, small files, leave config alone, short summary) and the tool factory.
- Client:
  - Engine picker: "In-browser (HTML)" is the default, "Sandbox (React + Vite)" is the other option, stored in `project.engine`. An empty project switches in place. A non-empty project gets a confirmation and then starts a new project.
  - Vite requests send `sandboxHeaders()`, `engine`, `conversationId`, `requestId`, `sandboxes.code` and `resume`.
  - `sandbox` events go to `project.sandbox` plus the workspace view state. `log` events go to `message.logs` and the Logs tab, which uses `ai-elements/terminal`. `approval` events show a card; Approve or Decline sends "Approved: <title>" or "Declined: <title>" and resumes the run.
  - `SandboxPreview`: an iframe with the required `sandbox` flags and `referrerPolicy`, and a status line (Starting / Ready / Paused · Resume / Gone · Restore). It connects when the project opens and uses `useSandboxLifecycle` for heartbeats.
  - Reload and open-in-new-tab work. Zip download works; it contains source files only. Version restore and regenerate keep the engine and the sandbox.

## Verified
- `npm run typecheck`, `npm run lint` (no errors) and `npm test` all pass: 485 tests after the merge. My unit tests are `tests/unit/sandbox-code-{pure,tools,route}.test.ts`. They cover path validation, shellQuote / tokenizer, the allow-list, package names and the download threshold, file/log events and caps, sync and snapshot, and the route schema with resume (forged tokens, wrong conversation, replay) and sandbox refs (404 Restore, quota errors).
- E2E `tests/e2e/code-sandbox.spec.ts`: 5 of 5 pass against a production build with `SANDBOX_MOCK=1 SANDBOX_OPEN=1 SANDBOX_TOKEN_SECRET=<32+ chars>`.
  - Four tests mock `/api/code`: engine picker, confirmation, an agent turn (iframe src and flags, Logs tab, approval card, resume body), and Restore.
  - One test exercises the real routes against 1A's mock: connect returns 404, then Restore through `/api/code` with `syncOnly` brings back the `/sandbox-mock/preview` iframe.
- `tests/e2e/code-agent.spec.ts` (HTML engine): all pass except "sandbox runtime is shown as coming soon", which now fails as expected (see requests). The real-model test was not run.

## Not verified
- I have not run anything against a live E2B sandbox; I did not use `SANDBOX_KEY`. Unconfirmed: template `dllm-vite-react`, HMR through the public URL, real `npm install` / `npm run check`, and the exact error types e2b throws. The "not found" detection is a regex on the error name/message.
- I have not run the model live (no Mercury key).
- I built with `next build --webpack`, because Turbopack rejects the symlinked node_modules in a worktree.

## Requests for other workstreams / coordinator
1. **Coordinator:** delete or replace the test "sandbox runtime is shown as coming soon" in `tests/e2e/code-agent.spec.ts`. The engine picker replaced that label, and `code-sandbox.spec.ts` covers the picker.
2. **2C:** once `components/computer/approval-card.tsx` is merged, change the import in `components/code-agent/code-chat.tsx` and delete `components/code-agent/approval-card-fallback.tsx`.
3. **1A:** please export a `codePreviewUrl(sandbox)` (`backend.previewUrl`) from `@/lib/sandbox/server`. For now `engine.ts` builds the URL itself: `https://getHost(5173)`, or `/sandbox-mock/preview?id=` when `isMockEnabled()`.
4. **E2E env:** the mock routes need `SANDBOX_TOKEN_SECRET` (32+ chars) under `npm run start`, because NODE_ENV=production.

## Notes and residual risks
- `vite.config.ts` and other source files are code that runs in the sandbox; only package.json `scripts` changes are gated. The sandbox's network allow-list (npm and GitHub only) is the real boundary.
- Files deleted in the browser mirror (for example by a version restore) are not deleted in the sandbox.
- `startProjectWithEngine` uses `createConversation('code')`, which reuses an existing empty conversation. A project that has files but no messages is then reused and cleared.
