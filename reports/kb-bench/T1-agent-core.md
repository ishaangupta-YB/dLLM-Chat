# T1: agent core (compaction, HiTL #3/#4, cross-tab lock)

Branch `worktree-agent-ad9b9117944f2af84`. It was fast-forwarded to 3c5a711; the worktree had started one commit behind, at bc6ea02.

## What changed

| File | Change |
|---|---|
| `lib/kb/rlm/ledger.ts` | `extend(kind, factor, {dryRun})` for turns, subcalls, egress, wallclock and tokens. depth and decisions are fixed. `maxTokens` is mutable. `pause()`/`resume()` (nested) take approval waits out of `elapsedMs`. |
| `lib/kb/guard/pii.ts` | `PiiRedactor(true \| false \| {types})`. New: `redactedTypes`/`keptTypes`, `addTypes()`, `scan(text, only?)` (returns distinct counts per category, never values), `PII_TYPES`, `PII_LABELS`, `describePiiCounts()`. `enabled` is now a getter. |
| `lib/kb/privacy/consent.ts` (new) | `consentGateway(inner, {runId, redactor, ask, egressMode, maxSnippetChars})`, plus `clipDocSegments` and `longestDocSegment`. |
| `lib/kb/rlm/gateway.ts` | `redactingGateway` checks `redactor.enabled` on each call, because categories can be added mid-run. |
| `lib/kb/rlm/compact.ts` (new) | Pure compaction helpers: `historyChars`, `findCut`, `buildSummary`, `definitionOf`, `transcriptOf`, `summaryDocChars`, `COMPACT_SYSTEM`/`compactPrompt`, `COMPACTION_DEFAULTS`. |
| `lib/kb/rlm/orchestrator.ts` | Root compaction before each step. Turn records (code, output, error, docs, new vars). Over-budget extension at the turn cap and at `ledger.reason()`. New deps `compaction` and `requestBudget`. Exports `EXTENDABLE_BUDGETS`. |
| `lib/kb/agent/machine.ts` | New extras: `compaction`, `snippetConsentChars`, `budgetExtension`, `lockWaitMs`; `redactPii` also accepts `{types}`. Consent gateway is the innermost wrapper. `requestBudget()` raises over-budget approvals. Approvals pause the ledger and the hard wall-clock timer, which is re-armed after them and after a time extension. Lock wait: `waitForLock()` plus `notify()`, which reaches the UI but is not logged. |
| `components/kb/kb-approval.tsx` | Sensitive egress: "Keep on this device" / "Send for this question". Over budget: "Answer with what was found" / "Continue". "Redact and send" and "Allow for this chat" were removed: the agent treats declining as "redact", and there is no per-chat scope. |
| `tests/unit/kb-agent-hitl.test.ts` (new) | 21 scripted-model scenarios on the real QuickJS VM and library. |
| `tests/unit/kb-rlm-compact.test.ts` (new) | 16 unit tests. |

## Design decisions

### Compaction
- **Trigger and defaults:** compaction runs before each root step when `historyChars > maxChars`. Defaults are 96,000 chars (~24k tokens) and `keepTurns` 3. `compaction: false` turns it off.
- **Message layout:** `[system, opening, A*, S, …last N turns]`.
  - `A*` is a short assistant marker that keeps user/assistant roles alternating.
  - `S` is the summary.
  - The cut always lands on an assistant message, so safe-mode tool results stay with their call.
- **Prefix stability:**
  - The system prompt and the opening never change.
  - A later compaction replaces the same contiguous block `[A*, S, …]`, so the summary sits right after the fixed prefix.
- **Summary content:**
  - The task.
  - Live variables, from `vm.vars()`, each with the turn and statement that defined it. The description comes from the model's own code, not from value previews, so no document text leaks through it.
  - Issued citation tokens with their quotes.
  - What compacted turns ran and printed. This part is bounded to about 4k chars, and the newest turns get the room.
  - Deduplicated errors, including syntax errors and submit rejections.
  - The evidence count.
- **Egress:** document text in the summary is wrapped as an untrusted `<doc>`, so the meter counts it, and it is reserved in the egress ledger. If it would not fit, the summary is rebuilt without document text (tokens and code only).
- **Determinism:** the summary is built from run state only, with no clock and no model call. A resumed run therefore rebuilds the same wire and hits the step cache; a test checks this.
- **Trace:** each compaction emits a `span` (kind `phase`) labelled "Compacted earlier turns", with detail of the form `turns a–b summarized · 98k → 31k characters (~8k tokens)`.
- **Model-written summary:** `summarizer: 'model'` asks the sub-model for the findings part, through an `llm` item with id `compact`. The call is cached by content hash, reserves one sub-call plus egress, and falls back to the deterministic findings on any failure.
- **Scope:** only the root agent compacts. Sub-agents are capped at 6 turns.

### Over-budget approval (HiTL #4)
- **Which budgets:** turns, sub-calls, egress, wall clock and tokens. Decisions and depth are never extended.
- **When it asks:** only at the root, at most once per kind per question, and only when `approve` exists. The request has `kind: 'over-budget'`, id `<runId>:over-budget:<kind>`, a title per kind, a detail like "Turn limit reached (2 of 2 turns). Continue with up to 3 turns (1 more)?", and `estimate` filled for sub-calls, egress chars or seconds.
- **Factor:** default 1.5×, set with `budgetExtension` and clamped to 1.1–3; 0 means never ask. The new limit is at least `(factor−1)` of the old one beyond what is already used.
- **Approved:** the ledger is extended, the trip is cleared, and a note is appended to the next observation: "the turn limit is now 3 turns…".
- **Denied or no approver:** unchanged behaviour (grace call, `partial` with `stoppedBy`).
- **Mid-cell trips:** a budget that trips inside a cell still returns `Failed` to that call. The question is asked at the next turn boundary, after which the model can retry; a test covers this.
- **Approval waits:** time spent answering any approval (clarify, deep scan, …) no longer counts against the wall-clock budget or the hard timer. This is a small behaviour change; before, a slow click could hit the 1.5× hard abort.

### Sensitive-egress approval (HiTL #3)
- **Placement:** the consent gateway is the innermost wrapper (`meter(redacting(consent(gateway)))`), so it sees payloads after the configured redaction.
- **Personal data:** if a payload still holds PII in a category the redactor keeps, the agent asks once per question. The request has id `<runId>:sensitive-egress:pii` and a detail like "contains 1 phone number…", with counts only and never the values.
  - Approved: sent as is for the rest of the question.
  - Declined ("redact", "denied") or no approver: those categories are added to the redactor. Values become placeholders and are restored locally, as before.
- **Longer passages (opt-in):** with `snippetConsentChars: N` in `snippets` mode, a `<doc>` segment longer than N triggers one request, id `<runId>:sensitive-egress:passages`.
  - Declined: such segments are cut to N, head and tail kept.
  - Default off: turning it on by default would prompt on most `kb.read` calls and change recorded eval wires.
- **Defaults:**
  - With redaction of every category (the default), nothing changes: no prompt, identical payloads.
  - `redactPii: false` now leads to a prompt, or to redaction when there is no approver. Nothing in the repo uses `false`.
- **Determinism:** decisions go through `machine.approve()`, which caches them by id, so resume is deterministic. Concurrent gate calls share one pending question.

### Cross-tab lock
- **Wait:** the run first tries `ifAvailable`. If another tab holds `kb-run:<runId>`, it waits with `locks.request(name, {signal})` for up to `lockWaitMs` (default 60 s).
- **Visible state:** a span `<runId>:lock` "Waiting for another tab to finish this question" goes running → done. It goes to the UI through `notify()` and is deliberately not logged, so resume replay is not disturbed. `run_start` then resets the view.
- **Stop button:** ends the wait with `finish {partial, user-abort}` and no error.
- **Timeout:** falls back to the old error ("This run is already active in another tab.").

## Contract changes
None. `KbApprovalRequest.kind` already had `'over-budget'` and `'sensitive-egress'` (hyphenated), and all new options are `KbRunExtras` or orchestrator-dep fields. Two notes for the coordinator:
- `KbBudgets` objects are now mutated in place when an extension is approved, as the deep-scan downgrade already did.
- `PiiRedactor.enabled` is now a getter.

## Tests
- `npx tsc --noEmit -p .`: clean.
- `npx eslint` on all changed files: clean.
- `npx vitest run tests/unit/kb-*`: 25 files, 349 passed, 2 skipped. Two runs under memory pressure from other sessions timed out in `kb-rlm-vm` (OOM test) and `kb-vectors` (recall); both files pass when rerun alone (20/20). The VM timeout also happened at baseline, before my changes.
- Full `npx vitest run --maxWorkers=2`: 68 files, **1070 passed, 2 skipped**.
- New tests: 21 in `kb-agent-hitl` and 16 in `kb-rlm-compact`.
  - **Compaction:** prefix stable, summary content, valid citation afterwards, nothing below threshold, off switch, deterministic resume, model notes.
  - **Over budget:** approve, deny, no approver, sub-calls with a retry, once per kind, egress, decisions not extendable.
  - **Sensitive egress:** default never asks; approve / deny / redact; no approver; opt-in passage clipping.
  - **Lock (fake `navigator.locks`):** free, wait then run (span not in the run log), timeout, stop while waiting.
- **e2e: not run (blocked).** Turbopack rejects the worktree's `node_modules` symlink ("Could not find the Next.js package … files outside of the workspace root are not compiled"), so the dev server serves nothing and every KB spec fails before reaching the app, the stubbed ones included. The only UI change is the button labels in `kb-approval.tsx`. The deep-scan flow that `kb-ui.spec.ts` clicks ("Run deep scan") is unchanged. No spec references the removed buttons.

## Open issues
- Rerun the KB e2e specs after merging in the main checkout.
- Over-budget prompts are asked at turn boundaries, not inside the cell where the budget tripped.
- The egress meter counts payloads before redaction and clipping, so with passage clipping on it overcounts. This is conservative, consistent with the existing note.
- "Allow for this chat" (a per-chat sensitive-egress consent) is not implemented; the UI no longer offers it.
- The over-budget turn extension's note is appended after a footer that already says "No turns left after this." The note comes last and wins, but the wording could be smoothed in `prompts.ts` (coordinator file; untouched).
- No files owned by the coordinator were edited: `prompts.ts`, `decide/**`, `cite/verify.ts`, `service/**`, `index/**` and `lib/ai/**` are all untouched. HANDOFF/todo entries are left to the coordinator.
