// KB contracts: the interfaces every KB workstream codes against.
// Design: reports/Browser knowledge base agent.md. Status: todo.md.
// Change a contract only with a note in docs/kb/HANDOFF.md.
//
//   Browser tab
//     UI (components/kb/**)  ──▶ useKbStore / useKbAgent
//     KbAgent (lib/kb/agent) ──▶ KbService (KB worker)        read primitives, spans
//                            ──▶ RLM VM (QuickJS worker)      model-written JS cells
//                            ──▶ ModelGateway (lib/kb/rlm)    /api/kb/step, /api/kb/call
//     Ingest (lib/kb/ingest) ──▶ KbStore (IndexedDB + OPFS)
//   Server: /api/kb/step (one streamed model step), /api/kb/call (batched llm + decisions)
import type { AlignTier } from './cite/align';
import type { BBox, BlockInput, CanonDoc, DocId, Locator, Span } from './types';
import type { DecisionAnswer, DecisionEngine, DecisionQuestion, ProviderId, WireMessage, WireTool } from '@/lib/ai/types';
import type { MessageUsage, ReasoningEffort } from '@/lib/types';

export type { DocId, Span, Locator };

/** Bumped when parsing output changes; stale docs are re-ingested. */
export const PIPELINE_VERSION = 1;

// ---- Storage (lib/kb/store/**) -----------------------------------------

export type EgressMode = 'local' | 'snippets' | 'deep';

export interface KbCollection {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** What may leave the device for this collection (report §2 privacy ledger). */
  egressMode: EgressMode;
}

export type DocStatus = 'queued' | 'parsing' | 'ocr' | 'indexing' | 'embedding' | 'ready' | 'error';

export interface KbDocRecord {
  id: DocId;
  collectionId: string;
  name: string;
  mime: string;
  /** Format family chosen by the router. */
  format: 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'csv' | 'html' | 'markdown' | 'text' | 'image';
  bytes: number;
  sha256: string;
  createdAt: number;
  updatedAt: number;
  status: DocStatus;
  error?: string;
  pages?: number;
  /** Length of the canonical text. */
  chars: number;
  pipelineVersion: number;
  /** ≤200 chars, used by scope decisions (G2) and kb.list(). */
  summary?: string;
  title?: string;
  /** Embedding model id when vectors exist. */
  embeddingModel?: string;
  /** OCR pages: engine and mean confidence (0..1). */
  ocr?: { engine: string; pages: number; confidenceMean: number };
}

export type PageRoute = 'text' | 'layout' | 'ocr' | 'skip';

export interface IngestProgress {
  docId: DocId;
  name: string;
  status: DocStatus;
  /** Units done / total for the current status (pages for PDFs). */
  done: number;
  total: number;
  message?: string;
}

/** Persistent store. Implemented over Dexie (IndexedDB) + OPFS; an in-memory implementation backs tests. */
export interface KbStore {
  listCollections(): Promise<KbCollection[]>;
  putCollection(c: KbCollection): Promise<void>;
  deleteCollection(id: string): Promise<void>;
  listDocs(collectionId?: string): Promise<KbDocRecord[]>;
  getDoc(id: DocId): Promise<KbDocRecord | undefined>;
  putDoc(d: KbDocRecord): Promise<void>;
  /** Deletes the record, its canon, original bytes, index segments and vectors. */
  deleteDoc(id: DocId): Promise<void>;
  findBySha(collectionId: string, sha256: string): Promise<KbDocRecord | undefined>;
  putOriginal(id: DocId, bytes: Blob): Promise<void>;
  getOriginal(id: DocId): Promise<Blob | undefined>;
  putCanon(doc: CanonDoc): Promise<void>;
  getCanon(id: DocId): Promise<CanonDoc | undefined>;
  /** Opaque index segments (BM25 snapshot, vectors) keyed by name. */
  putSegment(name: string, data: ArrayBuffer | string): Promise<void>;
  getSegment(name: string): Promise<ArrayBuffer | string | undefined>;
  deleteSegment(name: string): Promise<void>;
}

// ---- Ingestion (lib/kb/ingest/**) ---------------------------------------

/** One parsed document before canonicalisation. */
export interface ParsedDoc {
  blocks: BlockInput[];
  pages?: number;
  title?: string;
  /** Page sizes in PDF points, for bbox overlays. */
  pageSizes?: { w: number; h: number }[];
  ocr?: { engine: string; pages: number; confidenceMean: number };
  warnings?: string[];
}

export interface ParseOptions {
  ocr?: 'auto' | 'off' | 'force';
  onProgress?: (done: number, total: number, message?: string) => void;
  signal?: AbortSignal;
}

export type Parser = (bytes: Uint8Array, name: string, mime: string, opts: ParseOptions) => Promise<ParsedDoc>;

// ---- Read primitives (lib/kb/service/**, runs in the KB worker) ---------

export interface DocSummary {
  docId: DocId;
  name: string;
  title?: string;
  mime: string;
  format: KbDocRecord['format'];
  chars: number;
  pages?: number;
  summary?: string;
}

export interface OutlineNode {
  title: string;
  level: number;
  start: number;
  end: number;
  page?: number;
  slide?: number;
  children: OutlineNode[];
}

export interface SpanText extends Span {
  text: string;
  docName: string;
  locator: Locator;
  /** true when the requested range was clipped to the read cap. */
  truncated?: boolean;
}

export type HitSource = 'bm25' | 'semantic' | 'hybrid' | 'grep';

export interface KbHit extends Span {
  score: number;
  source: HitSource;
  docName: string;
  /** Snippet text (the chunk, or match with context for grep). */
  text: string;
  locator: Locator;
  chunkId?: string;
}

export interface SearchOptions {
  docs?: DocId[];
  k?: number;
}

export interface GrepRequestOptions {
  docs?: DocId[];
  literal?: boolean;
  ignoreCase?: boolean;
  window?: number;
  limit?: number;
}

export type ReadRange = { start: number; end: number } | { page: number } | { section: string };

export interface KbStats {
  docs: number;
  chars: number;
  chunks: number;
  embedded: number;
  embeddingModel?: string;
  semanticReady: boolean;
}

/**
 * The read-only API the agent and UI use. Every text-bearing result is a span
 * into a canonical text, so citations are resolved by code, not by the model.
 * Implemented by lib/kb/service/kb-service.ts; exposed from the KB worker via
 * Comlink; also constructible in-process (tests, Node benchmarks).
 */
export interface KbService {
  /** Scope: only docs in these collections are visible. Empty = all. */
  setScope(collectionIds: string[]): Promise<void>;
  list(opts?: { filter?: string; limit?: number }): Promise<DocSummary[]>;
  outline(docId: DocId): Promise<OutlineNode[]>;
  read(docId: DocId, range: ReadRange, opts?: { maxChars?: number }): Promise<SpanText>;
  grep(pattern: string, opts?: GrepRequestOptions): Promise<KbHit[]>;
  bm25(query: string, opts?: SearchOptions): Promise<KbHit[]>;
  /** Falls back to bm25 (source stays 'bm25') while embeddings are not ready. */
  semantic(query: string, opts?: SearchOptions): Promise<KbHit[]>;
  hybrid(query: string, opts?: SearchOptions): Promise<KbHit[]>;
  neighbors(span: Span, opts?: { before?: number; after?: number }): Promise<SpanText[]>;
  locate(span: Span): Promise<Locator>;
  /** Exact text of a span (throws RangeError on an invalid span). */
  slice(span: Span): Promise<string>;
  /** Full canonical text (for alignment/verification; never sent to the model whole). */
  canon(docId: DocId): Promise<CanonDoc | undefined>;
  stats(): Promise<KbStats>;
  /** (Re)load a document's canon + index from the store after ingestion. */
  refresh(docId: DocId): Promise<void>;
  remove(docId: DocId): Promise<void>;
}

// ---- Server routes -------------------------------------------------------

/** POST /api/kb/step body: one streamed root-model step. */
export interface KbStepRequest {
  provider?: ProviderId;
  model: string;
  effort?: ReasoningEffort;
  messages: WireMessage[];
  /** Safe mode only; names must be in KB_TOOL_ALLOWLIST. */
  tools?: WireTool[];
  toolChoice?: 'auto' | 'none' | 'required';
  diffusing?: boolean;
  maxCompletionTokens?: number;
}

/** NDJSON events of /api/kb/step. */
export type KbStepEvent =
  | { t: 'text'; v: string }
  | { t: 'frame'; v: string; p: number }
  | { t: 'tool_call'; id: string; name: string; args: string }
  | { t: 'usage'; usage: MessageUsage }
  | { t: 'finish'; reason: string | null; provider: ProviderId; model: string }
  | { t: 'error'; message: string; retryable: boolean }
  /** The server substituted the provider or model (failover, unconfigured model). */
  | { t: 'warning'; message: string }
  /** Keep-alive while the model reasons or writes a tool call (no visible output yet). */
  | { t: 'ping' };

export interface KbLlmItem {
  id: string;
  system?: string;
  prompt: string;
  /** JSON schema for strict structured output. */
  schema?: Record<string, unknown>;
  maxCompletionTokens?: number;
}

/** POST /api/kb/call body. */
export type KbCallRequest =
  | { kind: 'llm'; provider?: ProviderId; model?: string; effort?: ReasoningEffort; items: KbLlmItem[] }
  | { kind: 'decide'; provider?: ProviderId; state: string; questions: DecisionQuestion[] };

export type KbCallResponse =
  | {
      kind: 'llm';
      results: { id: string; ok: boolean; text?: string; json?: unknown; error?: string; usage?: MessageUsage }[];
      provider: ProviderId;
      model: string;
    }
  | { kind: 'decide'; engine: DecisionEngine; answers: DecisionAnswer[]; usage?: MessageUsage; ms: number };

/** Tool names safe mode may send to /api/kb/step. */
export const KB_TOOL_ALLOWLIST = [
  'kb_list',
  'kb_outline',
  'kb_read',
  'kb_grep',
  'kb_search',
  'kb_neighbors',
  'kb_note',
  'kb_submit',
] as const;

// Caps enforced by the server (lib/server/kb-guard.ts) and respected by the client.
export const KB_LIMITS = {
  stepBodyBytes: 1_500_000,
  callBodyBytes: 600_000,
  llmItemsPerCall: 24,
  llmItemChars: 24_000,
  decideStateChars: 120_000,
  decideQuestions: 32,
  maxCompletionTokens: 16_384,
  /** Upper bound of KbService.list({limit}); the agent lists its whole scope with it. */
  listDocs: 100_000,
} as const;

// ---- Agent (lib/kb/agent/**, lib/kb/rlm/**) ------------------------------

export type BudgetKind = 'turns' | 'depth' | 'subcalls' | 'decisions' | 'egress' | 'wallclock' | 'tokens';

export interface KbBudgets {
  turns: number;
  depth: number;
  subcalls: number;
  decisions: number;
  /** Characters of document text sent off the device per question. */
  egressChars: number;
  wallclockMs: number;
  /** Per sub-call input cap. */
  subcallInputChars: number;
  cellCpuMs: number;
  cellMemoryBytes: number;
  observationChars: number;
}

export const LOOKUP_BUDGETS: KbBudgets = {
  turns: 10,
  depth: 1,
  subcalls: 40,
  decisions: 16,
  egressChars: 120_000,
  wallclockMs: 90_000,
  subcallInputChars: 16_000,
  cellCpuMs: 2_000,
  cellMemoryBytes: 128 * 1024 * 1024,
  observationChars: 8_000,
};

export const DEEP_BUDGETS: KbBudgets = {
  ...LOOKUP_BUDGETS,
  turns: 20,
  depth: 2,
  subcalls: 150,
  decisions: 32,
  egressChars: 600_000,
  wallclockMs: 300_000,
  subcallInputChars: 24_000,
};

export type StopReason =
  | 'done'
  | `budget:${BudgetKind}`
  | 'stuck:repeat'
  | 'stuck:no-novelty'
  | 'stuck:oscillation'
  | 'user-abort'
  | 'error';

export type RunStatus = 'ok' | 'partial' | 'abstained' | 'refused' | 'failed';

export type Verdict = 'supported' | 'partial' | 'unsupported' | 'contradicted' | 'unverified';

export interface KbCitation {
  /** 1-based display number. */
  n: number;
  docId: DocId;
  docName: string;
  start: number;
  end: number;
  quote: string;
  /** FNV-1a hex of the quote, for stale-citation detection. */
  quoteHash: string;
  locator: Locator;
  tier: AlignTier;
  verdict: Verdict;
  bboxes?: BBox[];
}

export interface EvidenceEntry {
  eid: string;
  docId: DocId;
  start: number;
  end: number;
  /** ≤300 chars. */
  quote: string;
  foundAtStep: number;
  claim?: string;
}

export interface BudgetUsage {
  turns: number;
  depth: number;
  subcalls: number;
  decisions: number;
  egressChars: number;
  elapsedMs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

export type AgentState =
  | 'idle'
  | 'precheck'
  | 'clarify'
  | 'scope'
  | 'confirm'
  | 'explore'
  | 'submit'
  | 'verify'
  | 'answer'
  | 'done'
  | 'aborted'
  | 'failed';

export type GateId = 'G0' | 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7' | 'G8' | 'G9' | 'G10' | 'G11' | 'G12' | 'G13' | 'G14' | 'G15';

/** Human-in-the-loop request, persisted by id so it survives reloads. */
export interface KbApprovalRequest {
  id: string;
  kind: 'clarify' | 'deep-scan' | 'sensitive-egress' | 'over-budget';
  title: string;
  detail: string;
  /** clarify: options to pick from (free text always allowed). */
  options?: string[];
  /** deep-scan / over-budget estimates. */
  estimate?: { docs?: number; subcalls?: number; egressChars?: number; seconds?: number };
}

export type KbApprovalResponse =
  | { id: string; type: 'approved'; scope?: 'once' | 'chat' }
  | { id: string; type: 'denied'; reason?: string }
  | { id: string; type: 'answer'; text: string }
  | { id: string; type: 'redact' };

/**
 * Events the browser agent emits; the UI folds them with applyKbEvent
 * (lib/kb/agent/apply-event.ts) into a KbRunView. Persisted to the run log.
 */
export type KbAgentEvent =
  | { t: 'run_start'; runId: string; question: string; budgets: KbBudgets; provider: ProviderId; model: string; at: number }
  | { t: 'state'; state: AgentState }
  /** Trace tree node. parentId undefined = root. */
  | { t: 'span'; id: string; parentId?: string; label: string; kind: 'turn' | 'subagent' | 'map' | 'phase'; depth: number; status: 'running' | 'done' | 'error'; detail?: string }
  | { t: 'decision'; id: string; gate: GateId; choice: string; p?: number; reason?: string; engine: DecisionEngine; ms: number }
  | { t: 'cell'; id: string; parentId?: string; turn: number; code: string; stdout?: string; error?: string; ms?: number; status: 'running' | 'done' | 'error' }
  | { t: 'primitive'; id: string; parentId?: string; fn: string; args: string; status: 'running' | 'done' | 'error'; summary?: string; ms?: number; attempt?: number }
  | { t: 'text'; v: string }
  | { t: 'frame'; v: string; p: number }
  | { t: 'citation'; citation: KbCitation }
  | { t: 'evidence'; entry: EvidenceEntry }
  | { t: 'budget'; usage: BudgetUsage; budgets: KbBudgets }
  | { t: 'egress'; chars: number; purpose: string; docIds: DocId[]; at: number }
  | { t: 'approval'; request: KbApprovalRequest }
  | { t: 'approval_resolved'; response: KbApprovalResponse }
  | { t: 'answer'; text: string; citations: KbCitation[]; status: RunStatus; unanswered?: string[] }
  | { t: 'finish'; status: RunStatus; stoppedBy: StopReason }
  | { t: 'error'; message: string };

/** Folded view of one run, stored on the assistant ChatMessage as `kb`. */
export interface KbRunView {
  runId: string;
  question: string;
  state: AgentState;
  provider?: ProviderId;
  model?: string;
  spans: Extract<KbAgentEvent, { t: 'span' }>[];
  decisions: Extract<KbAgentEvent, { t: 'decision' }>[];
  cells: Extract<KbAgentEvent, { t: 'cell' }>[];
  primitives: Extract<KbAgentEvent, { t: 'primitive' }>[];
  citations: KbCitation[];
  evidence: EvidenceEntry[];
  egress: Extract<KbAgentEvent, { t: 'egress' }>[];
  usage?: BudgetUsage;
  budgets?: KbBudgets;
  pendingApproval?: KbApprovalRequest;
  status?: RunStatus;
  stoppedBy?: StopReason;
  unanswered?: string[];
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

/** Browser-side model access used by the agent; implemented over /api/kb/* (lib/kb/rlm/gateway.ts). */
export interface ModelGateway {
  step(
    req: KbStepRequest,
    onEvent: (e: KbStepEvent) => void,
    signal?: AbortSignal,
  ): Promise<{ text: string; toolCalls: { id: string; name: string; args: string }[]; usage: MessageUsage; finishReason: string | null }>;
  llm(req: Extract<KbCallRequest, { kind: 'llm' }>, signal?: AbortSignal): Promise<Extract<KbCallResponse, { kind: 'llm' }>>;
  decide(req: Extract<KbCallRequest, { kind: 'decide' }>, signal?: AbortSignal): Promise<Extract<KbCallResponse, { kind: 'decide' }>>;
}

/** Options for one agent run (lib/kb/agent/run.ts). */
export interface KbRunOptions {
  runId: string;
  chatId: string;
  question: string;
  /** Prior turns, flattened, for follow-ups. */
  history?: { role: 'user' | 'assistant'; content: string }[];
  collectionIds: string[];
  provider?: ProviderId;
  model: string;
  effort: ReasoningEffort;
  diffusing?: boolean;
  profile: 'lookup' | 'deep';
  egressMode: EgressMode;
  service: KbService;
  gateway: ModelGateway;
  emit: (e: KbAgentEvent) => void;
  /** Resolves HiTL requests (UI). Absent = deny sensitive actions, proceed on clarify with assumptions. */
  approve?: (req: KbApprovalRequest) => Promise<KbApprovalResponse>;
  signal: AbortSignal;
}

// ---- Ingestion API exposed by the ingest worker (WS-B) -------------------

export interface IngestFile {
  name: string;
  mime: string;
  bytes: ArrayBuffer;
}

export interface KbIngestApi {
  /** Ingest files into a collection; resolves with one record per file (dedup returns the existing record). */
  ingest(files: IngestFile[], collectionId: string, onProgress?: (p: IngestProgress) => void): Promise<KbDocRecord[]>;
  /** Resume docs left in a non-terminal status (reload mid-ingest). */
  resume(onProgress?: (p: IngestProgress) => void): Promise<KbDocRecord[]>;
  cancel(docId: DocId): Promise<void>;
}

/*
 * Module entry points (who exports what):
 *   WS-A  lib/ai/model-client.ts        getProvider(id?), streamModelStep(req), completeChat(req)
 *         lib/ai/decision.ts            getDecisionProvider(provider?)
 *         app/api/kb/step|call/route.ts
 *   WS-B  lib/kb/store/index.ts         createBrowserStore(): KbStore; createMemoryStore(): KbStore
 *         lib/kb/ingest/pipeline.ts     ingestFile(store, file: IngestFile, collectionId, opts): Promise<KbDocRecord>
 *         lib/kb/ingest/ingest.worker.ts  Comlink.expose(KbIngestApi)
 *   WS-C  lib/kb/service/kb-service.ts  createKbService(store: KbStore, opts?): KbService
 *         lib/kb/service/kb.worker.ts   Comlink.expose(KbService)
 *   WS-D  lib/kb/agent/run.ts           runKbAgent(opts: KbRunOptions): Promise<KbRunView>
 *         lib/kb/rlm/gateway.ts         createHttpGateway(fetchImpl?): ModelGateway
 *         lib/kb/agent/apply-event.ts   applyKbEvent(view, event): KbRunView (coordinator wrote it)
 *   WS-E  lib/kb/client.ts              getKbClient(): { service: KbService; ingest: KbIngestApi } (main-thread façade over the workers)
 *         lib/kb/agent/use-kb-agent.ts  React binding used by the chat controller
 */
