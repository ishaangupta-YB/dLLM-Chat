// Run log: every agent event is appended before the agent acts on the
// transition it describes, and every external call's result is cached by a
// deterministic stepId. A reload rebuilds the view by replaying events and
// resumes by re-running the deterministic agent against the cache, so no
// completed call is re-issued (Workflow SDK durability, report §2).
// Implementations: in-memory (tests, Node) and Dexie over WS-B's openKbDb()
// tables runs / events / toolResults (+ chatMemory, kbMemory, egress,
// pendingApprovals adapters below).
import type { AgentState, KbAgentEvent, KbApprovalRequest, KbApprovalResponse, RunStatus } from '../contracts';
import type { KbDatabase } from '../store/db';
import type { StepCache } from '../rlm/cache';
import type { ChatMemoryData, ChatMemoryStore } from '../memory/chat-memory';
import type { KbMemoryStore, KbNote } from '../memory/kb-memory';
import type { EgressRecord, EgressSink } from '../privacy/egress-ledger';

export interface RunInfo {
  runId: string;
  chatId: string;
  question: string;
  state: AgentState;
  status?: RunStatus;
  /** Settings frozen at run start (model, effort, budgets, scope, egress mode). */
  settings: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface RunLog {
  /** Append one event (in order). */
  append(runId: string, event: KbAgentEvent): Promise<void>;
  /** All events of a run, in order. */
  load(runId: string): Promise<KbAgentEvent[]>;
  /** Cached result of an external call by stepId. */
  getCached<T = unknown>(stepId: string): Promise<T | undefined>;
  putCached(stepId: string, value: unknown, meta?: { runId: string; tool: string }): Promise<void>;
  putRun(run: RunInfo): Promise<void>;
  getRun(runId: string): Promise<RunInfo | undefined>;
  /** Runs not in a terminal state, newest first (offer "Resume"). */
  unfinished(chatId?: string): Promise<RunInfo[]>;
  /** HiTL requests persisted by id so they survive reloads. */
  putApproval(runId: string, chatId: string, request: KbApprovalRequest, response?: KbApprovalResponse): Promise<void>;
  getApproval(id: string): Promise<{ request: KbApprovalRequest; response?: KbApprovalResponse } | undefined>;
  deleteRun(runId: string): Promise<void>;
}

const TERMINAL: AgentState[] = ['done', 'aborted', 'failed'];

/** Adapt a run log to the step cache interface used by the orchestrator and gates. */
export function runLogCache(log: RunLog, runId: string): StepCache {
  return {
    get: (stepId) => log.getCached(stepId),
    put: (stepId, value) => log.putCached(stepId, value, { runId, tool: 'step' }),
  };
}

export class MemoryRunLog implements RunLog {
  readonly events = new Map<string, KbAgentEvent[]>();
  readonly cache = new Map<string, unknown>();
  readonly runs = new Map<string, RunInfo>();
  readonly approvals = new Map<string, { runId: string; request: KbApprovalRequest; response?: KbApprovalResponse }>();
  async append(runId: string, event: KbAgentEvent) {
    const list = this.events.get(runId) ?? [];
    list.push(structuredClone(event));
    this.events.set(runId, list);
  }
  async load(runId: string) {
    return structuredClone(this.events.get(runId) ?? []);
  }
  async getCached<T>(stepId: string) {
    return this.cache.has(stepId) ? (structuredClone(this.cache.get(stepId)) as T) : undefined;
  }
  async putCached(stepId: string, value: unknown) {
    this.cache.set(stepId, structuredClone(value));
  }
  async putRun(run: RunInfo) {
    this.runs.set(run.runId, structuredClone(run));
  }
  async getRun(runId: string) {
    const r = this.runs.get(runId);
    return r ? structuredClone(r) : undefined;
  }
  async unfinished(chatId?: string) {
    return [...this.runs.values()].filter((r) => !TERMINAL.includes(r.state) && (!chatId || r.chatId === chatId)).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async putApproval(runId: string, _chatId: string, request: KbApprovalRequest, response?: KbApprovalResponse) {
    this.approvals.set(request.id, { runId, request, response });
  }
  async getApproval(id: string) {
    return this.approvals.get(id);
  }
  async deleteRun(runId: string) {
    this.events.delete(runId);
    this.runs.delete(runId);
  }
}

/** Run log over the shared `dllm-kb` IndexedDB (lib/kb/store/db.ts openKbDb()). */
export class DexieRunLog implements RunLog {
  private seq = new Map<string, number>();
  constructor(private readonly db: KbDatabase) {}

  private async nextSeq(runId: string): Promise<number> {
    let n = this.seq.get(runId);
    if (n == null) {
      const last = await this.db.events.where('runId').equals(runId).last();
      n = last ? last.seq : -1;
    }
    n++;
    this.seq.set(runId, n);
    return n;
  }

  async append(runId: string, event: KbAgentEvent) {
    const seq = await this.nextSeq(runId);
    await this.db.events.put({ runId, seq, kind: event.t, event, at: Date.now() });
  }
  async load(runId: string) {
    const rows = await this.db.events.where('runId').equals(runId).sortBy('seq');
    return rows.map((r) => r.event).filter((e): e is KbAgentEvent => !!e);
  }
  async getCached<T>(stepId: string) {
    const row = await this.db.toolResults.get(stepId);
    return row ? (row.result as T) : undefined;
  }
  async putCached(stepId: string, value: unknown, meta?: { runId: string; tool: string }) {
    await this.db.toolResults.put({ stepId, runId: meta?.runId ?? '', tool: meta?.tool ?? 'step', args: '', result: value, at: Date.now() });
  }
  async putRun(run: RunInfo) {
    await this.db.runs.put({ runId: run.runId, chatId: run.chatId, question: run.question, state: run.state, status: run.status, settings: run.settings, createdAt: run.createdAt, updatedAt: run.updatedAt });
  }
  async getRun(runId: string) {
    return (await this.db.runs.get(runId)) as RunInfo | undefined;
  }
  async unfinished(chatId?: string) {
    const rows = chatId ? await this.db.runs.where('chatId').equals(chatId).toArray() : await this.db.runs.toArray();
    return (rows as RunInfo[]).filter((r) => !TERMINAL.includes(r.state)).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async putApproval(runId: string, chatId: string, request: KbApprovalRequest, response?: KbApprovalResponse) {
    await this.db.pendingApprovals.put({ id: request.id, runId, chatId, request, response, createdAt: Date.now(), ...(response ? { resolvedAt: Date.now() } : {}) });
  }
  async getApproval(id: string) {
    const r = await this.db.pendingApprovals.get(id);
    return r ? { request: r.request, response: r.response } : undefined;
  }
  async deleteRun(runId: string) {
    await this.db.transaction('rw', this.db.events, this.db.toolResults, this.db.runs, this.db.pendingApprovals, async () => {
      await this.db.events.where('runId').equals(runId).delete();
      await this.db.toolResults.where('runId').equals(runId).delete();
      await this.db.pendingApprovals.where('runId').equals(runId).delete();
      await this.db.runs.delete(runId);
    });
    this.seq.delete(runId);
  }
}

/** chatMemory table adapter (scratchpad stored as JSON text). */
export class DexieChatMemoryStore implements ChatMemoryStore {
  constructor(private readonly db: KbDatabase) {}
  async get(chatId: string): Promise<ChatMemoryData | undefined> {
    const r = await this.db.chatMemory.get(chatId);
    if (!r) return undefined;
    let scratchpad: Record<string, string> = {};
    try {
      scratchpad = r.scratchpad ? (JSON.parse(r.scratchpad) as Record<string, string>) : {};
    } catch {
      scratchpad = { notes: r.scratchpad };
    }
    return { chatId, scratchpad, evidence: r.evidence, updatedAt: r.updatedAt };
  }
  async put(d: ChatMemoryData) {
    await this.db.chatMemory.put({ chatId: d.chatId, scratchpad: JSON.stringify(d.scratchpad), evidence: d.evidence, updatedAt: d.updatedAt });
  }
  async delete(chatId: string) {
    await this.db.chatMemory.delete(chatId);
  }
}

/** kbMemory table adapter (kind 'note'; library key stored as collectionId). */
export class DexieKbMemoryStore implements KbMemoryStore {
  constructor(private readonly db: KbDatabase) {}
  async list(library: string): Promise<KbNote[]> {
    const rows = await this.db.kbMemory.where('collectionId').equals(library).toArray();
    return rows.filter((r) => r.kind === 'note').map((r) => ({ library, key: r.key, text: r.text, spans: r.spans ?? [], updatedAt: r.updatedAt }));
  }
  async put(n: KbNote) {
    await this.db.kbMemory.put({ id: `${n.library}:note:${n.key}`, collectionId: n.library, kind: 'note', key: n.key, text: n.text, spans: n.spans, updatedAt: n.updatedAt });
  }
  async remove(library: string, key: string) {
    await this.db.kbMemory.delete(`${library}:note:${key}`);
  }
}

/** egress table adapter. */
export function dexieEgressSink(db: KbDatabase, chatId: string): EgressSink {
  return {
    put: async (r: EgressRecord & { runId: string }) => {
      await db.egress.add({ runId: r.runId, chatId, chars: r.chars, purpose: r.purpose, docIds: r.docIds, at: r.at });
    },
  };
}
