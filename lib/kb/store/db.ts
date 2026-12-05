// The `dllm-kb` IndexedDB database (Dexie 4). One versioned schema for the
// whole KB, including the tables the agent (WS-D) and UI (WS-E) use later, so
// nobody has to migrate it mid-build. Large payloads (original files, canon
// text over ~1 MB, big index segments) live in OPFS (see opfs.ts) and are
// referenced from here by key; on browsers without OPFS they go to `blobs`.
//
// Schema changes: add a new `this.version(n + 1).stores({...})` block below
// (never edit an old one) and note it in docs/kb/HANDOFF.md.
import { Dexie, type Table } from 'dexie';
import type { AgentState, EvidenceEntry, KbAgentEvent, KbApprovalRequest, KbApprovalResponse, KbCollection, KbDocRecord, RunStatus } from '../contracts';
import type { Block, DocId, Span } from '../types';

export const KB_DB_NAME = 'dllm-kb';

// ---- Rows owned by the store (WS-B) --------------------------------------

/** A block as stored: its text is recovered from the canon text by [start, end). */
export type StoredBlock = Omit<Block, 'text' | 'docId'>;

/**
 * Canonical text of one document. Small docs keep `text` and `blocks` inline;
 * larger ones (JSON over CANON_INLINE_MAX) keep a JSON payload in the blob
 * store under `blobKey`, written before this row is updated (manifest swap).
 */
export interface CanonRow {
  docId: DocId;
  chars: number;
  text?: string;
  blocks?: StoredBlock[];
  blobKey?: string;
  updatedAt: number;
}

/**
 * Named index segment (`<kind>:<docId>[:<suffix>]`, e.g. `bm25:<docId>`,
 * `chunks:<docId>`, `meta:<docId>`, vectors from WS-C). `docId` is parsed from
 * the name so deleteDoc can drop every segment of a document.
 */
export interface SegmentRow {
  name: string;
  docId?: DocId;
  type: 'string' | 'binary';
  bytes: number;
  inline?: string | ArrayBuffer;
  blobKey?: string;
  updatedAt: number;
}

/** IndexedDB fallback for the blob store when OPFS is unavailable. */
export interface BlobRow {
  key: string;
  data: ArrayBuffer;
  type: string;
  updatedAt: number;
}

// ---- Rows for the agent and UI (declared now, written by WS-D / WS-E) -------

/**
 * One agent run. `runId = chatId + ':' + userMessageId` (deterministic, so a
 * reload cannot start a duplicate run). `settings` are the turn settings frozen
 * at start (model, effort, budgets, scope) and reused on resume.
 */
export interface RunRecord {
  runId: string;
  chatId: string;
  question: string;
  state: AgentState;
  status?: RunStatus;
  settings: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

/**
 * Append-only run log, written before acting on each transition; a reload
 * rebuilds the run by replaying it. Primary key [runId+seq].
 */
export interface RunEventRecord {
  runId: string;
  seq: number;
  kind: string;
  /** The UI event, when the entry is one (folded with applyKbEvent). */
  event?: KbAgentEvent;
  input?: unknown;
  output?: unknown;
  at: number;
}

/** Cached tool/primitive results keyed by stepId = hash(runId, seq, tool, canonicalArgs). */
export interface ToolResultRecord {
  stepId: string;
  runId: string;
  tool: string;
  args: string;
  result: unknown;
  at: number;
}

/** Privacy ledger: every character of document text sent off the device. */
export interface EgressRecord {
  id?: number;
  runId: string;
  chatId: string;
  chars: number;
  purpose: string;
  docIds: DocId[];
  at: number;
}

/** Chat-scoped working memory: scratchpad (≤2 KB) and the evidence ledger. Deleted with the chat. */
export interface ChatMemoryRecord {
  chatId: string;
  scratchpad: string;
  evidence: EvidenceEntry[];
  updatedAt: number;
}

/** KB-scoped memory shared across chats: doc summaries (versioned by content hash) and entity notes pointing at spans. */
export interface KbMemoryRecord {
  id: string;
  collectionId: string;
  kind: 'summary' | 'entity' | 'note';
  /** Entity name or summary key; unique per collection with `kind`. */
  key: string;
  docId?: DocId;
  /** sha256 of the doc when the entry was written (stale when it changes). */
  contentHash?: string;
  text: string;
  spans?: Span[];
  updatedAt: number;
}

/** Human-in-the-loop requests, persisted by call id so they survive reloads. */
export interface PendingApprovalRecord {
  id: string;
  runId: string;
  chatId: string;
  request: KbApprovalRequest;
  response?: KbApprovalResponse;
  createdAt: number;
  resolvedAt?: number;
}

export class KbDatabase extends Dexie {
  declare collections: Table<KbCollection, string>;
  declare docs: Table<KbDocRecord, string>;
  declare canon: Table<CanonRow, string>;
  declare segments: Table<SegmentRow, string>;
  declare blobs: Table<BlobRow, string>;
  declare runs: Table<RunRecord, string>;
  declare events: Table<RunEventRecord, [string, number]>;
  declare toolResults: Table<ToolResultRecord, string>;
  declare egress: Table<EgressRecord, number>;
  declare chatMemory: Table<ChatMemoryRecord, string>;
  declare kbMemory: Table<KbMemoryRecord, string>;
  declare pendingApprovals: Table<PendingApprovalRecord, string>;

  constructor(name = KB_DB_NAME, deps?: { indexedDB: IDBFactory; IDBKeyRange: typeof IDBKeyRange }) {
    super(name, deps);
    this.version(1).stores({
      // Library
      collections: 'id, updatedAt',
      docs: 'id, collectionId, sha256, status, [collectionId+sha256], updatedAt',
      canon: 'docId',
      segments: 'name, docId',
      blobs: 'key',
      // Agent runs (WS-D)
      runs: 'runId, chatId, updatedAt',
      events: '[runId+seq], runId',
      toolResults: 'stepId, runId',
      egress: '++id, runId, chatId, at',
      // Memory and HiTL (WS-D)
      chatMemory: 'chatId',
      kbMemory: 'id, collectionId, docId, [collectionId+kind+key]',
      pendingApprovals: 'id, runId, chatId',
    });
  }
}

const open = new Map<string, KbDatabase>();

/**
 * The shared `dllm-kb` database (one handle per name per realm). Other
 * workstreams use it for the agent tables: `openKbDb().runs`, `.events`, ...
 * Pass `deps` to run against fake-indexeddb in tests.
 */
export function openKbDb(opts: { name?: string; deps?: { indexedDB: IDBFactory; IDBKeyRange: typeof IDBKeyRange } } = {}): KbDatabase {
  const name = opts.name ?? KB_DB_NAME;
  let db = open.get(name);
  if (!db) {
    db = new KbDatabase(name, opts.deps);
    open.set(name, db);
    db.on('close', () => open.delete(name));
  }
  return db;
}

/** Close and forget a handle (tests, or before deleting the database). */
export function closeKbDb(name = KB_DB_NAME): void {
  open.get(name)?.close();
  open.delete(name);
}
