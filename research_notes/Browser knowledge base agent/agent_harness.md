# Agent harness design for the in-browser KB chat agent (AI SDK 7, Workflow SDK, eve, SWR)

Scope note: sources were fetched on 2026-12-05 as Markdown (`<page>.md`) from ai-sdk.dev, eve.dev, workflow-sdk.dev (full-docs `llms.txt`) and swr.vercel.app (`llms.txt`). Exported names were checked against the published `ai@7.1.1` tarball (`npm view ai version` gives 7.1.1; the app pins `^7.0.181`). Local code was read but not changed.

**Local baseline (read-only inspection):**
- The app does **not** use AI SDK Core at runtime. `ai` is imported only for UI types (`ToolUIPart`, `UIMessage`, `FileUIPart`) in `components/ai-elements/*`.
- `lib/agent/runtime.ts` is a hand-written loop over Mercury's OpenAI-compatible `/chat/completions`, using SSE plus `inceptionFetch`. It already has:
  - `maxSteps` (default 6; the last step is forced to answer without tools)
  - per-tool `timeoutMs` (default 25 s)
  - an `AbortSignal`
  - `deadline` (epoch ms: no new step after it, and the run finishes with reason `"continue"`)
  - `prepareMessages(messages, step)`, which plays the role of `prepareStep`
  - `MAX_TOOL_RESULT_CHARS = 12_000`
  - `preApproved` actions
- `lib/agent/approval.ts` signs approvals statelessly with HMAC. The payload binds tool, args, owner and conversation, with `APPROVAL_TTL_MS = 10 min`, a nonce, and a best-effort replay set held per instance.
- `lib/agent/subagent.ts` runs a fresh-context child loop and passes only a summary back up.
- `swr` is **not** a dependency. `zustand ^5.0.11` is.
- I found no Inception/Mercury provider in the ai-sdk.dev docs index. Using AI SDK Core would mean `@ai-sdk/openai-compatible` (npm latest is 3.0.100) or keeping the custom runtime. This is unverified for Mercury's diffusion-specific fields such as diffusing frames and `reasoning_effort`.

---

## 1. AI SDK 7 "harnesses": what they are and whether they fit a browser-tool agent

### Takeaway
Harnesses (`@ai-sdk/harness`, `HarnessAgent`) wrap existing third-party agent runtimes such as Claude Code, Codex, Pi and Cursor. Those runtimes run in a sandbox or host process and own their own sessions, history, compaction and permissions. Harnesses are experimental and designed for coding agents. They do not fit a Mercury-driven KB agent whose tools run in the browser, so **skip them**. Two ideas are worth borrowing: settings that are fixed for a whole turn via `prepareCall`, and an explicit session lifecycle (`detach`/`stop`/`hasUnfinishedTurn`).

### Cited Findings
- A harness is "a complete agent runtime, such as Claude Code, Codex, or Pi". It owns workspace access, built-in coding tools, native session state, compaction, permission flows and runtime-specific configuration. The harness abstraction is separate from the provider/model abstraction. — [AI SDK Harnesses overview](https://ai-sdk.dev/docs/ai-sdk-harnesses/overview)
- "Harness packages are **experimental**. Expect breaking changes between releases." — [overview](https://ai-sdk.dev/docs/ai-sdk-harnesses/overview)
- The docs say to use a harness for coding agents in a sandboxed workspace, runtimes with their own built-in tools and permissions, and multi-turn sessions where the runtime owns history. They say to "use providers and models when you want direct control over the model call, the tool loop, model settings, structured output, or a custom agent architecture." — [overview](https://ai-sdk.dev/docs/ai-sdk-harnesses/overview)
- The four pieces are `HarnessAgent`, a harness adapter (e.g. `@ai-sdk/harness-claude-code`), a sandbox provider and a session. `generate()` returns `GenerateTextResult` and `stream()` returns `StreamTextResult`, so either can be passed to `toUIMessageStream` and `useChat`. — [overview](https://ai-sdk.dev/docs/ai-sdk-harnesses/overview)
- Adapters: Claude Code, Cline, Codex, Cursor, Deep Agents, fx, GitHub Copilot, Grok Build, OpenCode, Pi. Amp, Goose and Mastra are listed as coming soon. Runtime locations are "Sandbox bridge", "Host process" or "Sandbox via ACP". **No adapter has history access.** — [Harness adapters](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-adapters)
- Install and use: `pnpm add @ai-sdk/harness @ai-sdk/harness-claude-code @ai-sdk/sandbox-vercel`, then `new HarnessAgent({ harness, model, instructions, tools, output, callOptionsSchema, prepareCall, runtimeContext, onStart, onStepStart, onLanguageModelCallStart/End, onToolExecutionStart/End, onStepEnd, onEnd })`, then `agent.createSession({ sandboxSession })`. — [HarnessAgent](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-agent)
- The session owns native history. When given `messages`, `HarnessAgent` takes only the latest user message. A trailing tool message carrying an approval or client tool result continues the unfinished turn. — [HarnessAgent](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-agent)
- Session lifecycle methods:
  - `session.destroy()`
  - `session.detach()` parks the runtime and returns resume state
  - `session.stop()`
  - `session.suspendTurn()`
  - `session.hasUnfinishedTurn()`
  - `continueStream()` / `continueGenerate()`
  - `readHistory({ since })` throws `HarnessCapabilityUnsupportedError` or `HarnessHistoryUnavailableError`

  — [HarnessAgent](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-agent)
- `prepareCall` runs once per new prompt. "Its settings are then fixed for that whole turn. If the turn pauses for a tool result, approval, stop condition, or process handoff, its continuation reuses the same settings and does not call `prepareCall` again." — [HarnessAgent](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-agent)
- `HarnessAgent` `stopWhen` "has no default". Harness client-side tools and tool approvals exist, and you continue with `continueStream()`. — [HarnessAgent](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-agent), [Harness tools](https://ai-sdk.dev/docs/ai-sdk-harnesses/tools)

### Inferences
- A harness needs an external agent runtime plus a sandbox (Vercel sandbox, or just-bash for host runtimes). None of the adapters drive Mercury. The KB agent's value comes from a custom RLM loop with browser-executed tools, which is exactly the case the docs send to "providers and models". **Do not adopt.**
- Two ideas to borrow:
  1. Freeze per-turn settings (model, reasoning effort, active tools, budgets) at turn start, and reuse them unchanged when the turn resumes after a client tool result or approval.
  2. Keep a `hasUnfinishedTurn` flag in the checkpoint, so a new user prompt cannot be accepted while a turn waits for a client tool result.

### Gaps
- I did not read the Pi and Cline provider pages. I assume no harness can target an arbitrary OpenAI-compatible model like Mercury, based on the adapter list, but this is not confirmed.

---

## 2. AI SDK 7 agent APIs: ToolLoopAgent, loop control, approvals, client tools, persistence, errors

### Takeaway
AI SDK 7 renamed and extended several core pieces. Most of the mechanisms the KB agent needs exist as first-class options; the table and findings below list them. If the team stays on the custom runtime, these names and semantics are the reference design to mirror.

**Renames and additions in AI SDK 7:**

| AI SDK 5/6 | AI SDK 7 | Status |
| --- | --- | --- |
| `stepCountIs` | `isStepCount` | old name still exported |
| `needsApproval` on a tool | `toolApproval` on the agent or call, with four statuses | `needsApproval` deprecated |
| `onStepFinish` / `onFinish` | `onStepEnd` / `onEnd` | old names are deprecated aliases |
| `experimental_repairToolCall` | `repairToolCall` | old name deprecated |
| `addToolResult` | `addToolOutput` | renamed |

New in AI SDK 7:
- `stoppedBy`
- structured `timeout`
- `streamRetries`
- `toolCallConcurrency`
- `runtimeContext` / `toolsContext`
- experimental steering and queueing
- HMAC-signed approvals via `experimental_toolApprovalSecret`

### Cited Findings

**Loop termination and stop conditions**
- The loop continues until one of these happens:
  - the finish reason is not tool-calls
  - a called tool has no `execute`
  - a tool call needs approval
  - a stop condition is met

  A waiting steering or queued message keeps it going. — [Loop control](https://ai-sdk.dev/docs/agents/loop-control)
- `result.stoppedBy` is one of `'model' | 'stop-condition' | 'tool-without-execute' | 'approval'`. It appears on `generateText`/`streamText` results, `onEnd` and the final `finish` part. `finishReason` describes only the last model call. "`WorkflowAgent` and `HarnessAgent` do not report it yet." — [Loop control](https://ai-sdk.dev/docs/agents/loop-control)
- `ToolLoopAgent` defaults to `stopWhen: isStepCount(20)` and logs a warning when this default limit cuts a loop short. `WorkflowAgent.stream()` has **no** default step limit. — [Loop control](https://ai-sdk.dev/docs/agents/loop-control)
- Built-in conditions are `isStepCount(n)`, `hasToolCall(...names)` and `isLoopFinished()` (never triggers). An array of conditions means stop on any. A custom condition has the type `StopCondition<TOOLS> = ({ steps }) => boolean`. The docs give a budget example that sums `step.usage.inputTokens/outputTokens`. — [Loop control](https://ai-sdk.dev/docs/agents/loop-control)
- In `ai@7.1.1` typings, `isStepCount`, `hasToolCall`, `isLoopFinished` and `pruneMessages` are exported. `stepCountIs` still appears once, as a legacy name. — npm `ai@7.1.1` `dist/index-*.d.ts` (local inspection)

**`prepareStep`**
- `prepareStep({ model, stepNumber, steps, messages, initialMessages, responseMessages, experimental_steeringMessages })` may return any of:
  - `model`
  - `activeTools`
  - `toolChoice` (`'required'` or `{ type: 'tool', toolName }`)
  - `messages`
  - per-step `maxOutputTokens`, `temperature`, `topP`, `topK`, `presencePenalty`, `frequencyPenalty`, `stopSequences`, `seed`, `reasoning`
  - `runtimeContext` / `toolsContext`
  - `experimental_sandbox`

  — [Loop control](https://ai-sdk.dev/docs/agents/loop-control), [ToolLoopAgent reference](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent)
- A `messages` array returned from `prepareStep` "becomes the base for later steps". `pruneMessages({ messages, reasoning: 'all', toolCalls: 'before-last-3-messages', emptyMessages: 'remove' })` is the built-in compaction helper. — [Loop control](https://ai-sdk.dev/docs/agents/loop-control)

**Steering and queueing (experimental)**
- `const steering = experimental_createSteering()`, passed as `experimental_steering`.
- `steering.steer(text, { id, interrupt })` adds a message at the next step boundary. `interrupt: true` cancels a model call that has produced no output yet. "Running tools are never interrupted."
- `steering.queue(text)` waits until the current task's final answer.
- Outcomes are `delivered` or not delivered with a reason: `finished`, `removed-by-prepare-step`, `stop-condition`, `waiting-for-tool-results`, `aborted`, `error`.
- An `id` makes retries idempotent.
- Interrupts are not counted by `isStepCount` and are left out of `totalUsage`. The docs advise limiting interrupts and setting a `timeout`.

— [Loop control](https://ai-sdk.dev/docs/agents/loop-control)

**Call options: timeouts, retries, concurrency, context**
- `timeout`: `number | { totalMs, stepMs, firstChunkMs, chunkMs }`.
  - `stepMs` covers "model generation, retries, and local tool execution".
  - `firstChunkMs` and `chunkMs` are enforced only by `stream()`. They exclude retry backoff and local tool execution, and tool results do not reset them.
- `maxRetries` defaults to 2. `abortSignal` can be used alongside `timeout`.

— [ToolLoopAgent reference](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent)
- `streamText` internals also accept:
  - `streamRetries?: number` ("@default 0 (stream retry behavior disabled when omitted)")
  - `toolCallConcurrency?: number`
  - `toolOrder`
  - `repairToolCall`
  - `experimental_refineToolInput`
  - `experimental_toolCallers`

  — npm `ai@7.1.1` type declarations (local inspection)
- Callbacks:
  - `onStepEnd`
  - `onStepError` (when a provider throw fails a step before it produces a result)
  - `onError` ("Aborts and timeouts are not reported")
  - `onToolExecutionStart` / `onToolExecutionEnd` (`toolOutput.type` is `'tool-result' | 'tool-error'`)
  - `onEnd`
  - `onAbort` for streams

  `onStepFinish` and `onFinish` are deprecated aliases. — [ToolLoopAgent reference](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent)
- `runtimeContext` is shared state passed to `prepareStep`, callbacks and approval functions. `toolsContext` is a per-tool context map, required when a tool defines `contextSchema`. Both are excluded from telemetry unless allowlisted via `telemetry.includeRuntimeContext` / `includeToolsContext`. — [ToolLoopAgent reference](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent)

**Tool approvals**
- The `toolApproval` statuses are:
  - `'not-applicable'` (default)
  - `'approved'`
  - `'denied'`
  - `'user-approval'`
  - object forms `{ type, reason }`

  The setting is a per-tool map, a per-tool function `(input, { toolCallId, messages, toolContext, runtimeContext })`, or a `GenericToolApprovalFunction({ toolCall, tools, toolsContext, messages, runtimeContext })`. It can be returned from `prepareCall`, and it "takes precedence over a tool's `needsApproval` default". — [Tool approvals](https://ai-sdk.dev/docs/agents/tool-approvals), [ToolLoopAgent reference](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent)
- `needsApproval` "property on tools is deprecated". — [Chatbot tool usage](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage)
- In the UI, approval parts have `state: 'approval-requested'`, and the client answers with `addToolApprovalResponse({ id, approved, reason })`. That call is only for manual approvals. — [Tool approvals](https://ai-sdk.dev/docs/agents/tool-approvals)
- With `experimental_toolApprovalSecret`, the server HMAC-signs approval requests. The signature binds tool name, tool call ID and input, and is verified on replay (fail-closed). Automatic denials are not signed, and the secret never reaches the client. Approvals rebuilt from history are re-validated against the schema and policy. — [Tool approvals](https://ai-sdk.dev/docs/agents/tool-approvals)
- The approval error types include `InvalidToolApprovalError`, `InvalidToolApprovalSignatureError` and `ToolCallNotFoundForApprovalError`. — [AI SDK errors index](https://ai-sdk.dev/llms.txt)

**Client-side tools in `useChat`**
- Client tools have no `execute` and are handled in `useChat({ onToolCall({ toolCall }) { if (toolCall.dynamic) return; ... addToolOutput({ tool, toolCallId, output }) } })`. Call `addToolOutput` "without `await` to avoid potential deadlocks". For errors, use `addToolOutput({ state: 'output-error', errorText })`. — [Chatbot tool usage](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage)
- `sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithToolCalls` resubmits automatically once every tool result is present. Tool part states include `input-streaming`, `input-available`, `approval-requested`, `approval-responded`, `output-available` and `output-error`. — [Chatbot tool usage](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage)

**Message persistence and resumable streams**
- Persistence:
  - validate incoming messages with `validateUIMessages` / `safeValidateUIMessages` before `convertToModelMessages`
  - pass `originalMessages` to `toUIMessageStreamResponse`
  - get stable message IDs from `generateMessageId: createIdGenerator(...)`

  — [Message persistence](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-message-persistence)
- Resumable streams:
  - `useChat({ resume: true })` reconnects on mount
  - the server exposes a POST endpoint to create a stream and a GET endpoint to resume it
  - `consumeSseStream` gives access to the outgoing stream
  - "client-side aborts are treated as disconnects", so abort and resume conflict (there is a troubleshooting page for this)

  — [Resume streams](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams)

**Tool errors and repair**
- `NoSuchToolError` and `InvalidToolInputError` are thrown or emitted as `error` parts. Errors thrown by a tool's `execute` become `tool-error` content parts, "to enable automated LLM roundtrips".
- `repairToolCall: async ({ toolCall, tools, inputSchema, error }) => ...` can repair a bad call. A failure inside it raises `ToolCallRepairError`.
- Other error types include `RetryError`, `APICallError` and `ToolChoiceViolationError`.

— [Tools and tool calling](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling), [errors index](https://ai-sdk.dev/llms.txt)

**Durability**
- Durable execution (Azure Durable Task's `attachDurability(agent)` or `WorkflowAgent` inside `'use workflow'`) checkpoints model and tool results. It is "not an exactly-once guarantee".
- The guidance:
  - make external mutations idempotent (Durable Task supplies `options.durable.idempotencyKey`)
  - keep replay code deterministic
  - persist chat ID, message list and transport cursor together
  - a partial assistant message "must keep its identity so resumed chunks extend it"
  - authorize every boundary
  - test interruption

  — [Durability](https://ai-sdk.dev/docs/agents/durability)

**Memory**
- There are three approaches: provider-defined tools (the Anthropic memory tool), memory providers (Letta, Mem0, Supermemory, Hindsight, MongoDB, Redis), and a custom tool, which can expose structured actions (`view/create/update/search`) or be bash-backed.
- For production, "hook-driven" memory (persisting each turn via `prepareCall` + `onEnd`) is recommended over tool-driven memory.

— [Agents: Memory](https://ai-sdk.dev/docs/agents/memory)

### Inferences
- **Adopt the semantics, whether or not the SDK is adopted:**
  - a `stoppedBy` enum on every run
  - multiple stop conditions OR-ed together (step, token and cost budget, `hasToolCall('final_answer')`)
  - `prepareStep`-style phase gating with `activeTools` and `toolChoice`
  - the four-way approval status
  - per-call `{ totalMs, stepMs, firstChunkMs, chunkMs }` timeouts
  - tool errors returned to the model as data rather than thrown
  - `repairToolCall` (one cheap Mercury call with the schema and error), capped at one attempt per step
- **Client-side KB tools map onto "tool without execute".**
  1. The server loop stops with `stoppedBy: 'tool-without-execute'`.
  2. The browser runs the tool against IndexedDB/OPFS and calls `addToolOutput`.
  3. `sendAutomaticallyWhen` resubmits.

  Each KB tool call therefore costs one HTTP round trip and one fresh server request. Server state between requests is either rebuilt from messages (as in `useChat`) or must be checkpointed. This is a natural fit for an IndexedDB-checkpointed, client-driven loop.
- **Approval hardening.** The app's existing `approval.ts` HMAC design matches `experimental_toolApprovalSecret` semantics, and is stronger in one respect: it has a TTL and nonce. Keep it.
- **Resumable streams versus Stop.** `useChat({ resume: true })` conflicts with abort-on-stop. In a browser-driven loop, resuming from an IndexedDB checkpoint (re-issue the next step) is simpler than server-side resumable streams, which need Redis or similar.

### Gaps
- I did not verify whether `@ai-sdk/openai-compatible` passes Mercury's `reasoning_effort` and diffusion-frame streaming through. The custom runtime already handles both.
- I did not read the `subagents`, `workflows` (patterns) and `configuring-call-options` pages in full. The `callOptionsSchema` / `prepareCall` pattern is confirmed via the HarnessAgent and tool-approvals pages.

---

## 3. AI SDK chat platforms page

### Takeaway
"Chat platforms" means Chat SDK (`chat`, `@chat-adapter/*`). It connects agents to Slack, Teams, Discord, WhatsApp and similar apps through webhook adapters and a Redis state adapter. Nothing applies to an in-browser KB agent. **Skip.**

### Cited Findings
- Chat SDK "is a TypeScript SDK for building bots that run on Slack, Microsoft Teams, Google Chat, Discord, Telegram, GitHub, Linear, WhatsApp, and more". `thread.post()` accepts an agent's `fullStream`. `toAiMessages` and `createChatTools` come from `chat/ai`. The example setup is `pnpm add ai chat @chat-adapter/slack @chat-adapter/state-redis`. — [Chat platforms](https://ai-sdk.dev/docs/agents/chat-platforms)

### Inferences
- The only transferable idea is a per-thread lock in the state adapter, so two turns never run at once in one chat. The KB agent should enforce the same thing with a per-chat mutex, using the Web Locks API or a BroadcastChannel across tabs.

### Gaps
- None relevant.

---

## 4. Workflow SDK (workflow-sdk.dev): principles for a browser-run, IndexedDB-checkpointed loop

### Takeaway
The Workflow SDK is a server-side durable-functions framework. It needs `'use workflow'`/`'use step'` directives, a World (Local, Postgres or Vercel), event-sourced replay, and `FatalError`/`RetryableError`. Its runtime cannot run in the browser and the docs show no browser support. The `/docs/advanced` page covers dynamic workflows and the QuickJS runtime, both irrelevant here. Its *principles* do transfer:

- step = checkpoint boundary
- a deterministic orchestrator that replays recorded results
- a stable `stepId` as idempotency key
- a split between fatal and retryable errors, with `retryAfter`
- hooks keyed by tool call ID for HiTL
- run-level idempotency via a deterministic token

### Cited Findings
- Workflow functions (`"use workflow"`) orchestrate and must be deterministic. Their code "gets re-run multiple times during its lifecycle", using the event log to resume, and `Math.random` and `Date` are fixed during replay. Step functions (`"use step"`) have full runtime access, retry automatically, and have their results persisted. "By default, steps have a maximum of 3 retry attempts." Parameters pass by value. — [Workflows and Steps](https://workflow-sdk.dev/llms.txt) (section "Workflows and Steps")
- `throw new FatalError(message)` marks a step as permanently failed with no retry. `FatalError.is(value)` is preferred over `instanceof`. — [FatalError](https://workflow-sdk.dev/docs/api-reference/workflow/fatal-error)
- `throw new RetryableError(msg, { retryAfter: "5m" | ms })` retries after a delay. A plain `Error` also retries, but without `retryAfter`. Backoff curves come from `retryAfter` computed using `getStepMetadata().attempt`, and `stepFn.maxRetries = N` caps attempts. — [RetryableError](https://workflow-sdk.dev/docs/api-reference/workflow/retryable-error), [Workflow SDK llms.txt migration tables](https://workflow-sdk.dev/llms.txt)
- "Every step invocation has a stable `stepId` that stays the same across retries. Use it as the idempotency key." For run idempotency, `start(fn, args, { hook: { token: \`order:${id}\` } })` makes a duplicate throw `HookConflictError` with `conflictingRunId`. — [Idempotency](https://workflow-sdk.dev/docs/foundations/idempotency)
- HiTL: `defineHook({ schema })` creates a hook instance "using the tool call ID as the token". "The workflow pauses at `await hook` - no compute resources are consumed while waiting." `createWebhook` lets you send approval links. — [Human-in-the-Loop](https://workflow-sdk.dev/docs/ai/human-in-the-loop)
- The Advanced section covers features "for cases that workflows compiled into your build do not cover, such as orchestration whose shape is only known after you deploy". It includes the QuickJS runtime (`WORKFLOW_VM=quickjs`) for snapshotting long agent runs. — [Advanced](https://workflow-sdk.dev/docs/advanced)
- A model step with `maxRetries = 0` "waits until its start is recorded before it runs". — [Workflow SDK llms.txt](https://workflow-sdk.dev/llms.txt)
- The AI SDK's `WorkflowAgent` runs inside `'use workflow'`, supports `experimental_toolApprovalSecret`, has no default step limit in `stream()`, and does not yet report `stoppedBy`. — [Durability](https://ai-sdk.dev/docs/agents/durability), [Loop control](https://ai-sdk.dev/docs/agents/loop-control)

### Inferences
- **Server-side only (skip for the KB loop):**
  - Worlds, queues and event-log replay
  - `start()` and hooks/webhooks as HTTP resumption
  - `sleep`
  - QuickJS snapshots
  - `WorkflowAgent`

  The KB documents and tools live in the browser, and a server-side durable run cannot call them except by parking on a hook while the browser posts results. That is heavy infrastructure for a single-user, browser-resident loop, and the app is deliberately DB-less: `approval.ts` says "there is no DB by design".
- **Port to the browser loop:**
  1. Treat each plan/act/observe/decide transition as a "step" and append its result to an IndexedDB event log (`{runId, seq, kind, input, output, at}`) **before** acting on it.
  2. On reload, rebuild state by replaying the log instead of re-executing work. This is the deterministic-orchestrator rule.
  3. Key every tool call by `stepId = hash(runId, seq, toolName, canonicalArgs)` and cache results under it, so a retry or replay of a read-only KB tool is free and side-effecting tools (e.g. "send snippets to server") are never duplicated.
  4. Split errors into a `Fatal` class (schema violation after repair, user denied, doc missing, budget exhausted: never retry) and a `Retryable` class (429, 5xx, network, Mercury timeout), where `Retryable` carries an optional `retryAfterMs` taken from the `Retry-After` header.
  5. Key approvals and HiTL by tool call ID, like hook tokens, so approving after a reload reattaches to the exact pending call.
  6. Get run idempotency from a deterministic `runId = chatId + userMessageId`, so double-submit or a second tab cannot start a second run. Pair this with Web Locks.

### Gaps
- I did not fetch the "Errors & Retries" foundations page directly. Default backoff timing between retries is not confirmed beyond "3 retry attempts" and `retryAfter`.
- No source says whether Workflow SDK can run in a browser or service worker. It is treated as server-only based on the Node/World architecture.

---

## 5. eve (eve.dev) context control: model and application to the RLM root context and per-chat memory

### Takeaway
eve is an open-source, filesystem-first framework for durable backend agents, built on the AI SDK. Its context-control rule is "put information in the narrowest surface that needs it". The layers are:

- system instructions: short and always on
- user-role instructions: in history
- skills: description only until loaded
- tools and results
- workspace files: inspected through tools, never pasted
- subagents: separate context, reply only
- dynamic values: per-session resolution
- memory: a recalled slot placed before the turn input, outside history

Compaction runs at a threshold of the context window (default 0.9), keeps a recent tail verbatim with tool results truncated, and leaves memory and system instructions untouched. This maps almost one-to-one onto an RLM root agent whose KB is in browser "workspace" storage.

### Cited Findings
- eve "is a filesystem-first, Apache-2.0 framework for building durable backend AI agents". It is built on the AI SDK (`defineTool` has the same shape as `tool()`, and `defineAgent` takes an AI SDK model). It offers channels, durable runs, HiTL, provider fallback, per-user memory, MCP and subagents. — [eve llms.txt](https://eve.dev/llms.txt), [AI SDK: eve](https://ai-sdk.dev/docs/agents/eve)
- The recommended layout table has these rows:
  - permanent rules go in system-role instructions, "on every model call"
  - application or retrieved context goes in user-role instructions, as "a message in conversation history"
  - a procedure goes in a skill: "its description until the model loads the full skill"
  - files go in the sandbox workspace: "a workspace hint, then files and command output the model requests through tools"
  - a specialist goes in a subagent: "the child's reply as the tool result"
  - memory becomes "user-role messages labeled with their memory slot, placed before the turn input"

  — [Context Control](https://eve.dev/docs/concepts/context-control)
- "Do not paste a file tree or large working dataset into the prompt." Deferred skills are not named in context until the model searches for them. `defineDynamic` is evaluated before each model call, and `ctx.memo(key, fn)` caches its fetches. — [Context Control](https://eve.dev/docs/concepts/context-control)
- Compaction:
  - triggers when history plus the compaction prompt reaches `compaction.threshold`, which defaults to `0.9` of the window
  - measures against "the provider's last reported input token count, plus an estimate for new messages"
  - summarizes older turns into a checkpoint that separates completed progress and decisions from remaining work, and keeps constraints and references
  - passes a later compaction the previous summary in full and replaces it
  - keeps recent messages verbatim, "up to 20,000 tokens or half the threshold, whichever is smaller", with tool results shortened to 2,000 characters
  - fails with `COMPACTION_FAILED` if instructions, tools and memory alone don't fit
  - `clear()` drops history but keeps identity, tools, state and limits

  — [Default Harness](https://eve.dev/docs/concepts/default-harness)
- "Compaction reserves space for those instructions and tools and reduces only conversation history … Recalled memory stays outside history too … Compaction doesn't summarize it." — [Context Control](https://eve.dev/docs/concepts/context-control)
- Memory slots:
  - `defineMemory({ provider, scope, description, namespace, supersede })`
  - per turn, the slot does recall, then exposes `<slot>__<tool>` tools, then captures at `turn.completed`
  - "Recalled content enters the conversation as user messages labeled with the slot, never as system instructions"
  - scope is resolved from trusted session data

  — [eve Memory](https://eve.dev/docs/memory)
- The `fileMemory()` provider keeps "a bounded, model-maintained document per scope with save and remove tools". Limits: an entry is at most 2,048 bytes, the stored document at most 65,536 bytes, and the recalled message is capped by `maxCharacters` (default `4_000`). A save over the limit is rejected, and the model is told to remove outdated entries. — [eve File Memory](https://eve.dev/docs/memory/file)

### Inferences
- **RLM root context recipe:**

  | Surface | What goes there |
  | --- | --- |
  | System instructions | Fixed and short: role, citation rules, budget rules, tool protocol |
  | Workspace (never in the prompt) | The KB itself; the root sees only a "KB manifest" hint (doc count, titles and sizes truncated to N) and reaches content through client tools (`kb_search`, `kb_read(docId, range)`, `kb_grep`, `kb_summarize(docIds)`) |
  | Subagents (RLM sub-calls) | Deep reads, each with a fresh context; the root receives only `{answer, citations[]}` (the same as `lib/agent/subagent.ts`) |
  | Recalled memory, user-role, before the turn input | A bounded "working memory" block: scratchpad + evidence ledger digest. Excluded from compaction and rebuilt each turn from IndexedDB |
  | Compaction | At ~0.6–0.75 of the budget (not of Mercury's 1M window: a self-imposed root budget such as 32–64k tokens keeps latency low). Summarize older turns into "done / decided / remaining / constraints", keep the last ~8k tokens verbatim, truncate old tool results to ~2k chars (eve's numbers, scaled down) |
- **Skills analogue:** "deep scan", "compare documents" and "timeline extraction" procedures can be advertised as one-line descriptions and loaded on demand. This keeps the root prompt small.
- **Bounded memory with rejection on overflow** (eve's 2 KB entries and 4,000-char recall) is a good contract for KB notes: the model must prune instead of the store growing without limit.

### Gaps
- I did not read eve's experimental custom compaction, the `defineState` details or code mode. eve is a backend framework, so adopting it as a dependency is not recommended. Use it as a design reference only.

---

## 6. SWR: where it fits versus the existing zustand stores

### Takeaway
SWR is a stale-while-revalidate data-fetching cache for remote or async resources. It is not installed. It is useful only for **read-mostly, async-sourced, cross-component** data: KB library listing and status, index stats, server-side quota or model availability, and ingestion progress through `useSWRSubscription`. Agent-loop state, chat working memory and UI state should stay in zustand. The agent run state machine and checkpoint should live in plain IndexedDB code rather than in either library.

### Cited Findings
- `useSWRSubscription<Data, Error>(key, (key, { next }) => unsubscribe)` subscribes to real-time sources such as WebSocket and Firestore. `next(err, prev => prev.concat(data))` accumulates. — [SWR Subscription](https://swr.vercel.app/docs/subscription)
- Cache providers:
  - `<SWRConfig value={{ provider: () => new Map() }}>` takes any Map-like cache
  - put the provider "higher in the component tree, or outside of render"
  - with a custom provider, "the global `mutate` will **not** work … use `useSWRConfig`"
  - nested configs can extend the parent cache

  — [SWR Cache](https://swr.vercel.app/docs/advanced/cache)
- Revalidation runs on focus by default, on an interval with `refreshInterval` and on reconnect. For immutable resources, set `revalidateIfStale: false, revalidateOnFocus: false, revalidateOnReconnect: false`. — [SWR Automatic Revalidation](https://swr.vercel.app/docs/revalidation)
- The Mutation & Revalidation page covers `mutate`, `useSWRMutation`/`trigger`, `optimisticData` and `rollbackOnError`. — [SWR llms.txt](https://swr.vercel.app/llms.txt) (index; content not read in full)

### Inferences
- **Fits SWR:**
  - `useSWR(['kb','docs'], () => idb.listDocs())` for the library view
  - `useSWR(['kb','stats'], idb.stats)`, revalidated by `mutate` after ingestion
  - `useSWRSubscription(['kb','ingest',jobId], (k, {next}) => worker.onmessage(...))` streaming Web Worker progress
  - optimistic delete/rename of documents with `useSWRMutation` + `optimisticData`/`rollbackOnError`

  Turn off focus/reconnect revalidation for local IndexedDB keys, since they are not network-backed, and invalidate explicitly via `BroadcastChannel` to sync across tabs.
- **Does not fit SWR:** streaming chat messages (already handled by `lib/chat/use-chat-controller.ts`), the agent's working memory (synchronous, frequent, and authored by the agent), and approval/HiTL modal state. Keep these in zustand.
- **Cost-benefit.** Adding `swr` adds a dependency. An equally good alternative is a small zustand slice that the ingestion worker writes to through `postMessage`. Adopt SWR only if several components need cached async reads with deduping. This is a judgement call; no source compares SWR with zustand.

### Gaps
- I did not read the SWR "Mutation & Revalidation" page in full. Exact `useSWRMutation` option names are taken from the page index and general knowledge, so verify before coding.

---

## 7. Synthesis: concrete harness design (state machine, decision model, budgets, stuck detection, retries, abort, resume, HiTL)

### Takeaway
Build a **browser-orchestrated, server-assisted** loop. The browser owns the run state machine, the IndexedDB checkpoint and KB tool execution. Each server request performs exactly **one** root-model step: a Mercury call that returns text or tool calls, equivalent to `ToolLoopAgent` with KB tools as "tools without execute". Small "decision model" calls run on fast Mercury settings. Budgets, stop conditions, stuck detection, retries and HiTL gates are enforced in the browser and re-checked on the server.

### Cited Findings (design anchors)
- Tools without `execute` stop the loop (`stoppedBy: 'tool-without-execute'`). The client supplies results via `addToolOutput` and resubmits via `sendAutomaticallyWhen`. — [Loop control](https://ai-sdk.dev/docs/agents/loop-control), [Chatbot tool usage](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage)
- The default step cap is 20, and an array of stop conditions means stop on any (custom budget conditions are possible). Timeouts are `{ totalMs, stepMs, firstChunkMs, chunkMs }`, and `maxRetries` defaults to 2. — [Loop control](https://ai-sdk.dev/docs/agents/loop-control), [ToolLoopAgent reference](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent)
- Steering cannot interrupt running tools, and the docs advise limiting interrupts. — [Loop control](https://ai-sdk.dev/docs/agents/loop-control)
- Durability is not exactly-once, so external mutations must be idempotent. A partial assistant message must keep its ID across resume. — [Durability](https://ai-sdk.dev/docs/agents/durability)
- A stable `stepId` serves as the idempotency key, and errors split into Fatal and Retryable with `retryAfter`. — [Idempotency](https://workflow-sdk.dev/docs/foundations/idempotency), [RetryableError](https://workflow-sdk.dev/docs/api-reference/workflow/retryable-error)
- Compaction: a threshold, a verbatim recent tail, tool results truncated to 2k chars. — [eve Default Harness](https://eve.dev/docs/concepts/default-harness)
- The existing runtime already has `maxSteps`, the last step forced to answer without tools, `deadline` → `"continue"`, a 25 s tool timeout and signed approvals. — local `lib/agent/runtime.ts`, `lib/agent/approval.ts`

### Inferences (proposed design; not from a single source)

**State machine.** Persist every state to IndexedDB before leaving it.

```
IDLE
  -> CLARIFY? (decision model: ambiguous? -> ask user, HiTL #1)
  -> SCOPE    (decision model: route = direct_answer | kb_lookup | deep_scan; pick candidate docs)
              -> if deep_scan cost > threshold: CONFIRM_SCOPE (HiTL #2)
  -> PLAN     (root step 0: activeTools=['kb_search','kb_list'], toolChoice='required')
  -> ACT      (client executes tool calls; cached by stepId)
  -> OBSERVE  (append evidence to ledger; compute novelty)
  -> DECIDE   (decision model sufficiency check: {sufficient, missing[], next_query?})
        sufficient            -> ANSWER
        budget/stuck tripped  -> ANSWER_PARTIAL
        else                  -> ACT (via root step)
  -> ANSWER   (root final step: activeTools=[], toolChoice='none'; must cite ledger ids)
        -> if answer quotes sensitive snippets bound for server/other tool: APPROVE_SEND (HiTL #3)
  -> DONE | ABORTED | FAILED(partial)
```

This mirrors `prepareStep` phase gating (`activeTools`/`toolChoice`) and the existing "last step answers without tools" rule.

**Decision-model calls.** Use mercury on `reasoning: instant/low`, with structured JSON output and a tiny context of question + ledger digest only.
1. Ambiguity/clarify (before anything).
2. Route and scope.
3. Sufficiency after each OBSERVE.
4. Stuck adjudication, only when heuristics flag it.
5. Tool-call repair, the `repairToolCall` analogue: one attempt.

Each call is capped (e.g. `maxOutputTokens` ≤ 256, `timeout.totalMs` 4 s). On failure it falls back to a heuristic, never blocking the loop.

**Budgets.** Every budget is a stop condition OR-ed with the others.

| Budget | Value |
| --- | --- |
| Root steps | ≤ 8 (≤ 20 for confirmed deep scan) |
| Sub-calls (RLM children + decision calls) | ≤ 24 |
| Tool calls per step | ≤ 6, with `toolCallConcurrency`-style limit 3 |
| Root input tokens per step | ≤ 48k |
| Total tokens per run | e.g. 400k |
| Wall clock | `totalMs` 90 s default, 5 min for deep scan |
| Model streaming | `firstChunkMs` 8 s, `chunkMs` 10 s |
| Tool | `stepMs` 25 s (matches existing default) |
| Repair attempts | 1 per step |

When any budget trips, switch to ANSWER_PARTIAL rather than stopping silently. Record `stoppedBy`, using the SDK enum extended with `budget:<kind>`, `stuck:<kind>`, `user-abort` and `error`.

**Stuck and loop detection.** These are cheap heuristics, all evaluated in OBSERVE.
- **Repeat:** the same `(toolName, canonicalJSON(args))` hash seen before in this run. Return the cached result with a note: "you already ran this; result unchanged". A second repeat trips `stuck:repeat`.
- **No new evidence:** the novelty score is the number of new evidence ids (doc+span not already in the ledger). If it is 0 for 2 consecutive ACT steps, trip `stuck:no-progress`.
- **Oscillation:** the A→B→A→B pattern over the last 4 tool signatures, or the query embedding/term set cycling. Trip `stuck:oscillation`.
- **Plan drift:** the decision model's `missing[]` set stays unchanged for 2 rounds.

On the first flag, inject a steering-style user note ("Evidence is not improving; either answer with what you have or try a different document/query") and narrow `activeTools`. On the second flag, force ANSWER_PARTIAL.

**Retry policy.**
- Retryable: network, 408/429/5xx, Mercury stream stall. Use full-jitter exponential backoff: `delay = random(0, min(cap, base·2^attempt))`, with base 500 ms, cap 8 s and at most 3 attempts. Honour `Retry-After` the way `RetryableError.retryAfter` does.
- Fatal: 4xx except 408/429, schema failure after one repair, denied approval, missing document, budget exhausted.
- Tool calls are keyed by `stepId = hash(runId, stepNo, toolName, canonicalArgs)` with results cached in IndexedDB, so retries and replays are idempotent.
- Read-only KB tools are always safe to re-run. Anything that sends data off-device requires an approval token bound to the same stepId.
- Tool exceptions go back to the model as `output-error`/`tool-error` content, not thrown.

**Partial answers and graceful abort.**
- Stop/abort fires `AbortController` for the in-flight request and tool. Steering semantics say running tools aren't interrupted, but a browser KB tool can honour the signal cheaply, so it should.
- The run then moves to ANSWER_PARTIAL. If the ledger has at least one item, it makes a **single** quick root or decision call (no tools, `maxOutputTokens` ~600) that is told to state what is known with citations and what is unverified. Otherwise it emits a templated "stopped before finding evidence" message.
- Mark the message `status: 'partial'` with `stoppedBy`, and offer a "Continue" button that resumes from the checkpoint with fresh budgets. This mirrors the existing `deadline → "continue"` behaviour.

**Checkpoint and resume after tab reload.**
- Store in IndexedDB:
  - `runs` (`{runId, chatId, userMsgId, state, frozenSettings, budgetsUsed, stoppedBy?, assistantMsgId}`)
  - `events` (append-only)
  - `toolResults` (by stepId)
  - `ledger`
  - `pendingApprovals`
- Write before each transition. On load, find runs not in DONE/ABORTED/FAILED and offer "Resume" (do not auto-resume model calls, to avoid surprise spend). Then:
  1. Replay events to rebuild state.
  2. Re-execute nothing that has a cached result.
  3. Continue with the same `assistantMsgId`, so the partial message is extended rather than duplicated.
  4. Keep the settings frozen at turn start (the harness `prepareCall` rule).
- Use Web Locks (`navigator.locks.request('kb-run:'+chatId)`) so only one tab drives a run.

**HiTL points.** Each is keyed by tool call ID and persisted so it survives reload.
1. **Clarify an ambiguous question**, before SCOPE. The decision model returns `{ambiguous: true, options[]}` and the UI shows chips. The answer is added as a user message, or via `steer`/`queue` semantics if the run is already live.
2. **Confirm scope before an expensive deep scan.** Show the doc count, estimated tokens/sub-calls and time. Use a per-tool approval function returning `'user-approval'` when the estimated cost exceeds a threshold, and `undefined` otherwise.
3. **Approve sending sensitive snippets.** Any tool output headed to the server (the root model sees KB excerpts) passes a client-side sensitivity classifier (regex for PII/secrets, plus an optional decision call). Flagged excerpts are shown redacted and need approval: "approve once", "approve for this chat" or "redact".
   - Denial yields `{type:'denied', reason}` returned to the model.
   - Server-issued approvals reuse the `approval.ts` HMAC/TTL/nonce design.
   - Purely client-side gates need no signature, but the server must still refuse tool results that lack a client-side "consented" flag when policy requires it. This is a design suggestion.

### Gaps
- Mercury-specific numbers are design suggestions, not sourced benchmarks: latency per step, how instant reasoning performs on JSON decision prompts, and token accounting for diffusion output.
- No source evaluated the stuck-detection heuristics. They are engineering judgement and should be tuned with evals.

---

## 8. Memory: per-chat working memory and cross-chat KB memory, stored only in the browser and fed back with bounded context

### Takeaway
Use eve's slot model (recall before the turn, capture after it, recalled content as labeled user-role messages outside compaction, bounded size with rejection on overflow) together with the AI SDK's recommended "hook-driven" memory (persist in `prepareCall`/`onEnd`), all backed by IndexedDB in the browser. There are two scopes:

- **chat-scoped working memory:** scratchpad and evidence ledger
- **KB-scoped memory:** document summaries and entity notes, shared across chats

Only bounded digests ever reach the server.

### Cited Findings
- Hook-driven memory (`prepareCall` + `onEnd`) is "recommended for production" over tool-driven. Custom memory tools with structured actions are "safe by design". — [Agents: Memory](https://ai-sdk.dev/docs/agents/memory)
- eve slots recall before the model, expose `<slot>__<tool>` tools and capture at turn end. Recalled content is "user messages labeled with the slot, never as system instructions". Scope is resolved from trusted session data. — [eve Memory](https://eve.dev/docs/memory)
- `fileMemory` limits: 2,048 B per entry, 65,536 B per document, recall capped at `maxCharacters` 4,000. An oversize save is rejected and the model must remove outdated entries. — [eve File Memory](https://eve.dev/docs/memory/file)
- Memory sits outside history, so compaction never summarizes it. `clear()` drops recalled memory but not the store. — [eve Context Control](https://eve.dev/docs/concepts/context-control), [Default Harness](https://eve.dev/docs/concepts/default-harness)
- `runtimeContext` is excluded from telemetry unless allowlisted. — [ToolLoopAgent reference](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent)

### Inferences
- **Per-chat working memory.** IndexedDB store `chatMemory`, keyed by `chatId`:
  - **Scratchpad:** goal, sub-questions, open hypotheses and next actions. It is agent-written via a `memory_note` client tool with structured ops (`set`/`append`/`remove`), capped at ~2 KB, and rejects overflow (eve style).
  - **Evidence ledger:** `{eid, docId, docVersionHash, span:[start,end], quote ≤ 300 chars, claimTag, foundAtStep, toolStepId}`, append-only and deduped by `(docId, span)`. Its novelty count feeds stuck detection.
  - Every final-answer citation must reference an `eid`, so the UI can render the source and the server never needs the full doc.
  - Delete the chat and its memory goes too. `clear` resets both.
- **Cross-chat KB memory.** Store `kbMemory`, keyed by `docId` / entity:
  - Document summaries are generated at ingestion or lazily on first deep read, versioned by content hash and invalidated when the doc changes.
  - Entity notes are short facts with back-pointers to `eid`-style spans.
  - The memory is read-only to the root agent by default. Writes go through capture at turn end, where a decision call proposes notes and dedupes them by key, which avoids memory poisoning from one bad turn.
  - It is scoped per KB/library and never synced to the server.
- **Feeding back (bounded).**
  - At turn start, the browser builds a "recall block": scratchpad (≤ 1.5k chars) + ledger digest (top-K evidence by relevance to the question, each ≤ 200 chars, ≤ 3k chars total) + KB memory hits (≤ 2k chars).
  - It is sent as a labeled user-role message placed before the turn input, as in eve. It is excluded from compaction and rebuilt each step in `prepareStep`.
  - Full quotes are released only when the root asks via `kb_read(eid)`, which also passes through the sensitive-snippet gate.
  - Total recall stays ≤ ~6–8k chars, so the root context remains small even with Mercury's 1M window. This keeps latency and per-step cost predictable.
- **Privacy.** Do not put KB content in `runtimeContext`, telemetry or server logs. If the server route logs request bodies, it needs redaction for the recall block. This is a design suggestion that needs checking against the app's logging, which I did not inspect.

### Gaps
- No source gives empirical guidance on the right recall sizes for diffusion models. The numbers above are scaled from eve's defaults (4,000-char recall, 2,000-char tool results, 20k-token tail).
- I did not read the AI SDK custom-memory cookbook (`/cookbook/guides/custom-memory-tool`). Its bash-backed design is not applicable in the browser anyway.
