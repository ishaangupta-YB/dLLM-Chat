# v3 todo (sandboxes, browser use, computer use)

Source of truth: `plan.md` + `docs/v3/CONTRACTS.md` (contracts win where they differ: owner chose Mercury).
Handoffs between workstreams: `docs/v3/HANDOFF.md`. Reports: `reports/v3/<workstream>.md`.

## Phase 0 contracts (coordinator) - done
- [x] Branch check: `claude/ecstatic-meitner-rsz19t` (integration branch)
- [x] E2B key verified live (`SANDBOX_KEY`); default `desktop` template probed: Ubuntu 22.04, google-chrome, no node, 8 vCPU / 8 GiB by default
- [x] `lib/sandbox/policy.ts`, `lib/sandbox/types.ts`, `lib/sandbox/server.ts` (signatures), `lib/sandbox/client-api.ts`, `lib/sandbox/use-sandbox-lifecycle.ts`
- [x] Protocol events `sandbox`, `approval`, `agent`, `log`; v3 types in `lib/types.ts`; keys store fields `e2b`, `sandboxAccess`, `anthropic`
- [x] Runtime: approval policy hook, signed approvals (`lib/agent/approval.ts`), resume (`preApproved`), `pause()`, `prepareMessages`, `runSubAgent`
- [x] One root secret: `lib/server/secrets.ts`

## Phase 1/2 workstreams (parallel, own files only)
- [x] 1A platform core (merged): `lib/sandbox/{client,ownership,access,quota,config,ledger}.ts`, `lib/sandbox/server.ts` impl, `app/api/sandbox/**`, `vercel.json` cron, CSP `frame-src`, unit tests, `scripts/live-sandbox-check.ts`
- [x] 1B templates + driver (merged; templates built live): `lib/sandbox/templates/**`, `scripts/build-templates.ts`, `lib/sandbox/browser/driver/**`; build `dllm-vite-react` + `dllm-desktop` (+ `dllm-nextjs`) live; verify HMR via public URL and `bdrv` live
- [x] 2A code sandbox engine (merged): `lib/sandbox/code/**`, `/api/code` vite engine, `components/code-agent/**`, `lib/code-agent/{use-code-agent,workspace-store}.ts`
- [x] 2B browser agent + orchestrator (merged; 15/15 live tool eval): `lib/sandbox/browser/tools.ts`, `lib/agents/{browser-agent,orchestrator}.ts`, `/api/chat` integration (browse, ask_user, resume, sandboxes), `lib/agent/schema.ts`, eval tasks
- [x] 2C computer UI (merged): `components/computer/**`, composer pill, empty-state chips, header Live badge, approval card, live card + side panel + take over, `lib/store/sandbox-store.ts`, controller + chat-store handling of v3 events, settings fields
- [x] 2D vision computer use (merged; not run against a real Anthropic key): `lib/agents/computer-agent.ts` (`@e2b/claude-toolsets`, BYOK Anthropic), disabled without a key

## Phase 3 integration (coordinator)
- [x] Merge workstreams, full typecheck/lint/unit (643 tests), e2e with `SANDBOX_MOCK=1` (all v3 specs green; v2 failures reproduce on the v2 baseline: no Mercury key here)
- [x] Live E2B checks: templates, HMR, pause/resume, VNC auth, browser tools 15/15 (model-in-the-loop items need a Mercury/Anthropic key: open)
- [x] Security review (tokens, 404s, reaper/webhook auth, mock gating, key leaks in bundle), docs (README env, ARCHITECTURE v3)
- [x] Owner setup guide: docs/v3/SETUP.md

## Open (needs keys or owner)
- [ ] Live model-in-the-loop runs (Mercury key), vision run (Anthropic key)
- [ ] Confirm view-only VNC password rejects input
- [ ] Next.js engine in the UI (template built, not wired)
- [ ] Code-mode project files to IndexedDB (localStorage ~5 MB limit)
