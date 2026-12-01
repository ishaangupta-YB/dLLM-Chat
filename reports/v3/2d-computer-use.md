# 2D: vision computer use (optional, BYOK Anthropic)

Branch `v3-2d`. Owned files: `lib/agents/computer-agent.ts`, `tests/unit/computer-agent.test.ts`, this report.

## What was built

`lib/agents/computer-agent.ts` exports:

| Export | Purpose |
| --- | --- |
| `hasVisionKey(byokKey?)` | true when server `ANTHROPIC_API_KEY` is non-blank, or the BYOK key matches `/^sk-ant-[A-Za-z0-9_-]{20,}$/` (trimmed). |
| `createComputerTool({ getDesktop, anthropicKey, model? })` | `AgentTool` named `computer`, args `{ task }`. Runs the vision loop and returns a short summary. |
| `createComputerActionTool({ getDesktop })` | `AgentTool` named `computer_action`, args = one action `{ action, text?, coordinate?, start_coordinate?, scroll_direction?, scroll_amount?, duration?, repeat? }`. Executes exactly one action. |
| `mapAnthropicError(err, key?)` | Friendly, key-free error text. |
| `DEFAULT_VISION_MODEL`, `COMPUTER_WALL_MS`, `HITL_ACTIONS`, `COMPUTER_ACTIONS`, `COMPUTER_SYSTEM_PROMPT`, `describeAction` | Constants and helpers (UI labels, tests). |

### Design
- **Toolset, own loop.** `E2BComputerToolset` (`@e2b/claude-toolsets@0.0.4`, pinned) attached to the shared desktop, driven by a hand-written loop over `client.beta.messages.create` and `toolset.toolResult(toolUse)`. The SDK tool runner was not used because it cannot stop mid-turn for our stateless approval round trip, nor enforce our step and wall-clock caps per call. The toolset still does all input validation, coordinate checks and xdotool work; results echo `toolset_name: 'computer'`.
- **Model.** `model` option, else env `AI_VISION_MODEL`, else `claude-sonnet-5-5` (the model the toolset README and docs.e2b.dev/agents/claude-toolsets document). Tool entry `computer_toolset_20260801` (GA, no beta header; `zoom` is turned off by the toolset because E2B does not implement it). `output_config.effort: 'medium'`, `max_tokens: 4096`, top-level `cache_control` (automatic prompt caching), server-side refusal fallbacks (`betas: ['server-side-fallback-2026-07-01']`, `fallbacks: 'default'`). History is append-only (assistant content passed back unchanged) so thinking blocks stay valid. A final `stop_reason: 'refusal'` returns "The vision model declined this task".
- **Budgets.** Step cap `STEPS.computer` (30) model calls, wall clock `COMPUTER_WALL_MS` = 240 s (route maxDuration 300 s), tool `timeoutMs` 255 s (the runtime default of 25 s would kill it). Summary prefixes: `[step-limit]`, `[time-limit]`, `[stopped]` (client abort). Each model call has a 60 s timeout and 1 retry.
- **Events.** `{t:'agent', name:'computer', status:'start'|'end'}` around the run (end carries the summary, max 600 chars). Each action emits `tool_start` (`name` = member, `source: 'computer'`, label like "Click at (10, 20)", args max 500 chars, typed text clipped) and `tool_end` (`'Screenshot taken'`, `'Clicked.'`, or the error). No screenshots in events, except one optional screenshot on the approval event.
- **HITL.** `type`, `key`, `hold_key` never run inside the loop. When the model requests one, actions earlier in the same turn run, then the loop stops: it takes one screenshot (attached only if the data URL is at most 200 KB; a live 1280x800 desktop PNG was 53 KB), signs `ctx.approvals.sign('computer_action', JSON.stringify({action, ...input}), request)`, emits `{t:'approval', toolName:'computer_action', ...}`, calls `ctx.pause()` and returns "Paused: waiting for the user to approve …". Risk is `high` when typed text contains a line break (it presses Enter), else `medium`. Defense in depth: the loop's toolset is created with `confirm` refusing these three members.
- **Fail closed.** Without `ctx.approvals`, HITL actions get an `is_error` tool result ("needs the user's approval… use Take over") and the loop continues; nothing is typed.
- **`computer_action`.** Creates a toolset whose `confirm` admits only the one member being executed, runs it, closes the toolset. It throws on failure (so the runtime reports `ok:false`). It also has an `approval` policy: `type`/`key`/`hold_key` return `{kind:'approve'}`, unknown actions are blocked, others run. So if a model ever calls it directly, typing still needs approval; on resume the runtime passes `skipApproval` for preApproved actions.
- **Untrusted input.** The task is wrapped in `<task>` tags; the system prompt says the task and everything on screen are untrusted, never enter credentials, payment or personal data, never buy/send/delete/confirm, and tell the user to use Take over instead.
- **Keys.** The key is only passed to the Anthropic client. `mapAnthropicError` maps 401, 403, 404, 429, 529/`overloaded_error`, 5xx, 400, timeouts and connection errors to fixed messages; unknown messages are redacted (`sk-ant-…` and the exact key) and clipped.

## Verified
- `npm run typecheck`, `npm run lint` (no new warnings), `npm test` (all suites; 20 new tests) pass on every commit.
- Unit tests with a mocked Anthropic client and toolset: final summary, request shape (model, toolset entry, system prompt), env/explicit model, step cap (exactly 30 calls, `[step-limit]`), wall-clock cap (`[time-limit]`), typing pauses with a signed `computer_action` approval (click before ran, nothing after; screenshot attached / omitted over 200 KB), fail closed without approvals, confirm hook, refusal, 401/429/529/500 mapping without the key in events or result, redaction, desktop failure, `computer_action` executes exactly one action and only confirms that member, its approval policy, unknown/failed actions throw.
- **Live E2B desktop** (`SANDBOX_KEY`, stock `desktop` template, 1280x800, metadata `{app:'dllm-chat-dev'}`, 8 min timeout, killed in `finally`; none left afterwards): through `E2BComputerToolset.toolResult` `screenshot` (PNG), `cursor_position`, `mouse_move`, `left_click`, `double_click`, `right_click`, `scroll`, `left_click_drag` succeed; `key`/`type` are refused by the loop's confirm; out-of-screen coordinates are refused by the toolset; with the `computer_action` confirm the approved `key` and `type` run and other members are refused. `toJSON()` = `{"type":"computer_toolset_20260801","configs":{"zoom":{"enabled":false}}}`.

## Not verified
- The vision loop against the real Anthropic API (no Anthropic key in this container): model id acceptance, `fallbacks: 'default'` with the toolset, prompt-caching behaviour and real step counts are untested. First live check for the coordinator: one short task with a real key, e.g. "Open the terminal and show the date" (expect a `key`/`type` approval).
- Route wiring, resume mapping and the approval card (2B / 2C).

## Requests for other workstreams
- **2B (orchestrator / route):**
  - Add `computer` only when `hasVisionKey(byok)`; pass `anthropicKey = byok || process.env.ANTHROPIC_API_KEY`, `model = process.env.AI_VISION_MODEL` (optional; the tool reads the env itself too).
  - `getDesktop` should connect the conversation's desktop or create one (emitting the `sandbox` event), and call `touch` per step if desired. The toolset needs a screen of at most 2560x1440 total pixels; 1280x800 is ideal (template `dllm-desktop` should use that resolution).
  - Always build a `computer_action` tool instance for the request so `payload.tool === 'computer_action'` maps to it on resume; `JSON.parse(payload.args)` is the args object. It does not need to be offered to the model.
  - After an approved action the orchestrator should call `computer` again with the remaining task (the summary says so).
- **Keys store / settings (coordinator or 2C):** an Anthropic BYOK field in `lib/store/keys-store.ts` and a request header (suggest `x-dllm-anthropic-key`) read by `/api/chat`; never logged. Plan 4.1 assigned this to 2D, but the file is outside 2D's owned list here.
- **2C (UI):** approval cards for `toolName: 'computer_action'`; `tool_start.source === 'computer'` marks desktop actions; risk `high` means the typed text presses Enter.
