# KB agent handoff log

Newest entries at the bottom. Each workstream appends: what landed (files), how it was tested
(commands + counts), contract changes, open issues for the next person.

## 2026-12-05 coordinator: Phase 0 contracts
- Fast-forwarded `claude/wizardly-planck-k1doi1` (research, report, `lib/kb` core) into `claude/hopeful-babbage-7zg7s0`.
- Contracts: `lib/ai/types.ts`, `lib/kb/contracts.ts`; `ChatMessage.kb`, `Conversation.kb` in `lib/types.ts`.
- Old v3 todo moved to `docs/v3/TODO.md`; `todo.md` now tracks the KB build.
- Workstream file ownership:
  - WS-A: `lib/ai/**`, `lib/agent/runtime.ts`, `lib/server/inception.ts`, `lib/server/kb-guard.ts`, `lib/models.ts`, `app/api/kb/**`, `.env.example`, `tests/unit/ai-*.test.ts`, `tests/unit/kb-routes.test.ts`, `scripts/live-provider-check.ts`
  - WS-B: `lib/kb/store/**`, `lib/kb/ingest/**`, `tests/unit/kb-store*.test.ts`, `tests/unit/kb-ingest*.test.ts`, `tests/fixtures/kb/**`
  - WS-C: `lib/kb/service/**`, `lib/kb/index/vectors.ts`, `lib/kb/index/outline.ts`, `lib/kb/embed/**`, `tests/unit/kb-service*.test.ts`, `tests/unit/kb-vectors.test.ts`
  - WS-D: `lib/kb/rlm/**`, `lib/kb/agent/**` (except `use-kb-agent.ts`), `lib/kb/decide/**`, `lib/kb/cite/verify.ts`, `lib/kb/cite/registry.ts`, `lib/kb/guard/**`, `lib/kb/memory/**`, `tests/unit/kb-rlm*.test.ts`, `tests/unit/kb-agent*.test.ts`, `tests/unit/kb-decide*.test.ts`, `tests/unit/kb-guard*.test.ts`
  - WS-E: `components/kb/**`, `components/chat/**`, `components/ai-elements/**`, `components/ui/**`, `lib/kb/agent/use-kb-agent.ts`, `lib/kb/ui-store.ts`, `lib/chat/use-chat-controller.ts`, `lib/store/chat-store.ts`, `tests/e2e/kb-*.spec.ts`
  - Shared, coordinator only: `package.json`/lockfile (ask the coordinator via your report for deps; install with `npm i <pkg> --save` is allowed but note it), `next.config.ts`, `lib/types.ts`, contracts, `todo.md`.
