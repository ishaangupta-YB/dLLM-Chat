# AI Elements, shadcn Trace, and how each KB-agent output maps to a UI component (dLLM Chat, December 2026)

Scope note: research done 2026-12-05. Primary sources:
- ui.shadcn.com `.md` docs, fetched live.
- A shallow clone of github.com/vercel/ai-elements at commit `ca8be60`, dated 2026-10-14.
- The installed `ai@7.0.181` type definitions in `/home/user/dLLM-Chat/node_modules/ai/dist/index-CKEJqCzY.d.ts`.
- The vendored components in `/home/user/dLLM-Chat/components/ai-elements/`.

**Biggest finding: AI Elements has moved.** It now lives at ui.shadcn.com/docs/ai-elements as a set of copy-paste *patterns* built on a new shadcn `Trace` primitive. The `ai-elements` CLI and the elements.ai-sdk.dev wrappers are deprecated. Every recommendation below takes that move into account.

---

## 1. The full current AI Elements catalogue: components, sub-components, props, how they bind to AI SDK 7 parts, how to install them

### Takeaway
There are two catalogues in December 2026:
- **Legacy AI SDK Elements.** 48 wrapper files from `vercel/ai-elements`, installed through the `ai-elements` CLI or the `elements.ai-sdk.dev` registry. The CLI is deprecated as of end of November 2026.
- **The new shadcn/ui AI Elements.** 21 "patterns", plus a handful of new base components (Trace, Message Scroller, Marker, Bubble, Attachment, Code Block, Questionnaire). Every agent step (reasoning, tool, plan, queue, task, sources, subagent, stack-trace, test results, terminal) is built on one `Trace` row primitive.

Existing vendored files keep working. New KB-agent UI should be built on Trace and the shadcn patterns. The project uses `radix-ui` with the "new-york" style, so use the **radix** variant (`/docs/components/radix/trace`).

### Cited Findings

#### Status, versions and installation
- shadcn describes AI Elements as "patterns for building agentic interfaces. Each one is a composition of shadcn/ui components that you copy into your project. There is no package to install." — [shadcn AI Elements](https://ui.shadcn.com/docs/ai-elements.md)
- The steps inside a turn (Reasoning, Tool, Plan…) "are built on Trace, so every step has the same shape." A Chat is "a list of Message turns inside a Message Scroller." — [shadcn AI Elements](https://ui.shadcn.com/docs/ai-elements.md)
- **Install for new projects:** `npx shadcn@latest add trace code-block`, then copy a pattern. You can also prompt a coding agent with the pattern's `.md` URL, for example "Add the Reasoning pattern from https://ui.shadcn.com/docs/ai-elements/base/reasoning.md". — [shadcn AI Elements](https://ui.shadcn.com/docs/ai-elements.md)
- Trace itself installs with `npx shadcn@latest add trace`. Its only dependency is `collapsible`. — [Trace](https://ui.shadcn.com/docs/components/base/trace.md)
- **Base and Radix variants both exist.** `https://ui.shadcn.com/docs/components/radix/trace.md` and `/docs/ai-elements/radix/tool.md` both return 200. The compiled registry item `https://ui.shadcn.com/r/styles/radix-nova/trace.json` also returns 200. (Verified by curl, 2026-12-05.)
- **"Existing projects: You do not need to migrate."** Each pattern page has a "Migrating from AI SDK Elements" prompt. It rebuilds the `components/ai-elements/*.tsx` file on Trace, Code Block and the other shadcn components, "and keeps every export and its props, so the code that uses it does not change." — [shadcn AI Elements](https://ui.shadcn.com/docs/ai-elements.md)
- **Legacy CLI deprecation.** ai-elements CLI v1.9.1 changelog: "Show a deprecation notice. AI Elements is moving to shadcn/ui and this CLI will be deprecated at the end of November 2026." v1.9.0 added `PromptInputActionAddScreenshot` (via `getDisplayMedia`) and conversation download as markdown. — [ai-elements CHANGELOG](https://github.com/vercel/ai-elements/blob/main/packages/cli/CHANGELOG.md)
- **The project's `components.json` registry URL now redirects.** It is `"@ai-elements": "https://ai-sdk.dev/elements/api/registry/{name}.json"`. That URL returns a 308 to `https://elements.ai-sdk.dev/api/registry/{name}.json` (verified by curl). There is no `trace` item in the legacy registry. — local `/home/user/dLLM-Chat/components.json`; [elements registry](https://elements.ai-sdk.dev/api/registry/tool.json)
- **Legacy package dependencies, as of Oct 2026:**
  - `streamdown ^2.4`, plus `@streamdown/{code,math,mermaid,cjk}`
  - `shiki 3.22`
  - `use-stick-to-bottom`
  - `@xyflow/react ^12.10` (workflow components)
  - `tokenlens ^1.3` (Context cost)
  - `media-chrome` (audio player)
  - `@rive-app/react-webgl2` (Persona)
  - `react-jsx-parser`
  - `ansi-to-react`
  - `motion`
  - `nanoid`
  - `ai ^6.0.105`

  Note that the legacy repo still pins **AI SDK 6** types, while dLLM Chat runs `ai@7.0.181`. — [vercel/ai-elements packages/elements/package.json](https://github.com/vercel/ai-elements/blob/main/packages/elements/package.json)

#### New shadcn catalogue (patterns, ui.shadcn.com/docs/ai-elements/{base|radix}/…)
Each entry gives what the pattern is built from, then how it binds to AI SDK parts.

| Pattern | Built from | AI SDK binding |
|---|---|---|
| **Chat** | Message Scroller, Message, Bubble, Input Group | `scrollAnchor` goes on the user turn; `autoScroll` follows only while the user is at the live edge |
| **Message** | Message, Bubble, Tooltip | User = Bubble with `align="end"`; agent = markdown via Streamdown, with fenced code routed to Code Block. `MessageFooter` actions: Copy, Good/Bad (`aria-pressed`), Retry (`regenerate(messageId)`), Edit |
| **Reasoning** | Trace | Each `reasoning` part is one line: a plain `TraceLine` until text arrives, then a `TraceCollapsible` that opens while streaming and closes after. "If the person opens or closes it, their choice wins." The AI SDK does not time reasoning: measure on the server and send it as message metadata |
| **Tool** | Trace, Code Block | Maps part `state` to Trace `status` (full table in section 2) |
| **Confirmation** | Item, Button (outside Trace) | `approval-requested` → `addToolApprovalResponse({ id: part.approval.id, approved })`; `useChat({ sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses })` |
| **Plan** | Trace | `writer.write({ type:"data-plan", id:"plan", data:{title,steps} })`; "The AI SDK replaces a data part with the same id, so it updates in place" |
| **Task** | Trace | `data-task` parts, one `id` per task. Task = steps discovered as the agent goes; Plan = steps known up front, with pending steps |
| **Queue** | Trace | Todo list from the *last* `writeTodos` tool call (skip calls whose input is still streaming). pending → CircleIcon; in_progress → CircleDotIcon, `running` while streaming; completed → CircleCheckIcon in the Completed section |
| **Chain of Thought** | Trace, Code Block, Badge | A summary row ("Researched in 3 steps") with step rows nested inside. Web search results show as a Badge per hostname. Use `keepMounted` |
| **Subagent** | Trace, Code Block, Badge | A tool whose `execute` *yields* the subagent's `UIMessage`. Render `part.output.parts` as a nested Trace. `preliminary: true` outputs are still running |
| **Sources** | Trace | "Used N sources" collapsible. Collect `source-url` parts, dedupe by `url`, fall back to hostname |
| **Inline Citation** | Hover Card on a `Button variant="secondary" size="xs"` | `HoverCardTrigger delay={10} closeDelay={100}`; a `source-url` part is the citation (`sendSources: true`) |
| **Context** | Hover Card, Progress | `messageMetadata: ({part}) => part.type==="finish" ? {usage: part.totalUsage} : undefined`. "`limit` is the model's context window. The AI SDK does not send it" |
| **Prompt Input** | Input Group, Attachment, Dropdown Menu | See section 6 |
| **Model Selector** | Two Dropdown Menus in Input Group | "One picks the model the agent runs, the other picks how hard it thinks". Model and effort are sent with the message and mapped to `providerOptions` |
| **Suggestion** | Button row | Uses `scroll-fade-x`, `shrink-0` |
| **Checkpoint** | Marker `separator` + Restore Button | Restore keeps that turn and drops later messages; scripted as a data part |
| **Stack Trace** | Trace, Code Block | `output-error`. Return `error.stack` from `onError` in `toUIMessageStreamResponse`, dev only |
| **File Tree** | Collapsible, Button | Recursive |
| **Terminal** | Trace | — |
| **Test Results** | Trace | — |

Sources: [chat](https://ui.shadcn.com/docs/ai-elements/base/chat.md), [message](https://ui.shadcn.com/docs/ai-elements/base/message.md), [reasoning](https://ui.shadcn.com/docs/ai-elements/base/reasoning.md), [tool](https://ui.shadcn.com/docs/ai-elements/base/tool.md), [confirmation](https://ui.shadcn.com/docs/ai-elements/base/confirmation.md), [plan](https://ui.shadcn.com/docs/ai-elements/base/plan.md), [task](https://ui.shadcn.com/docs/ai-elements/base/task.md), [queue](https://ui.shadcn.com/docs/ai-elements/base/queue.md), [chain-of-thought](https://ui.shadcn.com/docs/ai-elements/base/chain-of-thought.md), [subagent](https://ui.shadcn.com/docs/ai-elements/base/subagent.md), [sources](https://ui.shadcn.com/docs/ai-elements/base/sources.md), [inline-citation](https://ui.shadcn.com/docs/ai-elements/base/inline-citation.md), [context](https://ui.shadcn.com/docs/ai-elements/base/context.md), [prompt-input](https://ui.shadcn.com/docs/ai-elements/base/prompt-input.md), [model-selector](https://ui.shadcn.com/docs/ai-elements/base/model-selector.md), [suggestion](https://ui.shadcn.com/docs/ai-elements/base/suggestion.md), [checkpoint](https://ui.shadcn.com/docs/ai-elements/base/checkpoint.md), [stack-trace](https://ui.shadcn.com/docs/ai-elements/base/stack-trace.md), [file-tree](https://ui.shadcn.com/docs/ai-elements/base/file-tree.md)

#### New shadcn base components used by the patterns
- **Message Scroller** (`MessageScrollerProvider`, `MessageScroller`, `…Viewport`, `…Content`, `…Item`, `…Button`). It anchors turns, opens saved transcripts at the last meaningful turn, follows only at the live edge, and keeps position when content is prepended or the layout shifts. Its principle: "Never move the reader against their intent." It "does not own messages, AI state, transport." — [Message Scroller](https://ui.shadcn.com/docs/components/base/message-scroller.md)
- **Marker** (`Marker` with variant `default | border | separator`, `MarkerIcon`, `MarkerContent`, `render` prop). Use it for inline status ("Thinking…"), system notes and labelled separators. Use `role="status"` plus a Spinner for in-progress markers, and pair it with the `shimmer` utility. Do *not* put `role="separator"` on a labelled divider. — [Marker](https://ui.shadcn.com/docs/components/base/marker.md)
- **Bubble** (variants `default | secondary | muted | tinted | outline | ghost | destructive`; `BubbleGroup`, `BubbleReactions`). Bubbles take at most 80% of the width; `ghost` is full width, for assistant content. — [Bubble](https://ui.shadcn.com/docs/components/base/bubble.md)
- **Attachment**:
  - `Attachment` props: `state: idle | uploading | processing | error | done` (`uploading` and `processing` shimmer), `size: default | sm | xs`, `orientation`
  - Parts: `AttachmentMedia` (variant `icon | image`), `AttachmentContent`, `AttachmentTitle`, `AttachmentDescription`, `AttachmentAction`, `AttachmentTrigger` (full-card link or dialog; actions stay clickable), `AttachmentGroup` (scroll-snap row with edge fade)
  - Accessibility: keep the error reason in `AttachmentDescription` so meaning is not carried by colour alone

  — [Attachment](https://ui.shadcn.com/docs/components/base/attachment.md)
- **Questionnaire** (replaces legacy `question.tsx`). A multi-step form: single or multiple choice, `QuestionnaireInput` for freeform answers, `QuestionnaireSkip`, keyboard `shortcuts`, conditional items, Zod validation. `QuestionnaireItem` is a `fieldset` and `QuestionnaireTitle` its `legend`, with a named progressbar. Behaviour comes from `@shadcn/react`. — [Questionnaire](https://ui.shadcn.com/docs/components/base/questionnaire.md)
- **Code Block** (new): `CodeBlockHeader`, `Title`, `Actions`, `CopyButton`, `Content` (props `lineNumbers`, `startLine`, `wrap`), `CodeBlockLine` (variant `highlighted | added | removed`), `Footer`; `size="sm"` for Trace output; `variant="destructive"` for errors; `useHighlightedCode` (Shiki JS engine, no WASM; "tokenizes only the new lines as code arrives"). — [Code Block](https://ui.shadcn.com/docs/components/base/code-block.md)

#### What replaces each legacy file
From the migration table on the shadcn AI Elements page:

| Legacy file | Replacement |
|---|---|
| agent | Subagent |
| attachments | Attachment |
| commit | Trace#commit |
| conversation | Chat |
| question | Questionnaire |
| shimmer | `shimmer` util |
| code-block | Code Block |
| all others listed | Pattern of the same name |

**Not rebuilt** ("usage is low"; build from primitives):
- artifact, audio-player, environment-variables, image, jsx-preview, mic/voice-selector, open-in-chat, package-info, persona, sandbox, schema-display, snippet, speech-input, transcription, web-preview
- the React Flow set: canvas, connection, controls, edge, node, panel, toolbar

— [shadcn AI Elements](https://ui.shadcn.com/docs/ai-elements.md)

#### Legacy AI SDK Elements catalogue (vercel/ai-elements @ 2026-10-14; 48 components)
Exports read from `packages/elements/src/*.tsx`; descriptions from the docs frontmatter. — [vercel/ai-elements](https://github.com/vercel/ai-elements)

**Chatbot**
- **attachments**: `Attachments`, `Attachment`, `AttachmentPreview`, `AttachmentInfo`, `AttachmentRemove`, `AttachmentHoverCard*`, `AttachmentEmpty`, `getMediaCategory`. Displays files, images, video, audio and *source documents*; binds to `file` and `source-document` parts.
- **chain-of-thought**: `ChainOfThought`, `…Header`, `…Step`, `…SearchResults`, `…SearchResult`, `…Content`, `…Image`.
- **checkpoint**: `Checkpoint`, `CheckpointIcon`, `CheckpointTrigger`.
- **confirmation**: `Confirmation`, `…Title`, `…Request`, `…Accepted`, `…Rejected`, `…Actions`, `…Action`. Driven by the tool part's `approval` and `state`.
- **context**:
  - Exports: `Context`, `ContextTrigger`, `ContextContent`, `…Header`, `…Body`, `…Footer`, `ContextInputUsage`, `ContextOutputUsage`, `ContextReasoningUsage`, `ContextCacheUsage`
  - Props: `maxTokens`, `usedTokens`, `usage: LanguageModelUsage`, `modelId` (cost via tokenlens)
- **conversation**: `Conversation`, `ConversationContent`, `ConversationEmptyState`, `ConversationScrollButton`, `ConversationDownload`, `messagesToMarkdown`. Built on use-stick-to-bottom.
- **inline-citation**:
  - Exports: `InlineCitation`, `InlineCitationText`, `InlineCitationCard`, `InlineCitationCardTrigger` (prop `sources: string[]`; the badge shows the count), `InlineCitationCardBody`, `InlineCitationCarousel`, `…Content`, `…Item`, `…Header`, `…Index`, `…Prev`, `…Next`, `InlineCitationSource` (`title`, `url`, `description`), `InlineCitationQuote` (blockquote)
  - This is the only legacy component with a quote slot and a carousel for multi-source citations.
- **message**: `Message`, `MessageContent`, `MessageActions`, `MessageAction`, `MessageBranch`, `MessageBranchContent`, `MessageBranchSelector`, `MessageBranchPrevious`, `MessageBranchNext`, `MessageBranchPage`, `MessageResponse` (Streamdown), `MessageToolbar`. The old separate "branch", "actions" and "response" components now live here.
- **model-selector**: `ModelSelector`, `…Trigger`, `…Content`, `…Dialog`, `…Input`, `…List`, `…Empty`, `…Group`, `…Item`, `…Shortcut`, `…Separator`, `…Logo`, `…LogoGroup`, `…Name`. A cmdk command palette.
- **plan**: `Plan`, `PlanHeader`, `PlanTitle`, `PlanDescription`, `PlanAction`, `PlanContent`, `PlanFooter`, `PlanTrigger`. Supports `isStreaming` and shimmer.
- **prompt-input**: section 6.
- **question**: `Question`, `QuestionPrompt`, `QuestionDescription`, `QuestionOptions`, `QuestionOption`, `QuestionInput`, `QuestionActions`, `QuestionSubmit`. "Collecting choices, freeform text, or both."
- **queue**:
  - Exports: `Queue`, `QueueSection`, `QueueSectionTrigger`, `QueueSectionLabel` (`label`, `count`, `icon`), `QueueSectionContent`, `QueueList`, `QueueItem`, `QueueItemIndicator` (`completed`), `QueueItemContent`, `QueueItemDescription`, `QueueItemActions`, `QueueItemAction`, `QueueItemAttachment`, `QueueItemImage`, `QueueItemFile`
  - Holds message lists, todos, and queued prompts.
- **reasoning**: `Reasoning` (`isStreaming`, `duration`, auto open/close), `ReasoningTrigger`, `ReasoningContent`, `useReasoning`.
- **shimmer**: `Shimmer`.
- **sources**: `Sources`, `SourcesTrigger` (`count`), `SourcesContent`, `Source`.
- **suggestion**: `Suggestions`, `Suggestion`.
- **task**: `Task`, `TaskTrigger`, `TaskContent`, `TaskItem`, `TaskItemFile`.
- **tool**: `Tool`, `ToolHeader` (`type`, `state`, `title`, `toolName` for dynamic tools), `ToolContent`, `ToolInput`, `ToolOutput` (`output`, `errorText`), `getStatusBadge`.

**Code**
- **agent**: `Agent`, `AgentHeader`, `AgentContent`, `AgentInstructions`, `AgentTools`, `AgentTool`, `AgentOutput`. Shows agent *configuration*: model, instructions, tools, output schema.
- **artifact**: `Artifact`, `…Header`, `…Close`, `…Title`, `…Description`, `…Actions`, `…Action`, `…Content`.
- **code-block**: `CodeBlock`, `…Container`, `…Header`, `…Title`, `…Filename`, `…Actions`, `…Content`, `…CopyButton`, `…LanguageSelector*`, `highlightCode`.
- **commit**: `Commit*` (hash, message, author, files, additions and deletions).
- **environment-variables**: masking and copy.
- **file-tree**: `FileTree`, `FileTreeFolder`, `FileTreeFile`, `FileTreeIcon`, `FileTreeName`, `FileTreeActions`.
- **jsx-preview**: streaming JSX rendering.
- **package-info**: package versions and dependency changes.
- **sandbox**: `Sandbox`, `…Header`, `…Content`, `…Tabs*`.
- **schema-display**: REST endpoint, parameters, request and response bodies.
- **snippet**: `Snippet`, `SnippetAddon`, `SnippetText`, `SnippetInput`, `SnippetCopyButton`.
- **stack-trace**: `StackTrace`, `…Header`, `…Error`, `…ErrorType`, `…ErrorMessage`, `…Actions`, `…CopyButton`, `…ExpandButton`, `…Content`, `…Frames`.
- **terminal**: ANSI output with `…Status`, `…Copy`, `…Clear`.
- **test-results**: `TestResults*`, `TestSuite*`, `Test*`, `TestError*`.
- **web-preview**: `WebPreview`, `…Navigation`, `…NavigationButton`, `…Url`, `…Body`, `…Console`.

**Utilities**
- **image**: `Image`. Renders an AI SDK `GeneratedFile`-like base64 image.
- **open-in-chat**: `OpenIn`, `OpenInTrigger`, `OpenInContent`, `OpenInItem`, `OpenInLabel`, `OpenInSeparator`, and items for ChatGPT, Claude, T3, Scira, v0 and Cursor.

**Voice**
- **audio-player**: built on media-chrome.
- **mic-selector**: includes `useAudioDevices`.
- **persona**: Rive animation with states such as listening, thinking, speaking.
- **speech-input**
- **transcription**: `Transcription`, `TranscriptionSegment`; click a segment to seek.
- **voice-selector**

**Workflow (React Flow)**
- **canvas**, **connection**, **controls**, **edge** (animated and temporary), **node** (`Node`, `NodeHeader`, `NodeTitle`, `NodeDescription`, `NodeAction`, `NodeContent`, `NodeFooter`), **panel**, **toolbar**.

#### AI SDK 7 UIMessage part union (ai@7.0.181, local type defs; npm [ai](https://www.npmjs.com/package/ai))
- `UIMessagePart = TextUIPart | CustomContentUIPart | ReasoningUIPart | ToolUIPart | DynamicToolUIPart | SourceUrlUIPart | SourceDocumentUIPart | FileUIPart | ReasoningFileUIPart | DataUIPart | SteeringMessageUIPart | StepStartUIPart`.
- **New since v6, and relevant here:**
  - `TextUIPart.citations?: Citation[]`, where `Citation = { source: LanguageModelV4Source; startIndex?; endIndex?; citedText? }`. The doc comment reads: "Citations are attached to the text they support, independently of the complete set of retrieved sources."
  - `custom` (`kind: "x.y"`)
  - `reasoning-file`
  - `steering-message` (`parts: (Text|File)[]`)
  - Tool parts gained `title?`, `toolMetadata?`, and `approval.{requestReason, reason, isAutomatic, signature, descriptor}`.
- **Tool states:** `input-streaming` (with `rawInput`, `inputEncoding`) | `input-available` | `approval-requested` | `approval-responded` | `output-available` (`preliminary?`) | `output-error` (`errorText`) | `output-denied`.
- **Source parts:**
  - `source-url { sourceId, url, title? }`
  - `source-document { sourceId, mediaType, title, filename? }`
  - `file { mediaType, filename?, url }`
- **`data-${name} { id?, data }`.** Parts with the same id replace each other.
- **Helpers exported:** `isDataUIPart`, `isToolUIPart`, `isDynamicToolUIPart`, `isReasoningUIPart`, `isReasoningFileUIPart`, `isCustomContentUIPart`, `isFileUIPart`, `isTextUIPart`, `isToolOutputErrorUIPart`, `getToolOrDynamicToolName`, `lastAssistantMessageIsCompleteWithApprovalResponses`, `lastAssistantMessageIsCompleteWithToolCalls`, `convertFileListToFileUIParts`.
- **`experimental_decide`/`decide`** with `DecisionModel` returns typed answers: `choice` with `probabilities`, `score`, `box`. This is relevant to the KB agent's "fast decision calls".

All of the above is from `/home/user/dLLM-Chat/node_modules/ai/dist/index-CKEJqCzY.d.ts` (lines ~2160–2470) and `node_modules/@ai-sdk/provider/dist/index.d.ts` (line ~509).

### Inferences
- `source-document` has **no page or span fields**. `source-url` has no span either. `TextUIPart.citations[].citedText/startIndex/endIndex` gives the span *within the answer text*, not within the source. For document, page and exact-span citations the app needs its own `data-citation` part (or `providerMetadata`) carrying `{docId, page, charStart, charEnd, quote, bbox?}`.
- Since the KB agent runs in the browser and builds its own stream with `createUIMessageStream`, emitting custom `data-*` parts is the clean path.
- Prefer the shadcn Trace-based patterns for everything that is an agent *step*. They give one consistent row shape and the a11y rules come for free. The existing legacy `tool.tsx`, `reasoning.tsx`, `plan.tsx`, `task.tsx`, `chain-of-thought.tsx` and `sources.tsx` files can be migrated in place with the per-page prompts, without touching call sites.

### Gaps
- I did not fetch per-pattern code for every shadcn page (Plan, Task, Queue and Subagent were read only for their AI SDK sections), so exact pattern-local helper names beyond what is quoted are unverified.
- I did not verify whether the `@shadcn/react` package (headless Questionnaire) is published on npm, or its version.
- ui.shadcn.com `/docs/changelog.md` returned 404, so the exact release date of Trace and the AI Elements move is unknown. It is somewhere between October and November 2026, inferred from the CLI changelog.

---

## 2. shadcn Trace: what it is, its API, and how to drive it from an agent run

### Takeaway
Trace is a list of identical rows: icon, title, optional description, optional status. A row can expand (`TraceCollapsible`), link out, or trigger a Dialog, Sheet, Drawer or Popover. Rows nest to any depth. That makes it the natural renderer for the RLM agent's span tree: decisions, tool calls, sub-LLM fan-out and recursion. Timings and token counts go in `TraceDescription`; status is `running | error | pending`.

### Cited Findings
- "`Trace` is a list of lines. Each line has an icon, a title, and an optional description and status. A line can expand to show more detail, link to a page, or open a dialog or sheet." "Use Trace for the steps an agent takes, like calling a tool, running a subagent or editing a file. Use Message for its reply, and Marker for notes and dividers between turns." — [Trace](https://ui.shadcn.com/docs/components/base/trace.md)
- **Composition:** `Trace > TraceLine > (TraceIcon, TraceTitle, TraceDescription, TraceIcon)`, or `Trace > TraceCollapsible > (TraceCollapsibleTrigger > TraceLine, TraceCollapsibleContent)`. "TraceLine is always the line. To make a line do something, wrap it in that thing's trigger." — [Trace](https://ui.shadcn.com/docs/components/base/trace.md)
- **API** — [Trace](https://ui.shadcn.com/docs/components/base/trace.md):
  - `Trace`: `className`.
  - `TraceLine`: `status?: "running" | "error" | "pending"`. It is a span, not a tab stop.
  - `TraceIcon`: decorative and `aria-hidden`. Placed before the title it names the action; after the title it acts as the indicator.
  - `TraceTitle`: one line, truncates, "shimmers while the line is running".
  - `TraceDescription`: does not truncate; holds a count, duration or diff stat.
  - `TraceCollapsible`: `open`, `defaultOpen=false`, `onOpenChange`.
  - `TraceCollapsibleTrigger`: adds a chevron.
  - `TraceCollapsibleContent`: `keepMounted=false`. Set it to true so nested rows keep their open state.
- **Status semantics:**
  - No status: done ("Ran pnpm install").
  - `error`: "Say so in the title: Failed to run …".
  - `running`: present tense.
  - `pending`: not started ("Run pnpm test").

  — [Trace](https://ui.shadcn.com/docs/components/base/trace.md)
- **Auto-open while streaming** (the user's choice wins): `const [open,setOpen]=useState<boolean>(); <TraceCollapsible open={open ?? running} onOpenChange={setOpen}>`. — [Trace](https://ui.shadcn.com/docs/components/base/trace.md)
- **"Whole Turn" pattern:** three levels, i.e. a turn summary ("Worked for 2m 4s, 1 command failed", with `status="error"`), then group summaries ("Ran 2 commands, 1 failed"), then individual rows. "Text between steps sits between two Trace lists." — [Trace](https://ui.shadcn.com/docs/components/base/trace.md)
- **Grouping helper in the demos:** `groupParts(parts)` splits `message.parts` into runs of trace parts (reasoning and tools) versus text, rendering each trace run as one `<Trace>`. — [Trace](https://ui.shadcn.com/docs/components/base/trace.md)
- **Tool-state mapping** — [Tool](https://ui.shadcn.com/docs/ai-elements/base/tool.md):

  | Part state | Row |
  |---|---|
  | `input-streaming` / `input-available` while streaming | `running`, "Running …" |
  | Same states after the chat stops | `error`, "Failed to run …" (client tools wait for `addToolOutput`: "Treat it as waiting, not failed") |
  | `approval-requested` | Not a line; an `Item` outside Trace |
  | `approval-responded` | `running` if approved, "Denied …" if not |
  | `output-available` | No status, "Ran …" (a `TraceCollapsible` with output) |
  | `output-error` | `error`, "Failed to run …" |
  | `output-denied` | "Denied …" |

  For long output, wrap the line in a `SheetTrigger`.
- **Accessibility:**
  - Trace adds no roles.
  - Wrapping a line in `TraceCollapsibleTrigger` makes it a button with `aria-expanded`.
  - Write titles as full sentences ("Edited trace.tsx").
  - Status must appear in the title text, not only in colour.
  - Shimmer stops under `prefers-reduced-motion`.
  - Inside Message Scroller, "each line is announced once when it is added."
  - `TraceCollapsibleContent` mutes text, so give muted blocks `text-foreground`.

  — [Trace](https://ui.shadcn.com/docs/components/base/trace.md)
- **Subagent (nesting):** render the parent tool as a line and `part.output.parts` as a nested Trace. A `preliminary: true` output means still running. Put the task, model and tools as Badges at the top of the content and the duration in `TraceDescription`. — [Subagent](https://ui.shadcn.com/docs/ai-elements/base/subagent.md)

### Inferences — driving Trace from the RLM agent
- **Model each agent span as a node** `{id, parentId, kind: decision|tool|subllm|recursion|reasoning, title, status, startedAt, endedAt, tokens:{in,out}, cost?, depth, children[]}`. Stream it as `data-span` parts keyed by `id`; same-id parts replace, so status updates happen in place. Alternatively, use real tool parts for tools, plus `data-span` for decisions and sub-LLM calls.
- **Map the tree recursively** onto `TraceCollapsible` → `TraceCollapsibleContent keepMounted` → `<Trace>{children}</Trace>`. Recursion depth is the nesting level. Show "depth 2" as a Badge, or in `TraceDescription` alongside "1.2s · 3.4k tok".
- **Sub-LLM fan-out** (for example 12 parallel `llm_query` over slices): use one summary row, "Querying 12 slices (7 done)", with `status="running"`. Its children are one row per slice; its description is the aggregate tokens.
- **Decisions:** a plain `TraceLine` (no detail), for example "Decided: read pages 4–6 (p=0.82)". Use a collapsible only if the rationale is shown.
- **Turn summary row:** "Explored 5 documents in 38s · 22 calls · 41k tokens". Open it while running, collapse it once the answer text starts.
- **Performance:** for very large traces (hundreds of spans), keep `keepMounted` off at deep levels and/or virtualize.
- **The Trace component is the in-message view.** A separate full "run inspector" (a Sheet with a waterfall/timeline) is a custom gap; see section 3.

### Gaps
- No official guidance found on timelines, waterfalls or Gantt views, or on very large span counts, in Trace. That needs custom work.
- No first-party "token count" or "timing" slot beyond `TraceDescription`.

---

## 3. What dLLM Chat already vendors, what is missing, and which custom components are needed

### Takeaway
The repo vendors 22 legacy files. Against the 48-file legacy catalogue, 27 are missing. Against the new shadcn catalogue, the missing pieces are **Trace, Subagent, Queue, Context, Stack Trace, Test Results, Message Scroller, Marker, Bubble, Attachment, Code Block (new), Questionnaire and the `shimmer` / `scroll-fade` utilities**.

For a KB agent, the must-haves are:
- Trace (plus migrated Tool, Reasoning, Plan, Task and Sources on top of it)
- Context
- Queue
- Subagent
- Questionnaire (or legacy `question`)
- Attachment
- Marker
- Stack Trace, optional

Several KB-specific pieces exist in neither catalogue and must be custom.

### Cited Findings
- **Vendored locally** (`/home/user/dLLM-Chat/components/ai-elements/`; line counts in parentheses):

  | File | Lines |
  |---|---|
  | artifact | 148 |
  | attachments | 426 |
  | chain-of-thought | 222 |
  | checkpoint | 71 |
  | code-block | 559 |
  | confirmation | 169 |
  | conversation | 168 |
  | file-tree | 304 |
  | inline-citation | 298 |
  | message | 360 |
  | model-selector | 213 |
  | plan | 147 |
  | prompt-input | 1463 |
  | reasoning | 226 |
  | shimmer | 79 |
  | sources | 77 |
  | speech-input | 327 |
  | suggestion | 57 |
  | task | 87 |
  | terminal | 273 |
  | tool | 173 |
  | web-preview | 281 |

  (Local file listing.)
- **Legacy catalogue file list** (48): agent, artifact, attachments, audio-player, canvas, chain-of-thought, checkpoint, code-block, commit, confirmation, connection, context, controls, conversation, edge, environment-variables, file-tree, image, inline-citation, jsx-preview, message, mic-selector, model-selector, node, open-in-chat, package-info, panel, persona, plan, prompt-input, question, queue, reasoning, sandbox, schema-display, shimmer, snippet, sources, speech-input, stack-trace, suggestion, task, terminal, test-results, tool, toolbar, transcription, voice-selector, web-preview. — [vercel/ai-elements src](https://github.com/vercel/ai-elements/tree/main/packages/elements/src)
- **Missing locally from the legacy set (27):** agent, audio-player, canvas, commit, connection, context, controls, edge, environment-variables, image, jsx-preview, mic-selector, node, open-in-chat, package-info, panel, persona, **question**, **queue**, sandbox, schema-display, snippet, **stack-trace**, test-results, toolbar, transcription, voice-selector. (Derived by diffing the two lists.)
- There are no separate "branch", "actions", "response" or "loader" files in the current legacy repo. Branch, actions and response are sub-components of `message.tsx` (`MessageBranch*`, `MessageActions`, `MessageResponse`). Loader does not exist; use `Shimmer` or the shadcn Spinner. — [vercel/ai-elements message.tsx](https://github.com/vercel/ai-elements/blob/main/packages/elements/src/message.tsx)
- **New shadcn pieces not present locally:** `trace`, Subagent pattern, Chat pattern, `message-scroller`, `marker`, `bubble`, `attachment` (new API with upload states), `code-block` (new), `questionnaire`, utilities `shimmer` and `scroll-fade`, and `typeset` (markdown typography CSS). — [shadcn AI Elements](https://ui.shadcn.com/docs/ai-elements.md); [shadcn llms.txt](https://ui.shadcn.com/llms.txt)

### Inferences — priority list for the KB agent
- **P0 install:** `trace`, `hover-card`, `item`, `progress`, `sheet`, `badge`, `marker`, `attachment`, `questionnaire`. Then migrate the local tool, reasoning, plan, task, sources and chain-of-thought files onto Trace via the per-page prompts. Add the Context, Queue and Subagent patterns.
- **P1:** `stack-trace` (dev-only error detail), Message Scroller (replaces the use-stick-to-bottom `conversation.tsx`; better anchoring for long agent turns), `typeset` (if Streamdown styling is to be unified).
- **Skip for the KB agent:** React Flow workflow set, voice set beyond the existing speech-input, schema-display, package-info, environment-variables, jsx-preview, sandbox, commit, test-results.
- **Custom components needed** (exist in neither catalogue):
  1. `DocumentViewer` side panel: PDF via pdf.js with text-layer span highlight, slide/PPTX renderer, image with region box overlay, DOCX/HTML with mark.
  2. `CitationChip` with page and span: a numbered chip plus a hover card showing the quoted span with ±context and a doc thumbnail; click opens the viewer.
  3. `EvidenceLedger`: a table or list of claims → evidence spans with support status (supported, partial, contradicted), linked to chips.
  4. `RunInspector`: a waterfall/timeline of spans with timings and tokens, plus a recursion-depth tree.
  5. `BudgetMeter`: generalised Context covering tokens, $, calls, wall-clock and recursion depth versus limits.
  6. `IngestionProgress` per file (parse → OCR → chunk → embed → index), built from Attachment `state` + Progress + Trace.
  7. `PartialAnswerBanner` / error Marker with Retry and Continue.
  8. A diffusion-mode-aware text renderer that keeps citation chips stable while denoising (see section 4).

### Gaps
- I did not inspect local `components/ui/` to check which shadcn primitives (hover-card, item, sheet, progress, badge) are already installed.

---

## 4. KB-agent output or state → component, and how to wire it

### Takeaway
Use one consistent grammar:
- **Agent steps → Trace rows**, nested for recursion and fan-out.
- **Questions to the user → outside Trace**: Confirmation `Item` for approvals, Questionnaire for clarifications.
- **Answer → Message with Streamdown**, plus custom citation chips.
- **Provenance → Sources row + Evidence ledger + DocumentViewer Sheet/panel.**
- **Meters → Context/Budget hover card.**
- **Notes, errors, checkpoints → Marker.**

### Cited Findings (basis for the mapping)
- Approvals sit outside Trace as an `Item`: "A pending approval is a question for the person, not a step the agent took." — [Tool](https://ui.shadcn.com/docs/ai-elements/base/tool.md)
- Plan versus Task: Plan "when the agent decides the steps before it starts", Task "when the steps come from the work itself". Both are streamed as `data-*` parts with a stable id. — [Task](https://ui.shadcn.com/docs/ai-elements/base/task.md); [Plan](https://ui.shadcn.com/docs/ai-elements/base/plan.md)
- Queue takes its todos from the last `writeTodos` tool call. — [Queue](https://ui.shadcn.com/docs/ai-elements/base/queue.md)
- Marker `role="status"` with a Spinner covers in-progress notes; the separator variant covers checkpoints and dividers. — [Marker](https://ui.shadcn.com/docs/components/base/marker.md)
- Attachment `state` covers `uploading | processing | error | done`, with shimmer. — [Attachment](https://ui.shadcn.com/docs/components/base/attachment.md)
- Context reads `message.metadata.usage` from the `messageMetadata` finish part. The app supplies the limit. — [Context](https://ui.shadcn.com/docs/ai-elements/base/context.md)
- Stack Trace: `output-error`, sending `error.stack` only in dev. — [Stack Trace](https://ui.shadcn.com/docs/ai-elements/base/stack-trace.md)
- Text parts can carry `citations[]` with `citedText` and answer offsets (ai@7). — local `node_modules/ai` types; [ai on npm](https://www.npmjs.com/package/ai)

### Inferences — the mapping table

| KB output / state | UI part (AI SDK 7) | Component(s) | Wiring notes |
|---|---|---|---|
| Plan (steps known up front) | `data-plan` with fixed `id:"plan"` | Plan pattern (Trace, `pending` rows) | Title "2 of 4 done"; replace in place; collapse when the answer starts |
| Emergent exploration steps | `data-task` with `id` per task | Task pattern | Present tense while running, past tense when done |
| Todo list / work queue | `tool-writeTodos` (last call) | Queue pattern | in_progress → `running` only while streaming |
| Decision outcome (fast decide call) | `data-decision {id, question, choice, probabilities}` | `TraceLine`, no status, icon `SplitIcon` | Title "Decided: grep before reading (0.82)"; collapsible only when a rationale exists |
| Tool call: pending | Plan step or queued `data-span` | `TraceLine status="pending"` | "Search 'warranty' in contract.pdf" |
| Tool call: running | `tool-*` `input-streaming` / `input-available` | `TraceLine status="running"` (shimmer) | "Searching for 'warranty'…"; the description can show a live count |
| Tool call: success | `output-available` | `TraceCollapsible` + Code Block `size="sm"`, or a custom result list | Description: "8 hits · 120 ms". grep/BM25/semantic hits → list of clickable hit rows (doc · page · snippet) that open the viewer. `read` → excerpt with page label. `outline` → nested Trace or File Tree–style outline |
| Tool call: error | `output-error` | `TraceLine status="error"` + destructive Code Block; Stack Trace in dev | "Failed to read p.12 of scan.pdf" |
| Tool call: retried | Same `toolCallId`, or a new call with `toolMetadata.attempt` | Parent `TraceCollapsible` "Read p.12 (retried 2×)" with failed attempts as nested error rows | Final status from the last attempt; a Badge shows the attempt count |
| Tool needing approval (HiTL), e.g. fetch a web page or run an expensive sub-LLM batch | `approval-requested` (`approval.requestReason`) | Confirmation pattern (`Item` + Deny/Approve) *outside* Trace | `addToolApprovalResponse({id: part.approval.id, approved, reason})` + `sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses`. Afterwards it becomes a Tool row ("Denied …" or a running row) |
| Sub-LLM call fan-out | Subagent-style tool yielding a `UIMessage` (preliminary outputs), or `data-span` tree | Subagent pattern: parent `TraceCollapsible` "Querying 12 slices (7/12)" → nested Trace of per-slice rows | Description "4.1k tok · 2.3s"; Badges for model and slice range; aggregate failures go in the parent title |
| Recursion depth | `data-span.depth` / nested subagent | Nested Trace (`keepMounted`) + "depth n" Badge | Cap visual nesting at around 3 levels; deeper levels open in a Sheet ("Open sub-run") |
| Reasoning | `reasoning` parts | Reasoning pattern (Thinking → Thought, auto open/close, user choice wins) | Duration via message metadata |
| Evidence ledger | `data-evidence {id, claimId, docId, page, span, quote, verdict}` | **Custom** EvidenceLedger in a Trace row "Collected 14 evidence spans" → Sheet with a table (Item/Table) | Verdict Badge (supported, partial, contradicted); each row opens the DocumentViewer |
| Streaming answer | `text` (`state: streaming`) | Message + Streamdown (`MessageResponse`) | In diffusion mode, render the denoising text first and parse citations only on `state:"done"`, or keep citation markers as stable tokens, so chips don't flicker |
| Inline citations | `text.citations[]` (ai7) or custom `[^c3]` markers + `data-citation {id, n, docId, page, start, end, quote, bbox?}` | **Custom CitationChip** (based on the Inline Citation pattern: Hover Card on `Button size="xs"`; legacy `InlineCitationCarousel` for multi-source; `InlineCitationQuote` for the span) | Click → DocumentViewer at page with highlight. See section 5 |
| Source list | `source-document` / `source-url` parts, deduped | Sources pattern ("Used 5 documents") + a numbered footnote list under the answer | `source-document` lacks page → join with `data-citation` |
| Document preview with highlighted span | `data-citation` + local doc store | **Custom DocumentViewer** in a resizable right panel (`react-resizable-panels` is already a dependency) or a Sheet on mobile | PDF: pdf.js canvas + text layer, highlight by char offsets. PPTX: slide render + shape highlight. Image: `<img>` + absolutely positioned bbox. Web page/DOCX: sanitized HTML + `<mark>` |
| Clarifying question | Client tool `askUser` (`input-available`, waiting for `addToolOutput`) or `data-question` | Questionnaire (single/multi/freeform/skip, shortcuts), or legacy `question.tsx` | Answer via `addToolOutput({toolCallId, output})`; render below the message, outside Trace; after answering, collapse to a Trace row "Asked: which contract year? → 2024" |
| Budget / usage meter | `message.metadata.usage` + `data-budget {tokens, calls, ms, depth, limits}` | Context pattern (Hover Card + Progress), extended into a **custom BudgetMeter** in the composer or header | Warn at 80%; at the limit, raise a Confirmation "Continue with +50k tokens?" |
| File ingestion progress | Local store events, not part of the message stream | Attachment `state` (uploading → processing → done/error) + per-file Trace in a popover ("Parsing → OCR p.3/20 → Embedding") | Error reason goes in `AttachmentDescription` |
| Errors (run-level) | `useChat` `error` / stream error | Marker (destructive) or Bubble `destructive` + Retry | Retry via `regenerate()` |
| Partial answer (budget hit, aborted) | `finish` with a reason in metadata | Answer + Marker "Partial answer: stopped after budget limit" + buttons Continue / Show trace | Keep collected citations clickable |
| Final trace | All spans | Turn-summary `TraceCollapsible` ("Explored 6 docs in 41s · 31 calls · 52k tok") at the top of the message, collapsed after the answer | "Open full trace" opens a **custom RunInspector** Sheet (waterfall/timeline, filters) |
| Checkpoints / restore | `data-checkpoint` | Checkpoint pattern (Marker separator + Restore) | — |
| Suggestions / follow-ups | `data-suggestions` | Suggestion pattern | — |
| Generated files / images | `file` parts | Attachment (`variant="image"`) / legacy `image.tsx` | — |

### Gaps
- No official AI Elements component exists for document/page/span citations, evidence ledgers, document viewers, ingestion pipelines or run waterfalls. All are custom.

---

## 5. Citation UX best practices

### Takeaway
Use three layers:
1. **Inline chips:** short numbered or labelled buttons; hover or focus shows a quote preview.
2. **Footnote list:** numbered, deduped by document, with page ranges.
3. **Click-to-open side-panel viewer:** jumps to the page and highlights the exact span.

Meet accessibility through real buttons, a sentence-like accessible name, keyboard-openable hover cards, and status that is not conveyed by colour alone.

### Cited Findings
- **The shadcn Inline Citation pattern** is a Hover Card on a `Button variant="secondary" size="xs"` with `delay={10} closeDelay={100}`. Its content holds title, description and a link with `sr-only` "(opens in a new tab)". The chip text is the hostname. "To show a list of sources after the reply, use Sources." — [Inline Citation](https://ui.shadcn.com/docs/ai-elements/base/inline-citation.md)
- **The legacy InlineCitation** supports a carousel for several sources behind one chip (`InlineCitationCardTrigger sources: string[]`, where the count shows in the badge; `InlineCitationCarouselPrev/Next/Index`) and an `InlineCitationQuote` blockquote. — [vercel/ai-elements inline-citation](https://github.com/vercel/ai-elements/blob/main/packages/elements/src/inline-citation.tsx)
- **Sources:** dedupe by url; the trigger count ("Used 3 sources") "tells the person what opens before they open it". — [Sources](https://ui.shadcn.com/docs/ai-elements/base/sources.md)
- **Trace accessibility:** status belongs in the title text; icons are decorative; links that open new tabs need sr-only text. — [Trace](https://ui.shadcn.com/docs/components/base/trace.md)
- **pdf.js find controller:**
  - It is driven by EventBus events, auto-scrolls to and highlights the current match, and styles matches with `.highlight` and `.highlight.selected` classes.
  - Older builds use a scroll offset of `MATCH_SCROLL_OFFSET_TOP = -50`.
  - Known bugs include scroll landing above the match and highlight misalignment with the text layer.

  — [Nutrient blog on PDFFindController](https://www.nutrient.io/blog/pdfjs-text-search-pdffindcontroller/) (secondary, vendor); [pdf_find_controller.js mirror](https://appsheet-third-party.googlesource.com/pdfjs-dist/+/cf4c304c98cf65c9c110d21f6e94826bdbeb9bd3/lib/web/pdf_find_controller.js) (old build); [Mozilla bug 1708251](https://bugzilla.mozilla.org/show_bug.cgi?id=1708251)
- **Manual approach:** colouring text-layer divs works, but "these divs might contain more than just the text I wanted to highlight", so span-level highlighting needs sub-div ranges. — [blog](https://johnsonding.github.io/lurch-blog/blog/kaz_blog_updated) (secondary)

### Inferences (recommended design)
- **Chip:**
  - Superscript-sized `Button size="xs" variant="secondary"` with the label `[n]`. Optionally show a doc icon and "p.12" on wide screens.
  - `aria-label="Source 3: Contract_2024.pdf, page 12"` and `aria-describedby` pointing to the hover-card content.
  - Hover/focus opens a HoverCard containing: doc title, page, the quoted span (`<blockquote>`, ±1 sentence of context with the span `<mark>`ed), a thumbnail, and an "Open in viewer" action.
  - Click or Enter opens the viewer directly, so the hover card is never the only path.
  - On touch devices, use tap → Popover (hover cards don't fire on touch).
- **Numbering:** number in first-appearance order. The same doc+span reuses its number; same doc but a different span gets `3a/3b`, or one number per doc with a page list in the footnote.
- **Many citations:**
  - Group adjacent chips into one chip "[2–5]", using the legacy carousel behaviour to page through.
  - Cap the inline chips visible per sentence (for example 3, then "+4").
  - Footnotes collapse beyond around 8 entries ("Show all 14").
  - Offer a "Sources" Trace row and an Evidence ledger for exhaustive review.
- **Viewer:**
  - Resizable right panel on desktop (`react-resizable-panels`), bottom Sheet/Drawer on mobile.
  - Header shows doc name, page n/N and prev/next citation buttons, so the user can step through every span cited in the answer.
  - Keep the answer and the viewer in sync: the active chip gets `aria-current`, and hovering a highlight in the viewer can highlight the chip.
- **Highlight precision:**
  - Store citations as `{docId, page, charStart, charEnd}` against the *same* text extraction used by pdf.js (`getTextContent`), plus a `quote` for fuzzy re-anchoring if offsets drift.
  - Render the highlight as a range over text-layer spans, either by wrapping sub-ranges in `<mark>` or via the CSS Custom Highlight API (`CSS.highlights` + `::highlight()`, which avoids DOM mutation). (The Custom Highlight API suggestion is my inference; not verified against MDN in this session.)
  - Scroll the first rect into view with a top offset and focus the panel heading for screen readers.
  - Image regions use a bbox overlay with `role="img"` and an `aria-label` describing the region.
- **Diffusion mode:** citation markers inside text being denoised will change. Parse and render chips only when the text part reaches `state:"done"` (or per stable paragraph), and show a plain `[…]` placeholder until then.
- **Accessibility summary:**
  - Chips are real buttons in the tab order.
  - Hover cards open on focus too.
  - Viewer open and close returns focus to the chip.
  - Announce "Opened Contract_2024.pdf page 12, highlighted passage" via a polite live region.
  - Do not rely on colour for verdicts (use text Badges).

### Gaps
- I did not fetch the official pdf.js docs or the current `pdf_find_controller.js` (mozilla.github.io was not reachable in the allowlist), so the event names (`find`, `updatefindmatchescount`) and the current API need checking in the pdfjs-dist version actually installed.
- No first-party AI Elements guidance on numbered footnotes or citation grouping. The recommendations above are inferences.

---

## 6. Composer UX: PromptInput attachments, the "+" tool/action menu, model selector placement, and a compact non-scrolling toolbar

### Takeaway
The legacy `PromptInput` (vendored, 1463 lines) already provides most of what is needed:
- an attachment pipeline (`accept`, `multiple`, `globalDrop`, `maxFiles`, `maxFileSize`, `onError`)
- a "+" menu (`PromptInputActionMenu` with `PromptInputActionAddAttachments` and `PromptInputActionAddScreenshot`)
- selects, a command palette, hover cards and tabs
- `usePromptInputReferencedSources`

The new shadcn pattern is simpler (Input Group + Attachment chips in a `block-start` addon, model and effort menus in `block-end` next to send).

The current dLLM composer puts about 9 controls in `PromptInputTools` with `overflow-x-auto`, i.e. it *scrolls*. To keep it compact and non-scrolling, consolidate into a single "+" menu and progressively disclose model, mode and effort through container queries plus an overflow menu.

### Cited Findings
- **Shadcn Prompt Input:**
  - An Input Group with textarea, attach button, Model Selector menus and send button.
  - Attachments show as Attachment chips "in an addon with `align="block-start"`, with a button to remove it."
  - "Put the two Model Selector menus in the `block-end` addon, between the attach and send buttons. Move `ml-auto` from the send button to the first menu trigger."
  - "Enter sends the message. Shift+Enter adds a new line."
  - It sends text plus the `FileList`.

  — [Prompt Input](https://ui.shadcn.com/docs/ai-elements/base/prompt-input.md)
- **Legacy `PromptInput` props:** `onSubmit(message: PromptInputMessage, event)`, `accept`, `multiple`, `globalDrop`, `syncHiddenInput`, `maxFiles`, `maxFileSize`, `onError({code})`. `PromptInputProvider` takes `initialInput`. — [ai-elements skill reference prompt-input.md](https://github.com/vercel/ai-elements/blob/main/skills/ai-elements/references/prompt-input.md)
- **Legacy "+" menu usage:** `<PromptInputActionMenu><PromptInputActionMenuTrigger/><PromptInputActionMenuContent><PromptInputActionAddAttachments/><PromptInputActionAddScreenshot/></PromptInputActionMenuContent></PromptInputActionMenu>`. `PromptInputActionMenuItem` covers custom entries. — [same reference](https://github.com/vercel/ai-elements/blob/main/skills/ai-elements/references/prompt-input.md)
- **Vendored exports** (local `components/ai-elements/prompt-input.tsx`):
  - Provider and hooks: `PromptInputProvider`, `usePromptInputController`, `usePromptInputAttachments`, `usePromptInputReferencedSources`
  - Action menu: `PromptInputActionMenu*`, `PromptInputActionAddAttachments`, `PromptInputActionAddScreenshot`
  - Select: `PromptInputSelect*`
  - Command palette: `PromptInputCommand*`
  - Hover card and tabs: `PromptInputHoverCard*`, `PromptInputTab*`
  - Layout and submit: `PromptInputHeader`, `PromptInputBody`, `PromptInputFooter`, `PromptInputTools`, `PromptInputButton`, `PromptInputSubmit`

  (Local file.)
- **Current dLLM composer footer** (`components/chat/composer.tsx` lines ~207–249):
  - `PromptInputTools className="min-w-0 flex-1 gap-0.5 overflow-x-auto no-scrollbar"` contains AttachButton, ToolsMenu, ComputerPill, AgentPresetPicker, Dictation, VoiceModeButton, a divider, ModelPicker (`hidden @md:flex`), ResponseModeToggle (`hidden @md:inline-flex`), EffortSelect (`hidden @3xl:flex`) and a SettingsMenu overflow.
  - `PromptInputSubmit` has a `streaming`/`ready` status and an `onStop`.
  - Attachment chips render in `PromptInputHeader` via a custom `AttachmentChip`.

  (Local file.)
- **Attachment** gives `AttachmentGroup` (a horizontal snap-scroll row with edge fade) and `size="xs" | "sm"` for compact composer chips. — [Attachment](https://ui.shadcn.com/docs/components/base/attachment.md)
- **Model Selector** (new) is two dropdown menus, model and effort, rather than a cmdk dialog. — [Model Selector](https://ui.shadcn.com/docs/ai-elements/base/model-selector.md)

### Inferences (recommended composer for the KB agent)
- **Left: a single "+" `PromptInputActionMenu`** (`DropdownMenu`, `side="top" align="start"`), Claude-style. It contains:
  - "Add files or photos" (PDF, images, DOCX, PPTX)
  - "Add web page (URL)"
  - "Take screenshot"
  - separator
  - "Knowledge base ▸": a submenu to pick or scope collections, with checkbox items
  - "Tools ▸": toggles for web fetch, deep research and sub-LLM budget, as `DropdownMenuCheckboxItem`
  - "Agent preset ▸"

  This folds the existing ToolsMenu, ComputerPill, AgentPresetPicker and Attach into one 36px button.
- **Active tools and KB scope show as small removable chips** in the `block-start` header row next to the attachments, using `AttachmentGroup` or Badge chips. The toolbar never grows; selections are visible above the textarea.
- **Right:** `[Model ▾] [Effort ▾] [mic] [Send]`. Model and effort sit next to Send, per the shadcn guidance, with `ml-auto` on the first trigger.
- **Narrow widths:**
  - Use container queries (`@container` on the form, as the composer already does with `@md`/`@3xl`).
  - Collapse Model and Effort into one compact trigger showing an icon plus the short model name.
  - Below about 360px, move them into the "+" menu or a settings overflow.
  - Replace `overflow-x-auto` with `flex-nowrap min-w-0` plus `shrink-0` on essential buttons and `truncate` on the model label, so nothing scrolls horizontally.
  - Keep fixed `size-9` hit targets (at least 36px; ideally 44px touch).
- **Budget/Context meter:** a tiny ring trigger (the Context pattern) next to the model trigger on wide screens, inside overflow on narrow screens.
- **Ingestion feedback:** attachment chips use Attachment `state` (uploading → processing with shimmer → done/error). Disable Send while required files are still processing; the existing code already sets the title "Waiting for files to finish reading…". Show a "Reading 2 files…" Marker in the header.
- **Keyboard:**
  - Enter sends; Shift+Enter makes a newline.
  - `/` or `@` opens `PromptInputCommand` to mention a document ("@contract.pdf") and constrain retrieval. `usePromptInputReferencedSources` exists for this.
  - Esc closes menus.

### Gaps
- No first-party AI Elements guidance on overflow or responsive toolbar strategy beyond the Model Selector placement and the Suggestion `scroll-fade-x` row. The recommendations above are inferences.
- I did not verify whether the new shadcn Prompt Input exposes an action-menu sub-pattern. Its doc mentions only the attach button and the model and effort menus, which suggests the "+" menu should be built from Dropdown Menu or kept from the legacy `PromptInputActionMenu`.
