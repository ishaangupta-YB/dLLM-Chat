// The RLM agent loop (rlm-ig engine/agent.py, adapted to JS cells in QuickJS
// and to a document library). One model step per turn, one ```js block per
// reply, run in the agent's VM; observations are clipped in the middle,
// wrapped as untrusted data, and end with the per-turn footer.
//
//   compile errors     answered at once and not counted as a turn (≤3 per agent)
//   2 syntax errors    in a row, or a weak model: safe mode = strict tool calls
//                      over the same primitives (KB_TOOL_ALLOWLIST)
//   out of turns       one grace turn: "submit from what you have"
//   budget spent       root only gets one grace call; sub-agents fail upward
//   repeat             identical code served from cache; second repeat → stuck:repeat
//   oscillation        A→B→A→B turn signatures → stuck:oscillation
//   no novelty         2 empty turns nudge, 3 force the final turn
//   runaway reply      streamed text >80k or a repeated tail ≥600 chars is cut
//   long history       root: older turns are replaced by a deterministic summary
//                      (compact.ts); the system prompt and opening never change
//   over budget        root: with an approver, ask once per budget kind to extend
//                      it (HiTL #4); denied → grace call as above
// Every model step is keyed by a deterministic stepId in the step cache, so a
// resumed run replays without re-issuing calls.
import type { ProviderId, WireMessage, WireTool } from '@/lib/ai/types';
import type { ReasoningEffort } from '@/lib/types';
import type { BudgetKind, DocSummary, EgressMode, KbAgentEvent, KbBudgets, KbService, ModelGateway, SpanText, StopReason } from '../contracts';
import { KB_TOOL_ALLOWLIST } from '../contracts';
import type { CitationRegistry } from '../cite/registry';
import type { GateContext } from '../decide/gates';
import { g11Injection, g12Stuck } from '../decide/gates';
import { g15Effort, type Complexity } from '../decide/local-rules';
import type { PiiRedactor } from '../guard/pii';
import { wrapDoc } from '../guard/spotlight';
import type { ChatScratchpad } from '../memory/chat-memory';
import type { StepCache } from './cache';
import { buildSummary, COMPACT_SYSTEM, COMPACTION_DEFAULTS, compactPrompt, definitionOf, estimateTokens, findCut, historyChars, summaryDocChars, transcriptOf, type CompactionOptions, type TurnRecord } from './compact';
import { ActionTracker, EvidenceLedger, NoveltyTracker, turnSignature } from './evidence';
import { hashOf, seedFrom } from './hash';
import { BudgetExceeded, type BudgetLedger } from './ledger';
import { Primitives, type SpawnRequest } from './primitives';
import * as P from './prompts';
import { validateJson, type JsonSchema } from './schema';
import { clipMiddle, extractCode, looksRunaway } from './text';
import type { CellResult, HostReply, RlmVm, VmFactory } from './vm';
import { tokensIn } from '../cite/registry';
import { NOT_FOUND_RE as NOT_FOUND } from '../cite/verify';

export interface OrchestratorDeps {
  runId: string;
  service: KbService;
  docs: readonly DocSummary[];
  kbSummary: string;
  gateway: ModelGateway;
  ledger: BudgetLedger;
  budgets: KbBudgets;
  evidence: EvidenceLedger;
  registry: CitationRegistry;
  cache: StepCache;
  provider?: ProviderId;
  model: string;
  subModel?: string;
  effort: ReasoningEffort;
  complexity: Complexity;
  diffusing?: boolean;
  egressMode: EgressMode;
  redactor: PiiRedactor;
  scratchpad: ChatScratchpad;
  emit: (e: KbAgentEvent) => void;
  vmFactory: VmFactory;
  gates: GateContext;
  signal: AbortSignal;
  now: () => number;
  /** Start in tool-call mode (model known to write poor JavaScript). */
  weakModel?: boolean;
  /** Root opening extras. */
  hints?: P.OpeningInput['hints'];
  recall?: string;
  maxCompletionTokens?: number;
  /** Root-context compaction (default on, see compact.ts); false turns it off. */
  compaction?: CompactionOptions | false;
  /**
   * Over-budget approval (HiTL #4): asked by the root when `kind` would stop
   * the run. Returns the old and new limit when the user allowed an extension
   * (the ledger is already extended), or null. Absent = no approver: budgets
   * stop the run as before.
   */
  requestBudget?: (kind: BudgetKind) => Promise<{ from: number; to: number } | null>;
}

/** Budgets the root may ask the user to extend. Depth and decisions stay fixed. */
export const EXTENDABLE_BUDGETS: readonly BudgetKind[] = ['turns', 'subcalls', 'egress', 'wallclock', 'tokens'];

function extendedNote(kind: BudgetKind, to: number): string {
  const n = (x: number) => x.toLocaleString('en-US');
  const what =
    kind === 'turns' ? `${n(to)} turns` : kind === 'subcalls' ? `${n(to)} sub-calls` : kind === 'egress' ? `${n(to)} characters` : kind === 'wallclock' ? `${Math.round(to / 1000)} s` : `${n(to)} tokens`;
  const name = kind === 'wallclock' ? 'time' : kind === 'subcalls' ? 'sub-call' : kind === 'tokens' ? 'token' : kind === 'turns' ? 'turn' : 'egress';
  return `\n\n(The user allowed more budget for this question: the ${name} limit is now ${what}. Continue, and submit as soon as you can.)`;
}

const k1 = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export interface RootSubmission {
  answer: string;
  citations: string[];
  status: 'ok' | 'partial';
  unanswered: string[];
}

export interface AgentResult {
  status: 'ok' | 'partial' | 'failed';
  value: unknown;
  /** Root: the validated submission (absent when the agent never submitted). */
  submission?: RootSubmission;
  stoppedBy: StopReason;
  turns: number;
  error?: string;
  safeMode: boolean;
}

export interface RootHooks {
  /** Verify a valid root submission. Return feedback to get (at most) one repair turn. */
  onSubmit?: (s: RootSubmission, info: { repairsLeft: number }) => Promise<{ accept: true } | { accept: false; feedback: string }>;
}

interface AgentSpec {
  id: string;
  depth: number;
  task: string;
  maxTurns: number;
  context?: SpanText[];
  schema?: JsonSchema;
  parentSpanId?: string;
  hooks?: RootHooks;
}


/** Validate a root submit() value. */
export function validateRootSubmission(value: unknown, registry: CitationRegistry): { ok: true; value: RootSubmission } | { ok: false; problems: string[]; salvage: RootSubmission } {
  const v = typeof value === 'string' ? { answer: value } : value;
  const problems: string[] = [];
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    return { ok: false, problems: ['submit() expects an object {answer, citations, status, unanswered}'], salvage: { answer: String(value ?? ''), citations: [], status: 'partial', unanswered: [] } };
  }
  const o = v as Record<string, unknown>;
  const answer = typeof o.answer === 'string' ? o.answer.trim() : '';
  if (!answer) problems.push('answer must be a non-empty string');
  const cits = Array.isArray(o.citations) ? o.citations.filter((c): c is string => typeof c === 'string').map((c) => c.replace(/^\[|\]$/g, '').trim()) : [];
  if (o.citations !== undefined && !Array.isArray(o.citations)) problems.push('citations must be an array of tokens like "[c1]"');
  const status = o.status === 'partial' ? 'partial' : 'ok';
  if (o.status !== undefined && o.status !== 'ok' && o.status !== 'partial') problems.push('status must be "ok" or "partial"');
  const unanswered = Array.isArray(o.unanswered) ? o.unanswered.filter((u): u is string => typeof u === 'string').slice(0, 10) : [];
  const unknown = registry.unknownTokens(answer, cits);
  if (unknown.length) problems.push(`${unknown.map((t) => `[${t}]`).join(', ')} ${unknown.length === 1 ? 'was' : 'were'} never returned by cite(); only tokens cite() returned are accepted`);
  const used = new Set([...tokensIn(answer), ...cits].filter((t) => registry.has(t)));
  if (answer && !used.size && status === 'ok' && !unanswered.length && !NOT_FOUND.test(answer)) {
    problems.push('the answer cites nothing: call cite() on the passages that state each fact and put the tokens in the answer, or set status "partial" and list what is missing in unanswered');
  }
  // Tokens used in the answer but missing from citations are added (not an error).
  const citations = [...new Set([...tokensIn(answer), ...cits])].filter((t) => registry.has(t)).map((t) => `[${t}]`);
  const salvage: RootSubmission = { answer: answer.replace(/\[(c\d+)\]/g, (m, t: string) => (registry.has(t) ? m : '')), citations, status: 'partial', unanswered };
  if (problems.length) return { ok: false, problems, salvage };
  return { ok: true, value: { answer, citations, status, unanswered } };
}

// ---- safe mode tools -----------------------------------------------------------
const str = { type: 'string' } as const;
const int = { type: 'integer' } as const;
const tool = (name: (typeof KB_TOOL_ALLOWLIST)[number], description: string, properties: Record<string, unknown>, required: string[]): WireTool => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});
export const SAFE_TOOLS: WireTool[] = [
  tool('kb_list', 'List documents in scope.', { filter: str }, []),
  tool('kb_outline', 'Heading tree of a document.', { docId: str }, ['docId']),
  tool('kb_read', 'Read part of a document by offsets, page or section.', { docId: str, start: int, end: int, page: int, section: str }, ['docId']),
  tool('kb_grep', 'Exact or regex search with offsets.', { pattern: str, docs: { type: 'array', items: str }, literal: { type: 'boolean' } }, ['pattern']),
  tool('kb_search', 'Ranked search (bm25, semantic or hybrid).', { query: str, mode: { type: 'string', enum: ['bm25', 'semantic', 'hybrid'] }, k: int, docs: { type: 'array', items: str } }, ['query']),
  tool('kb_neighbors', 'Blocks around a span.', { docId: str, start: int, end: int, before: int, after: int }, ['docId', 'start', 'end']),
  tool('kb_note', 'Keep a short note for later turns (2 KB total); omit value to remove.', { key: str, value: str }, ['key']),
  tool(
    'kb_submit',
    'Finish with the answer. Put the cite tokens of the hits that support each sentence right after it.',
    { answer: str, citations: { type: 'array', items: str }, status: { type: 'string', enum: ['ok', 'partial'] }, unanswered: { type: 'array', items: str } },
    ['answer', 'citations', 'status', 'unanswered'],
  ),
];

function safeCall(name: string, args: Record<string, unknown>): { fn: string; args: unknown[] } | null {
  const docs = Array.isArray(args.docs) ? args.docs : undefined;
  switch (name) {
    case 'kb_list':
      return { fn: 'kb.list', args: [{ filter: args.filter ?? null }] };
    case 'kb_outline':
      return { fn: 'kb.outline', args: [args.docId] };
    case 'kb_read': {
      const range = typeof args.page === 'number' ? { page: args.page } : typeof args.section === 'string' ? { section: args.section } : typeof args.start === 'number' ? { start: args.start, end: typeof args.end === 'number' ? args.end : (args.start as number) + 4000 } : null;
      return { fn: 'kb.read', args: [args.docId, range, {}] };
    }
    case 'kb_grep':
      return { fn: 'kb.grep', args: [args.pattern, { docs, literal: args.literal }] };
    case 'kb_search': {
      const mode = args.mode === 'bm25' || args.mode === 'semantic' ? args.mode : 'hybrid';
      return { fn: `kb.${mode}`, args: [args.query, { docs, k: args.k }] };
    }
    case 'kb_neighbors':
      return { fn: 'kb.neighbors', args: [{ docId: args.docId, start: args.start, end: args.end }, { before: args.before, after: args.after }] };
    case 'kb_note':
      return { fn: 'note', args: [args.key, typeof args.value === 'string' ? args.value : null, typeof args.value === 'string' ? 'set' : 'remove'] };
    case 'kb_submit':
      return { fn: 'submit', args: [{ answer: args.answer, citations: args.citations, status: args.status, unanswered: args.unanswered }] };
  }
  return null;
}

// ---- orchestrator -------------------------------------------------------------------

export class RlmOrchestrator {
  private readonly d: OrchestratorDeps;
  private children = new Map<string, number>();
  /** Server substitution warnings already shown (one span each). */
  private warned = new Set<string>();
  private consecutiveErrors = 0;

  constructor(deps: OrchestratorDeps) {
    this.d = deps;
  }

  /** Run the root agent on the question. */
  runRoot(task: string, hooks: RootHooks = {}, parentSpanId?: string): Promise<AgentResult> {
    return this.runAgent({ id: '0', depth: 0, task, maxTurns: this.d.budgets.turns, hooks, parentSpanId });
  }

  private footer(turn: number, maxTurns: number, started: number): string {
    const u = this.d.ledger.usage();
    return P.footer({ turn, maxTurns, seconds: (this.d.now() - started) / 1000, calls: u.subcalls, maxCalls: this.d.budgets.subcalls, egress: u.egressChars, maxEgress: this.d.budgets.egressChars });
  }

  private spawn = async (req: SpawnRequest, parent: AgentSpec): Promise<HostReply> => {
    const n = (this.children.get(parent.id) ?? 0) + 1;
    this.children.set(parent.id, n);
    const child: AgentSpec = {
      id: `${parent.id}.${n}`,
      depth: parent.depth + 1,
      task: req.task,
      maxTurns: Math.min(6, this.d.budgets.turns),
      context: req.spans,
      schema: req.schema,
      parentSpanId: req.parentId,
    };
    try {
      this.d.ledger.checkDepth(child.depth);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    const r = await this.runAgent(child);
    if (r.status === 'failed') return { ok: false, error: `the sub-agent failed: ${r.error ?? r.stoppedBy}` };
    return { ok: true, value: r.value };
  };

  private async runAgent(spec: AgentSpec): Promise<AgentResult> {
    const d = this.d;
    const prefix = `${d.runId}:a${spec.id}`;
    const agentSpan = `${prefix}`;
    const started = d.now();
    const root = spec.depth === 0;
    d.emit({ t: 'span', id: agentSpan, parentId: spec.parentSpanId, label: root ? 'Exploring the library' : `Sub-agent: ${spec.task.slice(0, 80)}`, kind: root ? 'phase' : 'subagent', depth: spec.depth, status: 'running' });

    const actions = new ActionTracker();
    const novelty = new NoveltyTracker();
    const contextChars = spec.context?.reduce((n, s) => n + s.text.length, 0) ?? 0;
    const prims = new Primitives({
      runId: d.runId,
      agentId: spec.id,
      depth: spec.depth,
      service: d.service,
      docs: d.docs,
      ledger: d.ledger,
      budgets: d.budgets,
      evidence: d.evidence,
      registry: d.registry,
      actions,
      gateway: d.gateway,
      cache: d.cache,
      provider: d.provider,
      subModel: d.subModel,
      egressMode: d.egressMode,
      redactor: d.redactor,
      scratchpad: d.scratchpad,
      ownContextChars: root ? d.docs.reduce((n, x) => n + x.chars, 0) : contextChars,
      emit: d.emit,
      spawn: (req) => this.spawn(req, spec),
      injectionGate: async (snips) => {
        const r = await g11Injection(d.gates, snips.map((s) => ({ ...s, docId: s.key.split(':')[0] })));
        return new Set(r.value.flagged);
      },
      signal: d.signal,
      now: d.now,
    });
    // Child spans are only usable if seen: register the context as evidence.
    for (const s of spec.context ?? []) d.evidence.add(s, 0);

    let vm: RlmVm | null = null;
    const makeVm = () =>
      d.vmFactory(prims.host, {
        cpuMs: d.budgets.cellCpuMs,
        memoryBytes: d.budgets.cellMemoryBytes,
        seed: seedFrom(`${d.runId}:${spec.id}`),
        ...(spec.context ? { globals: { context: spec.context } } : {}),
      });

    const opening = P.opening({
      task: spec.task,
      kbSummary: d.kbSummary,
      budgets: d.budgets,
      maxTurns: spec.maxTurns,
      depth: spec.depth,
      maxDepth: d.budgets.depth,
      observationChars: d.budgets.observationChars,
      contextSummary: spec.context
        ? `${spec.context.length} passage${spec.context.length === 1 ? '' : 's'} (array of {docId, docName, start, end, text}), ${contextChars.toLocaleString('en-US')} characters`
        : undefined,
      hints: root ? d.hints : undefined,
      recall: root ? d.recall : undefined,
      schema: spec.schema,
      root,
      problems: d.egressMode === 'local' ? ['local-only library: llm(), llm_map() and rlm() are disabled.'] : undefined,
    });
    const messages: WireMessage[] = [
      { role: 'system', content: P.SYSTEM },
      { role: 'user', content: opening },
    ];
    let safeMode = !!d.weakModel;
    if (safeMode) (messages[1] as { content: string }).content += `\n\n${P.SAFE_MODE_SWITCH}`;

    let step = 0;
    let turnsCounted = 0;
    let final = false;
    let forced: StopReason | null = null;
    let graced = false;
    let syntaxStreak = 0;
    let compileRefunds = 0;
    let proseReplies = 0;
    let lastProse = '';
    let submitRejects = 0;
    let repairs = 0;
    let extraTurn = false;
    let flagCount = 0;

    // ---- compaction state (root only) -------------------------------------------------
    const compaction = root && d.compaction !== false ? { ...COMPACTION_DEFAULTS, ...(d.compaction ?? {}) } : null;
    /** Assistant message → what its turn did. */
    const records = new Map<WireMessage, TurnRecord>();
    /** Every turn compacted so far, oldest first. */
    const compacted: TurnRecord[] = [];
    const errors: string[] = [];
    const varDefs = new Map<string, { turn: number; from?: string }>();
    const markers = new WeakSet<WireMessage>();
    let compactions = 0;
    const noteError = (e: string) => {
      const t = e.replace(/\s+/g, ' ').trim().slice(0, 240);
      if (!t || errors.includes(t)) return;
      errors.push(t);
      if (errors.length > 20) errors.shift();
    };
    const record = (msg: WireMessage, r: TurnRecord) => {
      if (!compaction) return;
      records.set(msg, r);
      if (r.error) noteError(`turn ${r.turn}: ${r.error}`);
      for (const v of r.newVars) varDefs.set(v, { turn: r.turn, from: r.code ? definitionOf(v, r.code) : undefined });
    };
    const askedBudget = new Set<BudgetKind>();
    /** Over-budget approval (root, once per kind). True when the budget was extended. */
    const extendBudget = async (kind: BudgetKind): Promise<boolean> => {
      if (!root || !d.requestBudget || d.signal.aborted || askedBudget.has(kind) || !EXTENDABLE_BUDGETS.includes(kind)) return false;
      askedBudget.add(kind);
      const r = await d.requestBudget(kind);
      if (!r || d.signal.aborted) return false;
      if (kind === 'turns') spec.maxTurns = Math.max(spec.maxTurns + 1, d.budgets.turns);
      appendToLast(extendedNote(kind, kind === 'turns' ? spec.maxTurns : r.to));
      return true;
    };

    const finish = (r: Omit<AgentResult, 'turns' | 'safeMode'>): AgentResult => {
      vm?.dispose();
      d.emit({ t: 'span', id: agentSpan, parentId: spec.parentSpanId, label: root ? 'Explored the library' : `Sub-agent: ${spec.task.slice(0, 80)}`, kind: root ? 'phase' : 'subagent', depth: spec.depth, status: r.status === 'failed' ? 'error' : 'done', detail: `${turnsCounted} turn${turnsCounted === 1 ? '' : 's'} · ${r.stoppedBy}` });
      return { ...r, turns: turnsCounted, safeMode };
    };
    const pushUser = (text: string) => messages.push({ role: 'user', content: text });
    const appendToLast = (text: string) => {
      const last = messages[messages.length - 1];
      if (last.role === 'user' || last.role === 'tool') (last as { content: string }).content += text;
      else pushUser(text.trimStart());
    };
    const forceFinal = (reason: StopReason, text: string) => {
      if (final) return;
      final = true;
      forced = reason;
      if (text) appendToLast(text);
    };
    const bestPartial = (stoppedBy: StopReason): AgentResult => {
      if (!root) return finish({ status: 'failed', value: null, stoppedBy, error: `did not submit an answer (${stoppedBy})` });
      return finish({ status: 'partial', value: null, stoppedBy });
    };
    /** Accept a submission (root goes through verification with ≤1 repair). */
    const accept = async (value: unknown): Promise<AgentResult | 'repair'> => {
      if (!root) {
        const status = forced ? 'partial' : 'ok';
        return finish({ status, value: d.redactor.restoreDeep(value), stoppedBy: forced ?? 'done' });
      }
      const sub = value as RootSubmission;
      if (spec.hooks?.onSubmit) {
        const r = await spec.hooks.onSubmit(sub, { repairsLeft: 1 - repairs });
        if (!r.accept && repairs < 1 && !d.signal.aborted) {
          repairs++;
          extraTurn = true;
          d.ledger.allowGrace(1);
          pushUser(P.verifyFeedback([], [r.feedback], this.footer(step, spec.maxTurns, started)));
          return 'repair';
        }
      }
      return finish({ status: forced || sub.status === 'partial' ? 'partial' : 'ok', value: sub, submission: sub, stoppedBy: forced ?? 'done' });
    };
    /** Check a submission; returns the result, 'continue' (feedback pushed), or null. */
    const handleSubmit = async (raw: unknown): Promise<AgentResult | 'continue'> => {
      if (root) {
        const v = validateRootSubmission(d.redactor.restoreDeep(raw), d.registry);
        if (v.ok) {
          const a = await accept(v.value);
          return a === 'repair' ? 'continue' : a;
        }
        submitRejects++;
        for (const p of v.problems) noteError(`submit() rejected: ${p}`);
        if (submitRejects >= 2 || final) {
          const a = await accept({ ...v.salvage, status: 'partial' });
          return a === 'repair' ? 'continue' : a;
        }
        pushUser(P.submitFeedback(v.problems, this.footer(step, spec.maxTurns, started)));
        return 'continue';
      }
      const problems = spec.schema ? validateJson(raw, spec.schema) : raw == null ? ['submit() needs a value'] : [];
      if (!problems.length) {
        const a = await accept(raw);
        return a === 'repair' ? 'continue' : a;
      }
      if (final) return finish({ status: 'failed', value: null, stoppedBy: forced ?? 'error', error: `final answer did not match the schema (${problems[0]})` });
      pushUser(P.submitFeedback(problems, this.footer(step, spec.maxTurns, started)));
      return 'continue';
    };

    /** Replace older turns with a summary once the history is over the budget. */
    const maybeCompact = async () => {
      if (!compaction || !vm) return;
      const before = historyChars(messages);
      if (before <= compaction.maxChars) return;
      const cut = findCut(messages, compaction.keepTurns, (m) => markers.has(m));
      if (!cut) return;
      const block = messages.slice(cut.start, cut.end);
      for (const m of block) {
        const r = records.get(m);
        if (r) compacted.push(r);
        records.delete(m);
      }
      if (!compacted.length) return;
      const fromTurn = Math.max(1, compacted[0].turn);
      const toTurn = Math.max(fromTurn, compacted[compacted.length - 1].turn);
      const live = await vm.vars();
      const vars = live
        .map((name) => ({ name, ...varDefs.get(name) }))
        .sort((a, b) => (a.turn ?? 0) - (b.turn ?? 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      let modelNotes: string | undefined;
      if (compaction.summarizer === 'model' && d.egressMode !== 'local') modelNotes = await this.modelNotes(spec.task, block);
      const input = { task: spec.task, fromTurn, toTurn, vars, citations: d.registry.all(), turns: compacted, errors, evidenceCount: d.evidence.all().length, modelNotes };
      let summary = buildSummary(input);
      let docChars = summaryDocChars(summary);
      if (docChars && !d.ledger.fitsEgress(docChars)) {
        // Document text in the summary would exceed the egress budget: keep tokens, names and code only.
        summary = buildSummary({ ...input, modelNotes: undefined, noDocText: true });
        docChars = summaryDocChars(summary);
      }
      if (docChars) d.ledger.reserveEgress(docChars);
      const marker: WireMessage = { role: 'assistant', content: `(Turns ${fromTurn}–${toTurn} were compacted to save context. Summary below.)` };
      markers.add(marker);
      messages.splice(cut.start, cut.end - cut.start, marker, { role: 'user', content: summary });
      const after = historyChars(messages);
      compactions++;
      d.emit({
        t: 'span',
        id: `${prefix}:compact${compactions}`,
        parentId: agentSpan,
        label: 'Compacted earlier turns',
        kind: 'phase',
        depth: spec.depth,
        status: 'done',
        detail: `turns ${fromTurn}–${toTurn} summarized${modelNotes ? ' (model notes)' : ''} · ${k1(before)} → ${k1(after)} characters (~${k1(estimateTokens(after))} tokens)`,
      });
    };

    try {
      vm = await makeVm();
      for (;;) {
        if (d.signal.aborted) return bestPartial('user-abort');
        step++;
        if (turnsCounted >= spec.maxTurns && !final && !extraTurn && !(await extendBudget('turns'))) forceFinal('budget:turns', P.LAST_CALL);
        let why = d.ledger.reason();
        while (why && !graced && !final && (await extendBudget(why))) why = d.ledger.reason();
        if (d.signal.aborted) return bestPartial('user-abort');
        if (why && !graced) {
          if (!root) return finish({ status: 'failed', value: null, stoppedBy: `budget:${why}`, error: d.ledger.describe(why) });
          graced = true;
          d.ledger.allowGrace(1);
          if (!final) {
            final = true;
            forced = `budget:${why}`;
            appendToLast(P.budgetSpent(d.ledger.describe(why)));
          } else if (!forced?.startsWith('budget:')) forced = `budget:${why}`;
        }
        const thisIsFinal = final && !extraTurn;
        try {
          d.ledger.reserve(root ? 'turns' : 'subcalls');
        } catch (e) {
          if (e instanceof BudgetExceeded) {
            if (!root) return finish({ status: 'failed', value: null, stoppedBy: `budget:${e.kind}`, error: e.message });
            return bestPartial(forced ?? `budget:${e.kind}`);
          }
          throw e;
        }
        extraTurn = false;
        turnsCounted++;
        const turnSpan = `${prefix}:t${step}`;
        d.emit({ t: 'span', id: turnSpan, parentId: agentSpan, label: `Turn ${turnsCounted}`, kind: 'turn', depth: spec.depth, status: 'running' });

        // ---- model step -------------------------------------------------------------
        await maybeCompact();
        const effort = root ? g15Effort({ base: d.effort, complexity: d.complexity, noProgress: novelty.streak > 0, finalSynthesis: final }) : 'low';
        let reply: Awaited<ReturnType<ModelGateway['step']>>;
        let runaway = false;
        try {
          const r = await this.step(spec, messages, effort, safeMode);
          reply = r.reply;
          runaway = r.runaway;
          this.consecutiveErrors = 0;
        } catch (e) {
          if (d.signal.aborted) return bestPartial('user-abort');
          this.consecutiveErrors++;
          d.emit({ t: 'span', id: turnSpan, parentId: agentSpan, label: `Turn ${turnsCounted}`, kind: 'turn', depth: spec.depth, status: 'error', detail: e instanceof Error ? e.message : String(e) });
          if (this.consecutiveErrors >= 3 || !root) {
            const result = bestPartial('error');
            return { ...result, error: e instanceof Error ? e.message : String(e) };
          }
          turnsCounted--;
          d.ledger.refund(root ? 'turns' : 'subcalls');
          continue;
        }
        d.ledger.record(reply.usage);
        d.emit({ t: 'budget', usage: d.ledger.usage(), budgets: d.budgets });

        if (safeMode) {
          const out = await this.safeTurn(spec, prims, reply, messages, step, turnSpan);
          const asst = messages.findLast((m) => m.role === 'assistant');
          if (asst) record(asst, { turn: turnsCounted, code: reply.toolCalls.map((c) => `${c.name}(${c.args})`).join('; ') || undefined, output: out.kind === 'prose' ? out.text : undefined, docIds: [...prims.docsTouched], newVars: [] });
          d.emit({ t: 'span', id: turnSpan, parentId: agentSpan, label: `Turn ${turnsCounted}`, kind: 'turn', depth: spec.depth, status: 'done' });
          if (out.kind === 'submit') {
            const r = await handleSubmit(out.value);
            if (r !== 'continue') return r;
            continue;
          }
          if (out.kind === 'prose') {
            proseReplies++;
            lastProse = out.text || lastProse;
            if ((proseReplies >= 2 || final) && lastProse) {
              const r = await handleSubmit(root ? { answer: lastProse, citations: [], status: 'partial' } : lastProse);
              if (r !== 'continue') return r;
              continue;
            }
            pushUser(`Use the tools: search with kb_search or kb_grep and finish with kb_submit.\n\n${this.footer(turnsCounted, spec.maxTurns, started)}`);
            continue;
          }
          proseReplies = 0;
          if (thisIsFinal) return bestPartial(forced ?? 'budget:turns');
          const n = d.evidence.endTurn();
          if (novelty.update(n.total) === 'final') forceFinal('stuck:no-novelty', P.stuckFinal('no new evidence for three turns'));
          appendToLast(`\n\n${this.footer(turnsCounted, spec.maxTurns, started)}`);
          continue;
        }

        const assistantMsg: WireMessage = { role: 'assistant', content: reply.text };
        messages.push(assistantMsg);
        if (runaway) {
          record(assistantMsg, { turn: turnsCounted, error: 'the reply ran away (kept repeating) and was cut off', docIds: [], newVars: [] });
          d.emit({ t: 'span', id: turnSpan, parentId: agentSpan, label: `Turn ${turnsCounted}`, kind: 'turn', depth: spec.depth, status: 'error', detail: 'runaway reply cut off' });
          pushUser(`Your reply ran away (it kept repeating) and was cut off, so nothing ran. Reply with a short note and one \`\`\`js block.\n\n${this.footer(turnsCounted, spec.maxTurns, started)}`);
          continue;
        }

        // ---- extract + compile -------------------------------------------------------
        const parses = async (code: string) => (await vm!.compile(code)).ok;
        const { code, repairs: codeRepairs } = await extractCode(reply.text, parses);
        if (code == null) {
          proseReplies++;
          lastProse = reply.text.trim() || lastProse;
          record(assistantMsg, { turn: turnsCounted, error: 'the reply had no ```js block, so nothing ran', docIds: [], newVars: [] });
          d.emit({ t: 'span', id: turnSpan, parentId: agentSpan, label: `Turn ${turnsCounted}`, kind: 'turn', depth: spec.depth, status: 'done', detail: 'no code block' });
          if ((proseReplies >= 2 || final) && lastProse) {
            const r = await handleSubmit(root ? { answer: lastProse, citations: [], status: 'partial' } : lastProse);
            if (r !== 'continue') return r;
            continue;
          }
          pushUser(P.noCode(this.footer(turnsCounted, spec.maxTurns, started)));
          continue;
        }
        proseReplies = 0;
        const compiled = await vm.compile(code);
        if (!compiled.ok) {
          syntaxStreak++;
          record(assistantMsg, { turn: turnsCounted, code, error: compiled.error, docIds: [], newVars: [] });
          d.emit({ t: 'cell', id: `${prefix}:c${step}`, parentId: turnSpan, turn: turnsCounted, code, error: compiled.error, status: 'error', ms: 0 });
          d.emit({ t: 'span', id: turnSpan, parentId: agentSpan, label: `Turn ${turnsCounted}`, kind: 'turn', depth: spec.depth, status: 'error', detail: 'syntax error' });
          if (compileRefunds < 3) {
            // Compile errors cost no turn budget.
            compileRefunds++;
            turnsCounted--;
            if (root) d.ledger.refund('turns');
          } else if (thisIsFinal) return bestPartial(forced ?? 'budget:turns');
          if (syntaxStreak >= 2 && !safeMode) {
            safeMode = true;
            pushUser(`${P.syntaxFeedback(compiled.error, '')}\n${P.SAFE_MODE_SWITCH}\n\n${this.footer(turnsCounted, spec.maxTurns, started)}`);
          } else pushUser(P.syntaxFeedback(compiled.error, this.footer(turnsCounted, spec.maxTurns, started)));
          continue;
        }
        syntaxStreak = 0;

        // ---- duplicate / run ------------------------------------------------------------
        const cellId = `${prefix}:c${step}`;
        const earlier = actions.seenCode(code);
        let bodyText: string;
        let sig: string;
        let docIds: string[] = [];
        const notes: string[] = codeRepairs.length ? [`(Your code block was repaired: ${codeRepairs.join(', ')}.)`] : [];
        let cell: CellResult | null = null;
        if (earlier) {
          actions.codeRepeats++;
          sig = earlier.signature;
          bodyText = earlier.observation;
          d.emit({ t: 'cell', id: cellId, parentId: turnSpan, turn: turnsCounted, code, stdout: 'identical to an earlier turn: served from cache', status: 'done', ms: 0 });
          record(assistantMsg, { turn: turnsCounted, code, output: `identical to turn ${earlier.turn} (served from cache)`, docIds: [], newVars: [] });
          if (actions.codeRepeats >= 2 && !final) {
            flagCount++;
            forceFinal('stuck:repeat', '');
            notes.push(P.stuckFinal('the same code was sent three times').trim());
          } else notes.unshift(P.repeatNote(earlier.turn));
        } else {
          prims.beginCell(turnsCounted, cellId);
          d.emit({ t: 'cell', id: cellId, parentId: turnSpan, turn: turnsCounted, code, status: 'running' });
          cell = await vm.run(code);
          if (vm.broken) {
            vm.dispose();
            vm = await makeVm();
            varDefs.clear();
            notes.push('The sandbox was restarted; earlier variables are gone.');
          }
          d.evidence.noteVars(cell.newVars.length);
          const parts: string[] = [];
          if (cell.stdout) parts.push(cell.stdout + (cell.stdoutClipped ? '\n[output truncated]' : ''));
          if (cell.value !== undefined) parts.push(`=> ${cell.value}`);
          if (cell.error) parts.push(cell.error);
          bodyText = parts.join('\n');
          docIds = [...prims.docsTouched];
          notes.push(...prims.cellNotes);
          sig = turnSignature(prims.callSigs, code);
          d.emit({ t: 'cell', id: cellId, parentId: turnSpan, turn: turnsCounted, code, stdout: clipMiddle(bodyText, 2000), ...(cell.error ? { error: cell.error } : {}), status: cell.error ? 'error' : 'done', ms: Math.round(cell.ms) });
          actions.rememberCode(code, { turn: turnsCounted, observation: bodyText, signature: sig });
          record(assistantMsg, { turn: turnsCounted, code, output: cell.stdout || cell.value, error: cell.error, docIds, newVars: notes.some((n) => n.startsWith('The sandbox was restarted')) ? [] : cell.newVars });
        }
        d.emit({ t: 'span', id: turnSpan, parentId: agentSpan, label: `Turn ${turnsCounted}`, kind: 'turn', depth: spec.depth, status: cell?.error ? 'error' : 'done' });
        d.emit({ t: 'budget', usage: d.ledger.usage(), budgets: d.budgets });

        if (cell?.submitted && prims.submission) {
          const r = await handleSubmit(prims.submission.value);
          if (r !== 'continue') return r;
          continue;
        }

        // ---- stuck checks -------------------------------------------------------------
        if (actions.pushSignature(sig) && !final) {
          flagCount++;
          forced = null;
          forceFinal('stuck:oscillation', '');
          notes.push(P.stuckFinal('the last four turns alternate between the same two actions').trim());
        }
        const nov = novelty.update(d.evidence.endTurn().total);
        if (!final && nov !== 'ok') {
          flagCount++;
          if (nov === 'final') {
            forceFinal('stuck:no-novelty', '');
            notes.push(P.stuckFinal('no new evidence for three turns').trim());
          } else {
            const g = await g12Stuck(d.gates, { signatures: [...actions.history], noveltyStreak: novelty.streak, flagCount, kind: 'no-novelty' });
            if (g.value.action === 'finalize') {
              forceFinal('stuck:no-novelty', '');
              notes.push(P.stuckFinal('no new evidence').trim());
            } else notes.push(g.value.action === 'change_strategy' && g.value.hint ? `${P.NUDGE} Hint: ${g.value.hint}` : P.NUDGE);
          }
        }
        if (thisIsFinal) return bestPartial(forced ?? 'budget:turns');

        // ---- observation + egress -----------------------------------------------------
        const redacted = d.redactor.redact(clipMiddle(bodyText, d.budgets.observationChars));
        let obsBody = redacted.text;
        if (docIds.length && obsBody.trim()) {
          try {
            d.ledger.reserveEgress(obsBody.length);
          } catch (e) {
            if (!(e instanceof BudgetExceeded)) throw e;
            obsBody = `[Output withheld: ${obsBody.length.toLocaleString('en-US')} characters of document text would exceed the egress budget.]`;
            docIds = [];
          }
        }
        const obs = P.observation({ body: obsBody, turn: turnsCounted, docIds, limit: d.budgets.observationChars, notes, footer: this.footer(turnsCounted, spec.maxTurns, started) });
        pushUser(obs);
      }
    } catch (e) {
      if (d.signal.aborted) return bestPartial('user-abort');
      const msg = e instanceof Error ? e.message : String(e);
      d.emit({ t: 'error', message: msg });
      return { ...bestPartial('error'), error: msg };
    }
  }

  /** Optional model-written notes on a compacted block (cached; undefined on any failure). */
  private async modelNotes(task: string, block: readonly WireMessage[]): Promise<string | undefined> {
    const d = this.d;
    const transcript = transcriptOf(block, d.budgets.subcallInputChars);
    const key = hashOf(d.runId, 'compact', d.subModel ?? d.model, transcript);
    const cached = await d.cache.get<{ notes: string }>(key);
    if (cached) return cached.notes;
    try {
      d.ledger.reserve('subcalls');
      try {
        d.ledger.reserveEgress(summaryDocChars(transcript));
      } catch (e) {
        d.ledger.refund('subcalls');
        throw e;
      }
      const res = await d.gateway.llm(
        { kind: 'llm', provider: d.provider, model: d.subModel, effort: 'low', items: [{ id: 'compact', system: COMPACT_SYSTEM, prompt: compactPrompt(task, transcript), maxCompletionTokens: 700 }] },
        d.signal,
      );
      const r = res.results.find((x) => x.id === 'compact');
      d.ledger.record(r?.usage);
      const text = r?.ok ? (r.text ?? '').trim() : '';
      if (!text) return undefined;
      const notes = clipMiddle(text, 2_500);
      await d.cache.put(key, { notes });
      return notes;
    } catch (e) {
      if (d.signal.aborted) throw e;
      return undefined;
    }
  }

  /** One model step, cached by a deterministic stepId; aborts runaway replies. */
  private async step(spec: AgentSpec, messages: WireMessage[], effort: ReasoningEffort, safeMode: boolean) {
    const d = this.d;
    const wire = messages;
    const req = {
      provider: d.provider,
      model: spec.depth === 0 ? d.model : (d.subModel ?? d.model),
      effort,
      messages: wire,
      diffusing: d.diffusing,
      maxCompletionTokens: d.maxCompletionTokens ?? 4096,
      ...(safeMode ? { tools: SAFE_TOOLS, toolChoice: 'required' as const } : {}),
    };
    const stepId = hashOf(d.runId, spec.id, 'step', req.model, effort, safeMode, wire);
    const cached = await d.cache.get<{ reply: Awaited<ReturnType<ModelGateway['step']>>; runaway: boolean }>(stepId);
    if (cached) return cached;
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(d.signal.reason);
    d.signal.addEventListener('abort', onAbort, { once: true });
    let acc = '';
    let runaway = false;
    try {
      const reply = await d.gateway.step(
        req,
        (e) => {
          if (e.t === 'text') acc += e.v;
          else if (e.t === 'frame') acc = e.v;
          else if (e.t === 'warning') {
            // Provider or model substituted on the server: say so once in the trace.
            const id = `${d.runId}:warn:${hashOf(e.message)}`;
            if (!this.warned.has(id)) {
              this.warned.add(id);
              d.emit({ t: 'span', id, label: e.message, kind: 'phase', depth: 0, status: 'done' });
            }
          }
          if (!runaway && acc.length > 1500 && looksRunaway(acc)) {
            runaway = true;
            ctl.abort(new Error('runaway reply'));
          }
        },
        ctl.signal,
      );
      const out = { reply, runaway: runaway || looksRunaway(reply.text) };
      await d.cache.put(stepId, out);
      return out;
    } catch (e) {
      if (runaway && !d.signal.aborted) {
        const out = { reply: { text: acc.slice(0, 2000), toolCalls: [], usage: { promptTokens: 0, completionTokens: 0 }, finishReason: 'runaway' }, runaway: true };
        await d.cache.put(stepId, out);
        return out;
      }
      throw e;
    } finally {
      d.signal.removeEventListener('abort', onAbort);
    }
  }

  /** Safe mode: run the step's tool calls over the same primitives. */
  private async safeTurn(
    spec: AgentSpec,
    prims: Primitives,
    reply: Awaited<ReturnType<ModelGateway['step']>>,
    messages: WireMessage[],
    step: number,
    turnSpan: string,
  ): Promise<{ kind: 'submit'; value: unknown } | { kind: 'prose'; text: string } | { kind: 'tools' }> {
    const d = this.d;
    if (!reply.toolCalls.length) {
      messages.push({ role: 'assistant', content: reply.text });
      return { kind: 'prose', text: reply.text.trim() };
    }
    messages.push({ role: 'assistant', content: reply.text || null, tool_calls: reply.toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.args } })) });
    const cellId = `${d.runId}:a${spec.id}:c${step}`;
    prims.beginCell(step, cellId);
    let submitted: unknown = undefined;
    const per = Math.floor(d.budgets.observationChars / Math.max(1, reply.toolCalls.length));
    for (const c of reply.toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(c.args || '{}') as Record<string, unknown>;
      } catch {
        messages.push({ role: 'tool', tool_call_id: c.id, content: 'Error: arguments are not valid JSON.' });
        continue;
      }
      const call = (KB_TOOL_ALLOWLIST as readonly string[]).includes(c.name) ? safeCall(c.name, args) : null;
      if (!call) {
        messages.push({ role: 'tool', tool_call_id: c.id, content: `Error: unknown tool ${c.name}.` });
        continue;
      }
      prims.docsTouched = new Set();
      const r = await prims.dispatch(call.fn, call.args);
      if (call.fn === 'submit') {
        submitted = prims.submission?.value;
        messages.push({ role: 'tool', tool_call_id: c.id, content: 'submitted' });
        continue;
      }
      let content: string;
      if (!r.ok) content = `Failed: ${r.error}`;
      else {
        let value = r.handle ? (r.handle.preview as unknown[]) : r.value;
        if (Array.isArray(value) && value.every((h) => h && typeof h === 'object' && 'docId' in h && 'text' in h)) {
          const hits = value as { docId: string; start: number; end: number; text: string; docName?: string }[];
          const tokens = await prims.autoCite(hits);
          value = hits.map((h, i) => ({ ...h, cite: tokens[i] }));
        }
        const json = JSON.stringify(value, null, 0) ?? 'null';
        const red = d.redactor.redact(clipMiddle(json, per));
        const docs = [...prims.docsTouched];
        content = red.text;
        if (docs.length) {
          try {
            d.ledger.reserveEgress(red.text.length);
            content = `${wrapDoc({ id: `turn${step}`, docs, text: red.text })}\n${prims.cellNotes.join('\n')}`;
          } catch (e) {
            if (!(e instanceof BudgetExceeded)) throw e;
            content = 'Result withheld: the egress budget is spent.';
          }
        }
      }
      messages.push({ role: 'tool', tool_call_id: c.id, content });
    }
    d.emit({ t: 'cell', id: cellId, parentId: turnSpan, turn: step, code: reply.toolCalls.map((c) => `${c.name}(${c.args})`).join('\n'), status: 'done' });
    if (submitted !== undefined) return { kind: 'submit', value: submitted };
    return { kind: 'tools' };
  }
}
