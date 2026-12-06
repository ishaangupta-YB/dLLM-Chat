// The KB agent state machine (report §2 "The harness state machine
// checkpoints before every transition"):
//
//   PRECHECK   G0 policy ∥ G1 route              refuse → DONE(refused)
//   CLARIFY?   G7 (HiTL #1)                      answer → question refined
//   SCOPE      G2 scope ∥ G3 decomposition/HyDE
//   CONFIRM?   deep scan / deep egress (HiTL #2), per question
//   EXPLORE    RLM root agent (lib/kb/rlm/orchestrator.ts)
//   SUBMIT     schema + citation-token check (in the loop)
//   VERIFY     alignment tiers → G9 claims → ≤1 repair turn
//   ANSWER | PARTIAL | ABSTAIN → DONE | ABORTED | FAILED
//
// Every event is appended to the run log before the agent acts on it;
// every external call is cached by stepId so a resumed run replays without
// re-issuing calls. egressMode 'local' makes no model calls at all.
import { getModelSpec } from '@/lib/ai/registry';
import type { ProviderId } from '@/lib/ai/types';
import type { ReasoningEffort } from '@/lib/types';
import {
  DEEP_BUDGETS,
  KB_LIMITS,
  LOOKUP_BUDGETS,
  type AgentState,
  type BudgetKind,
  type DocSummary,
  type EgressMode,
  type KbAgentEvent,
  type KbApprovalRequest,
  type KbApprovalResponse,
  type KbBudgets,
  type KbCitation,
  type KbRunOptions,
  type KbRunView,
  type RunStatus,
  type StopReason,
} from '../contracts';
import { CitationRegistry } from '../cite/registry';
import { dropUnsupported, verifyAnswer, type VerifyResult } from '../cite/verify';
import { g0Policy, g1Route, g2Scope, g3Decompose, g7Clarify, g13Capture, type GateContext } from '../decide/gates';
import type { Complexity } from '../decide/local-rules';
import { asksForCredentials, sanitizeAnswer, type OutputPolicy } from '../guard/output';
import { PiiRedactor, type PiiType } from '../guard/pii';
import { sessionMarker } from '../guard/spotlight';
import { buildRecall, ChatScratchpad, type ChatMemoryStore } from '../memory/chat-memory';
import { applyCapture, libraryKey, recallKbNotes, type KbMemoryStore } from '../memory/kb-memory';
import { consentGateway } from '../privacy/consent';
import { EgressLedger, type EgressSink } from '../privacy/egress-ledger';
import { layeredCache, type StepCache } from '../rlm/cache';
import { EvidenceLedger } from '../rlm/evidence';
import { meterGateway, redactingGateway } from '../rlm/gateway';
import { hashOf, seedFrom } from '../rlm/hash';
import { BudgetLedger } from '../rlm/ledger';
import type { CompactionOptions } from '../rlm/compact';
import { RlmOrchestrator, type AgentResult, type RootSubmission } from '../rlm/orchestrator';
import { describeKb } from '../rlm/prompts';
import type { VmFactory } from '../rlm/vm';
import { applyKbEvent, emptyRunView } from './apply-event';
import { localExtractiveAnswer } from './local-answer';
import { runLogCache, type RunLog } from './run-log';

/** Optional extras on top of the KbRunOptions contract. */
export interface KbRunExtras {
  runLog?: RunLog;
  /** Replay the logged events and continue the run (cached calls are not re-issued). */
  resume?: boolean;
  now?: () => number;
  vmFactory?: VmFactory;
  /** Model for llm()/llm_map()/sub-agents (default: the root model). */
  subModel?: string;
  /** Model for chat-JSON gates (default: the server's decision model). */
  decisionModel?: string;
  /** 'local' forces every gate to its local rule. */
  decisions?: 'auto' | 'local';
  /** Start in tool-call (safe) mode. */
  weakModel?: boolean;
  /**
   * Redact PII before egress: true (default) every category, false none, or
   * `{ types }` only those. Categories left unredacted are only sent after a
   * sensitive-egress approval (HiTL #3); without one they are redacted.
   */
  redactPii?: boolean | { types: PiiType[] };
  /**
   * Snippets egress mode: document segments longer than this many characters
   * need a sensitive-egress approval (denied → cut to this length). Default
   * off (undefined): the egress budget alone bounds what leaves the device.
   */
  snippetConsentChars?: number;
  /** Root-context compaction for long runs (default on; see lib/kb/rlm/compact.ts). false turns it off. */
  compaction?: CompactionOptions | false;
  /**
   * Over-budget approval (HiTL #4): factor by which an approved budget grows
   * (default 1.5, clamped to 1.1–3; once per budget kind per question). 0 never asks.
   */
  budgetExtension?: number;
  /** How long a second tab waits for the run's lock before failing (default 60 s). */
  lockWaitMs?: number;
  chatMemory?: ChatMemoryStore;
  kbMemory?: KbMemoryStore;
  egressSink?: EgressSink;
  budgets?: Partial<KbBudgets>;
  gateTimeouts?: GateContext['timeouts'];
  gateTimeoutScale?: number;
  outputPolicy?: OutputPolicy;
  /** Display name of the provider in the egress disclosure. */
  providerName?: string;
  /** Called with the egress ledger and metered gateway counts when the run ends (tests, eval). */
  onStats?: (s: { egressChars: number; gatewayCalls: { step: number; llm: number; decide: number }; cacheHits: number }) => void;
  maxCompletionTokens?: number;
  /** Token budget for the whole run (KbBudgets has no token field; default 2M). */
  maxTokens?: number;
}

export type KbRunInput = KbRunOptions & KbRunExtras;

const NOT_IN_DOCS = "I couldn't find support for an answer in the selected documents.";

export class KbAgentMachine {
  private readonly o: KbRunInput;
  private view: KbRunView;
  private readonly now: () => number;
  private readonly log?: RunLog;
  private replay: KbAgentEvent[] = [];
  private replayIdx = 0;
  private pending: Promise<void> = Promise.resolve();
  private readonly ctl = new AbortController();
  private stopReason: StopReason | null = null;
  /** The run's ledger, once created (approvals pause its wall clock). */
  private ledger: BudgetLedger | null = null;
  private budgets: KbBudgets | null = null;
  private hardTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: KbRunInput) {
    this.o = opts;
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.runLog;
    this.view = emptyRunView(opts.runId, opts.question, this.now());
  }

  /** Emit: fold into the view, append to the run log (skipped while replaying logged events), forward to the UI. */
  private emit = (e: KbAgentEvent): void => {
    if (this.replayIdx < this.replay.length) {
      const logged = this.replay[this.replayIdx];
      if (logged.t === e.t) {
        this.replayIdx++;
        this.view = applyKbEvent(this.view, logged);
        return;
      }
      this.replayIdx = this.replay.length; // diverged: stop suppressing
    }
    this.view = applyKbEvent(this.view, e);
    if (this.log) {
      const log = this.log;
      this.pending = this.pending.then(() => log.append(this.o.runId, e)).catch(() => undefined);
    }
    try {
      this.o.emit(e);
    } catch {
      /* a UI listener must not break the run */
    }
  };

  /** Checkpoint: log the transition and wait for it to be durable before acting. */
  private async transition(state: AgentState): Promise<void> {
    this.emit({ t: 'state', state });
    await this.pending;
    await this.log?.putRun({
      runId: this.o.runId,
      chatId: this.o.chatId,
      question: this.o.question,
      state,
      status: this.view.status,
      settings: this.settings(),
      createdAt: this.view.startedAt,
      updatedAt: this.now(),
    });
  }

  private settings(): Record<string, unknown> {
    const o = this.o;
    return { provider: o.provider, model: o.model, effort: o.effort, profile: o.profile, egressMode: o.egressMode, collectionIds: o.collectionIds, subModel: o.subModel, budgets: o.budgets };
  }

  private async approve(req: KbApprovalRequest, cache: StepCache): Promise<KbApprovalResponse> {
    const key = hashOf(this.o.runId, 'approval', req.id);
    const cached = await cache.get<KbApprovalResponse>(key);
    if (cached) return cached;
    this.emit({ t: 'approval', request: req });
    await this.log?.putApproval(this.o.runId, this.o.chatId, req);
    let res: KbApprovalResponse;
    if (!this.o.approve) {
      // No UI: deny sensitive actions; proceed on clarify with stated assumptions.
      res = req.kind === 'clarify' ? { id: req.id, type: 'answer', text: '' } : { id: req.id, type: 'denied', reason: 'no approver available' };
    } else {
      // Time the user spends answering does not count against the run's clocks.
      this.ledger?.pause();
      this.disarmHard();
      try {
        res = await this.o.approve(req);
      } catch {
        res = { id: req.id, type: 'denied', reason: 'approval failed' };
      } finally {
        this.ledger?.resume();
        this.armHard();
      }
    }
    this.emit({ t: 'approval_resolved', response: res });
    await this.log?.putApproval(this.o.runId, this.o.chatId, req, res);
    await cache.put(key, res);
    return res;
  }

  /**
   * Hard wall-clock stop at 1.5× the budget (the soft stop is the ledger's).
   * Re-armed after an approval and after a wall-clock extension, from the
   * ledger's elapsed time (which excludes approval waits).
   */
  private armHard(): void {
    const b = this.budgets;
    if (!b || this.ctl.signal.aborted) return;
    this.disarmHard();
    const hardMs = Math.round(b.wallclockMs * 1.5);
    const left = this.ledger ? Math.max(hardMs - this.ledger.elapsedMs, Math.round(b.wallclockMs * 0.5)) : hardMs;
    this.hardTimer = setTimeout(() => {
      this.stopReason ??= 'budget:wallclock';
      this.ctl.abort(new Error('hard wall-clock limit'));
    }, left);
  }

  private disarmHard(): void {
    if (this.hardTimer) clearTimeout(this.hardTimer);
    this.hardTimer = null;
  }

  /** Show an event in the UI without logging it (it is not part of the run: lock waits). */
  private notify(e: KbAgentEvent): void {
    this.view = applyKbEvent(this.view, e);
    try {
      this.o.emit(e);
    } catch {
      /* a UI listener must not break the run */
    }
  }

  /**
   * Another tab holds this run's lock: wait for it (visible as a trace span),
   * until the user stops or `lockWaitMs` passes; then fail as before.
   */
  private async waitForLock(locks: LockManager, name: string): Promise<KbRunView> {
    const o = this.o;
    const waitMs = Math.max(0, o.lockWaitMs ?? 60_000);
    const span = { t: 'span' as const, id: `${o.runId}:lock`, label: 'Waiting for another tab to finish this question', kind: 'phase' as const, depth: 0 };
    this.notify({ ...span, status: 'running', detail: `Another tab is running it; waiting up to ${Math.round(waitMs / 1000)} s.` });
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort(new Error('lock wait timed out'));
    }, waitMs);
    const onStop = () => ctl.abort(this.ctl.signal.reason);
    if (this.ctl.signal.aborted) onStop();
    else this.ctl.signal.addEventListener('abort', onStop, { once: true });
    let acquired = false;
    try {
      return await locks.request(name, { signal: ctl.signal }, async () => {
        acquired = true;
        clearTimeout(timer);
        this.notify({ ...span, status: 'done', detail: 'The other tab finished.' });
        return this.runInner();
      });
    } catch (e) {
      if (acquired) throw e;
      if (timedOut) {
        this.notify({ ...span, status: 'error', detail: 'Gave up waiting.' });
        throw new Error('This run is already active in another tab.');
      }
      if (this.stopReason === 'user-abort' || this.ctl.signal.aborted) {
        // Stopped while waiting: nothing ran, nothing to log.
        this.notify({ ...span, status: 'error', detail: 'Stopped while waiting.' });
        this.notify({ t: 'finish', status: 'partial', stoppedBy: 'user-abort' });
        return this.view;
      }
      throw e;
    } finally {
      clearTimeout(timer);
      this.ctl.signal.removeEventListener('abort', onStop);
    }
  }

  async run(): Promise<KbRunView> {
    const o = this.o;
    if (o.resume && this.log) this.replay = await this.log.load(o.runId);
    const onUserAbort = () => {
      this.stopReason ??= 'user-abort';
      this.ctl.abort(o.signal.reason);
    };
    if (o.signal.aborted) onUserAbort();
    o.signal.addEventListener('abort', onUserAbort, { once: true });
    const lock = typeof navigator !== 'undefined' && (navigator as Navigator & { locks?: LockManager }).locks;
    try {
      if (lock) {
        // Only one tab drives a run; a second tab waits for the first (lockWaitMs).
        const name = `kb-run:${o.runId}`;
        const got = await lock.request(name, { ifAvailable: true }, async (l) => (l ? { view: await this.runInner() } : null));
        if (got) return got.view;
        return await this.waitForLock(lock, name);
      }
      return await this.runInner();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.emit({ t: 'error', message });
      this.emit({ t: 'finish', status: 'failed', stoppedBy: this.stopReason ?? 'error' });
      await this.pending;
      return this.view;
    } finally {
      o.signal.removeEventListener('abort', onUserAbort);
    }
  }

  private async runInner(): Promise<KbRunView> {
    const o = this.o;
    const now = this.now;
    const budgets: KbBudgets = { ...(o.profile === 'deep' ? DEEP_BUDGETS : LOOKUP_BUDGETS), ...o.budgets };
    let egressMode: EgressMode = o.egressMode;
    const loggedStart = this.replay[0]?.t === 'run_start' ? this.replay[0].at : now();
    this.emit({ t: 'run_start', runId: o.runId, question: o.question, budgets, provider: o.provider ?? ('mercury' as ProviderId), model: o.model, at: loggedStart });
    await this.transition('precheck');

    // Hard wall-clock stop at 1.5× the budget (the soft stop is the ledger's).
    this.budgets = budgets;
    this.armHard();
    try {
      // Cost meter: priced at the root model's rates (sub-calls and decisions
      // usually run on the same or a cheaper model, so this is an upper bound).
      const price = getModelSpec(o.model)?.caps;
      const ledger = new BudgetLedger(budgets, { now, maxTokens: o.maxTokens, priceIn: price?.priceIn, priceOut: price?.priceOut });
      this.ledger = ledger;
      const egress = new EgressLedger({ runId: o.runId, now, sink: o.egressSink });
      egress.onRecord((r) => this.emit({ t: 'egress', chars: r.chars, purpose: r.purpose, docIds: r.docIds, at: r.at }));
      const redactor = new PiiRedactor(o.redactPii ?? true);
      const cache = layeredCache(this.log ? runLogCache(this.log, o.runId) : undefined);
      // Sensitive egress (HiTL #3): asks before PII categories the redactor keeps, or
      // (opt-in) passages longer than a snippet, leave the device. Innermost, so it
      // sees each payload as it would be sent.
      const consent = consentGateway(o.gateway, { runId: o.runId, redactor, ask: (req) => this.approve(req, cache), egressMode: () => egressMode, maxSnippetChars: o.snippetConsentChars });
      const metered = meterGateway(redactingGateway(consent, redactor), egress);
      const local = egressMode === 'local';
      const gates: GateContext = {
        runId: o.runId,
        gateway: metered,
        ledger,
        emit: this.emit,
        local: local || o.decisions === 'local',
        signal: this.ctl.signal,
        cache,
        provider: o.provider,
        model: o.decisionModel,
        marker: sessionMarker(seedFrom(o.runId)),
        timeouts: o.gateTimeouts,
        timeoutScale: o.gateTimeoutScale,
        now,
      };
      const registry = new CitationRegistry();
      const evidence = new EvidenceLedger();
      let evidenceEvents = 0;
      evidence.onEntry((entry) => {
        if (evidenceEvents++ < 200) this.emit({ t: 'evidence', entry });
      });
      const mem = await o.chatMemory?.get(o.chatId);
      const scratchpad = new ChatScratchpad(mem?.scratchpad ?? {});
      const finishStats = () => {
        this.emit({ t: 'budget', usage: ledger.usage(), budgets });
        o.onStats?.({ egressChars: egress.total, gatewayCalls: metered.calls, cacheHits: cache.hits });
      };

      await o.service.setScope(o.collectionIds);
      // The whole scope: the sandbox's kb.* calls are restricted to these ids, so a
      // short list here would silently hide documents (it was capped at 1,000).
      const docs: DocSummary[] = await o.service.list({ limit: KB_LIMITS.listDocs });

      // ---- PRECHECK: G0 ∥ G1 ----------------------------------------------------------
      let question = o.question;
      const [g0, g1] = await Promise.all([g0Policy(gates, question), g1Route(gates, question, o.history ?? [], docs)]);
      if (g0.value.policy === 'refuse' || g1.value.route === 'refuse') {
        return this.finishAnswer({ text: "I can't help with that request.", citations: [], status: 'refused', stoppedBy: 'done' }, finishStats);
      }
      const complexity: Complexity = g1.value.complexity;
      const assumptions: string[] = [];
      /** Unanswered clarification: mentioned only when the answer is not a clean, verified one. */
      let clarifyNote = '';

      // ---- CLARIFY? (G7, HiTL #1) ---------------------------------------------------------
      if (g1.value.route === 'clarify') {
        await this.transition('clarify');
        const g7 = await g7Clarify(gates, question, g1.value.route);
        if (g7.value.ask) {
          const res = await this.approve({ id: `${o.runId}:clarify`, kind: 'clarify', title: g7.value.question, detail: 'The question can be read more than one way.', options: g7.value.options }, cache);
          if (res.type === 'answer' && res.text.trim()) question = `${question}\n\nClarification from the user: ${res.text.trim()}`;
          else clarifyNote = `The question could be read more than one way (${g7.value.question.replace(/\?$/, '')}); this answer takes the most common reading.`;
        }
      }

      // ---- SCOPE: G2 ∥ G3 ---------------------------------------------------------------
      await this.transition('scope');
      const [g2, g3] = await Promise.all([g2Scope(gates, question, docs), g3Decompose(gates, question, docs.map((d) => d.title ?? d.name))]);
      if (!docs.length) {
        return this.finishAnswer({ text: 'There are no documents in the selected scope yet. Add documents to the library, or widen the scope.', citations: [], status: 'abstained', stoppedBy: 'done' }, finishStats);
      }

      // ---- CONFIRM? (HiTL #2) -----------------------------------------------------------
      if (!local && (o.profile === 'deep' || egressMode === 'deep')) {
        await this.transition('confirm');
        const est = { docs: g2.value.allDocs ? docs.length : g2.value.docIds.length || docs.length, subcalls: budgets.subcalls, egressChars: budgets.egressChars, seconds: Math.round(budgets.wallclockMs / 1000) };
        const res = await this.approve(
          {
            id: `${o.runId}:deep-scan`,
            kind: 'deep-scan',
            title: 'Allow a deep scan for this question?',
            detail: `A deep scan may send up to ${est.egressChars.toLocaleString('en-US')} characters of text from ${est.docs} document${est.docs === 1 ? '' : 's'} to the model provider and take up to ${est.seconds} s.`,
            estimate: est,
          },
          cache,
        );
        if (res.type !== 'approved') {
          egressMode = 'snippets';
          Object.assign(budgets, { ...LOOKUP_BUDGETS, ...o.budgets });
          assumptions.push('Deep scan was not approved; searched with the normal snippet budget.');
        }
      }

      const finishState = async (s: AgentState) => this.transition(s);
      // ---- LOCAL-ONLY: extractive answer, no model calls -------------------------------------
      if (local) {
        await this.transition('explore');
        const la = await localExtractiveAnswer({ question, service: o.service, docs, registry });
        for (const h of la.hits.slice(0, 20)) evidence.add(h, 0);
        if (!la.found) return this.finishAnswer({ text: `${NOT_IN_DOCS} (Local-only mode searched with keywords only.) Try other words, or widen the scope.`, citations: [], status: 'abstained', stoppedBy: 'done' }, finishStats);
        await finishState('verify');
        const v = await verifyAnswer(la.answer, { service: o.service, registry, gates });
        await this.saveMemory(scratchpad, evidence, docs, question);
        return this.finishAnswer({ text: v.text, citations: v.citations, status: v.abstain ? 'abstained' : 'ok', stoppedBy: 'done' }, finishStats, sanitizeOpts(o.outputPolicy));
      }

      // ---- EXPLORE ---------------------------------------------------------------------
      await this.transition('explore');
      const kbNotes = await recallKbNotes(o.kbMemory, libraryKey(o.collectionIds), question);
      const recall = buildRecall({ question, scratchpad, evidence: mem?.evidence, kbNotes });
      const names = new Map(docs.map((d) => [d.docId, d.name]));
      const orch = new RlmOrchestrator({
        runId: o.runId,
        service: o.service,
        docs,
        kbSummary: describeKb(docs),
        gateway: metered,
        ledger,
        budgets,
        evidence,
        registry,
        cache,
        provider: o.provider,
        model: o.model,
        subModel: o.subModel ?? o.model,
        effort: o.effort,
        complexity,
        diffusing: o.diffusing,
        egressMode,
        redactor,
        scratchpad,
        emit: this.emit,
        vmFactory: o.vmFactory ?? (await (await import('../rlm/vm-client')).defaultVmFactory()),
        gates,
        signal: this.ctl.signal,
        now,
        weakModel: o.weakModel,
        hints: {
          likelyDocs: g2.value.allDocs ? undefined : g2.value.docIds.map((d) => `${d} ("${names.get(d) ?? d}")`),
          subqueries: g3.value.subqueries.length > 1 ? g3.value.subqueries.map((s) => s.q) : undefined,
          keywords: g3.value.keywords,
          hyde: g3.value.hyde || undefined,
        },
        recall: recall || undefined,
        maxCompletionTokens: o.maxCompletionTokens,
        compaction: o.compaction,
        requestBudget: o.approve && o.budgetExtension !== 0 ? (kind) => this.requestBudget(kind, ledger, cache) : undefined,
      });

      let lastVerify: { submission: RootSubmission; result: VerifyResult } | null = null;
      const result: AgentResult = await orch.runRoot(question, {
        onSubmit: async (sub, info) => {
          await this.transition('submit');
          await this.transition('verify');
          const v = await verifyAnswer(sub.answer, { service: o.service, registry, gates });
          lastVerify = { submission: sub, result: v };
          if ((v.abstain || v.feedback) && info.repairsLeft > 0 && !this.ctl.signal.aborted) {
            await this.transition('explore');
            return { accept: false, feedback: v.feedback ?? 'Too few sentences are supported by their citations.' };
          }
          return { accept: true };
        },
      });

      // ---- ANSWER | PARTIAL | ABSTAIN ---------------------------------------------------
      let stoppedBy: StopReason = this.stopReason ?? result.stoppedBy;
      if (this.ctl.signal.aborted && !this.stopReason) stoppedBy = 'user-abort';
      const lv = lastVerify as { submission: RootSubmission; result: VerifyResult } | null;
      let text: string;
      let citations: KbCitation[];
      let status: RunStatus;
      const unanswered = result.submission?.unanswered ?? [];
      if (result.submission && lv && lv.submission === result.submission) {
        const v = lv.result;
        if (v.abstain) {
          const best = await this.bestEvidence(evidence, registry, o.service, gates, names, question);
          text = `${NOT_IN_DOCS}${best.text ? `\n\nThe closest passages I found:\n\n${best.text}` : ''}\n\nYou could widen the scope or rephrase the question.`;
          citations = best.citations;
          status = 'abstained';
        } else {
          const trimmed = v.claims.some((c) => c.verdict === 'unsupported' || c.verdict === 'contradicted') ? dropUnsupported(result.submission.answer, v.claims) : null;
          const final = trimmed != null ? await verifyAnswer(trimmed, { service: o.service, registry, gates: { ...gates, local: true } }) : v;
          // Keep G9 verdicts from the full verification.
          const verdicts = new Map(v.citations.map((c) => [c.quoteHash, c.verdict]));
          text = final.text;
          citations = final.citations.map((c) => ({ ...c, verdict: verdicts.get(c.quoteHash) ?? c.verdict }));
          status = stoppedBy !== 'done' || result.submission.status === 'partial' || trimmed != null ? 'partial' : 'ok';
        }
      } else {
        // No answer was submitted: report the best evidence found, as a partial answer.
        const best = await this.bestEvidence(evidence, registry, o.service, gates, names, question);
        const why = stoppedBy === 'user-abort' ? 'The run was stopped' : `I could not finish (${describeStop(stoppedBy)})`;
        text = best.text ? `${why}. The most relevant passages I found:\n\n${best.text}` : `${why} before finding evidence for an answer.`;
        citations = best.citations;
        status = stoppedBy === 'error' && !best.text ? 'failed' : 'partial';
      }
      if (clarifyNote && status !== 'ok') assumptions.unshift(clarifyNote);
      if (assumptions.length) text = `${text}\n\n_${assumptions.join(' ')}_`;
      if (asksForCredentials(text, o.question)) {
        text = 'The drafted answer asked for credentials, which the question did not involve, so it was withheld.';
        citations = [];
        status = 'partial';
      }
      text = redactor.restore(text);
      await this.saveMemory(scratchpad, evidence, docs, question);
      if (status === 'ok' && o.kbMemory) {
        const lib = libraryKey(o.collectionIds);
        const existing = (await o.kbMemory.list(lib)).map((n) => n.key);
        const ev = evidence.all().filter((e) => citations.some((c) => c.docId === e.docId && c.start >= e.start - 400 && c.end <= e.end + 400));
        const cap = await g13Capture(gates, text, ev.map((e) => ({ eid: e.eid, docId: e.docId, quote: e.quote })), existing);
        const byEid = new Map(evidence.all().map((e) => [e.eid, e]));
        await applyCapture(o.kbMemory, lib, { notes: cap.value.notes.map((n) => ({ key: n.key, text: n.text, spans: n.eids.map((id) => byEid.get(id)).filter((e): e is NonNullable<typeof e> => !!e).map((e) => ({ docId: e.docId, start: e.start, end: e.end })) })), supersedes: cap.value.supersedes }, now());
      }
      return this.finishAnswer({ text, citations, status, stoppedBy, unanswered }, finishStats, sanitizeOpts(o.outputPolicy));
    } finally {
      this.disarmHard();
      this.budgets = null;
    }
  }

  /**
   * Over-budget approval (HiTL #4), asked by the root agent once per budget
   * kind: offers to raise the limit by `budgetExtension` (default 1.5×).
   * Returns the applied extension, or null (denied → the run stops as before).
   */
  private async requestBudget(kind: BudgetKind, ledger: BudgetLedger, cache: StepCache): Promise<{ from: number; to: number } | null> {
    const factor = Math.min(Math.max(this.o.budgetExtension ?? 1.5, 1.1), 3);
    const plan = ledger.extend(kind, factor, { dryRun: true });
    if (!plan) return null;
    const delta = plan.to - plan.from;
    const fmt = (n: number) => n.toLocaleString('en-US');
    const copy: Record<string, { title: string; more: string; estimate?: KbApprovalRequest['estimate'] }> = {
      turns: { title: 'Allow more turns for this question?', more: `up to ${fmt(plan.to)} turns (${fmt(delta)} more)` },
      subcalls: { title: 'Allow more model calls for this question?', more: `up to ${fmt(plan.to)} sub-calls`, estimate: { subcalls: delta } },
      egress: { title: 'Send more document text for this question?', more: `up to ${fmt(plan.to)} characters of document text in total`, estimate: { egressChars: delta } },
      wallclock: { title: 'Allow more time for this question?', more: `up to ${Math.round(plan.to / 1000)} s in total`, estimate: { seconds: Math.round(delta / 1000) } },
      tokens: { title: 'Allow more tokens for this question?', more: `up to ${fmt(plan.to)} tokens in total` },
    };
    const c = copy[kind];
    if (!c) return null;
    const why = ledger.describe(kind);
    const res = await this.approve(
      {
        id: `${this.o.runId}:over-budget:${kind}`,
        kind: 'over-budget',
        title: c.title,
        detail: `${why.charAt(0).toUpperCase()}${why.slice(1)}. Continue with ${c.more}? If not, the answer is built from what was found so far.`,
        ...(c.estimate ? { estimate: c.estimate } : {}),
      },
      cache,
    );
    if (res.type !== 'approved' || this.ctl.signal.aborted) return null;
    const applied = ledger.extend(kind, factor);
    if (kind === 'wallclock') this.armHard();
    this.emit({ t: 'budget', usage: ledger.usage(), budgets: ledger.budgets });
    return applied;
  }

  /** Cite the top evidence entries for a partial or abstained answer. */
  private async bestEvidence(evidence: EvidenceLedger, registry: CitationRegistry, service: KbRunInput['service'], gates: GateContext, names: Map<string, string>, question: string) {
    const { rankEvidence } = await import('../memory/chat-memory');
    const top = rankEvidence(evidence.all(), question).slice(0, 12);
    const seen = new Set<string>();
    if (!top.length) return { text: '', citations: [] as KbCitation[] };
    const lines: string[] = [];
    for (const e of top) {
      // Evidence spans can be bare search matches: widen to the surrounding sentence(s).
      const canon = (await service.canon(e.docId).catch(() => undefined))?.text;
      if (!canon) continue;
      const span = widenToSentences(canon, e.start, e.end);
      const text = canon.slice(span.start, span.end);
      const key = `${e.docId}:${span.start}`;
      if (!text.trim() || seen.has(key)) continue;
      if (seen.size >= 3) break;
      seen.add(key);
      const c = registry.issue({ docId: e.docId, docName: names.get(e.docId) ?? e.docId, start: span.start, end: span.end, quote: text, locator: await service.locate({ docId: e.docId, ...span }).catch(() => ({})), tier: 'exact', agent: 'harness', turn: e.foundAtStep });
      lines.push(`- ${names.get(e.docId) ?? e.docId}: “${text.replace(/\s+/g, ' ').trim()}” [${c.token}]`);
    }
    const v = await verifyAnswer(lines.join('\n'), { service, registry, gates: { ...gates, local: true } });
    return { text: v.text, citations: v.citations.map((c) => ({ ...c, verdict: 'unverified' as const })) };
  }

  private async saveMemory(scratchpad: ChatScratchpad, evidence: EvidenceLedger, docs: readonly DocSummary[], question: string) {
    const store = this.o.chatMemory;
    if (!store) return;
    const names = new Map(docs.map((d) => [d.docId, d.name]));
    const prev = (await store.get(this.o.chatId))?.evidence ?? [];
    const merged = [...prev, ...evidence.all().map((e) => ({ ...e, docName: names.get(e.docId), question }))];
    const seen = new Set<string>();
    const deduped = merged.filter((e) => {
      const k = `${e.docId}:${e.start}:${e.end}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    await store.put({ chatId: this.o.chatId, scratchpad: scratchpad.toJSON(), evidence: deduped.slice(-50), updatedAt: this.now() });
  }

  private async finishAnswer(
    a: { text: string; citations: KbCitation[]; status: RunStatus; stoppedBy: StopReason; unanswered?: string[] },
    stats: () => void,
    policy?: OutputPolicy,
  ): Promise<KbRunView> {
    stats();
    await this.transition('answer');
    const clean = sanitizeAnswer(a.text, policy).text.replace(/([.!?])(\s*\[\d+(?:,\s*\d+)*\])\./g, '$1$2');
    for (const c of a.citations) this.emit({ t: 'citation', citation: c });
    // Stream the answer as text events (sentence-sized chunks).
    for (const chunk of clean.match(/[^.!?\n]*[.!?\n]+\s*|[^.!?\n]+$/g) ?? [clean]) this.emit({ t: 'text', v: chunk });
    this.emit({ t: 'answer', text: clean, citations: a.citations, status: a.status, ...(a.unanswered?.length ? { unanswered: a.unanswered } : {}) });
    const stoppedBy = this.ctl.signal.aborted && this.stopReason === 'user-abort' ? 'user-abort' : a.stoppedBy;
    this.emit({ t: 'finish', status: a.status, stoppedBy });
    await this.pending;
    await this.log?.putRun({ runId: this.o.runId, chatId: this.o.chatId, question: this.o.question, state: stoppedBy === 'user-abort' ? 'aborted' : a.status === 'failed' ? 'failed' : 'done', status: a.status, settings: this.settings(), createdAt: this.view.startedAt, updatedAt: this.now() });
    return this.view;
  }
}

/** Widen [start, end) to sentence or line boundaries, at most ~200 chars back and ~300 past the span (≤ 400 total). */
export function widenToSentences(text: string, start: number, end: number): { start: number; end: number } {
  let s = start;
  const minS = Math.max(0, start - 200);
  while (s > minS && !/[.!?\n]/.test(text[s - 1])) s--;
  while (s < start && /\s/.test(text[s])) s++;
  let e = Math.max(end, s);
  const maxE = Math.min(text.length, Math.max(end, s) + 300);
  while (e < maxE && !/[.!?\n]/.test(text[e - 1] ?? '')) e++;
  if (e - s > 400) e = s + 400;
  while (e > s && /\s/.test(text[e - 1])) e--;
  return { start: s, end: e };
}

function sanitizeOpts(p?: OutputPolicy): OutputPolicy {
  if (p) return p;
  return typeof location !== 'undefined' ? { origin: location.origin } : {};
}

function describeStop(s: StopReason): string {
  switch (s) {
    case 'budget:turns':
      return 'out of turns';
    case 'budget:subcalls':
      return 'the sub-call budget is spent';
    case 'budget:decisions':
      return 'the decision budget is spent';
    case 'budget:egress':
      return 'the limit on text sent off the device was reached';
    case 'budget:wallclock':
      return 'the time limit was reached';
    case 'budget:tokens':
      return 'the token budget is spent';
    case 'budget:depth':
      return 'the recursion limit was reached';
    case 'stuck:repeat':
      return 'the search kept repeating itself';
    case 'stuck:no-novelty':
      return 'no new evidence turned up';
    case 'stuck:oscillation':
      return 'the search went back and forth';
    case 'error':
      return 'the model service failed';
    default:
      return s;
  }
}

export type { ReasoningEffort };
