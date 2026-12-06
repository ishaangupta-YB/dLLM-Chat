// Long-run and human-in-the-loop scenarios: root-context compaction,
// over-budget approval (HiTL #4), sensitive-egress approval (HiTL #3) and the
// cross-tab run lock. Scripted model, real QuickJS, real in-memory library.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KbAgentEvent, KbApprovalRequest, KbApprovalResponse } from '@/lib/kb/contracts';
import { MemoryRunLog } from '@/lib/kb/agent/run-log';
import { LAST_CALL } from '@/lib/kb/rlm/prompts';
import { js, lastUser, LEAVE_FIND, LEAVE_SUBMIT, makeKb, runAgent, scriptedGateway } from './kb-agent-helpers';

const finish = (events: KbAgentEvent[]) => events.findLast((e) => e.t === 'finish') as Extract<KbAgentEvent, { t: 'finish' }>;
const approvals = (events: KbAgentEvent[]) => events.filter((e): e is Extract<KbAgentEvent, { t: 'approval' }> => e.t === 'approval').map((e) => e.request);
const spans = (events: KbAgentEvent[]) => events.filter((e): e is Extract<KbAgentEvent, { t: 'span' }> => e.t === 'span');

/** An approver that answers each kind as told and records the requests. */
function approver(answers: Partial<Record<KbApprovalRequest['kind'], KbApprovalResponse['type']>>) {
  const asked: KbApprovalRequest[] = [];
  const approve = async (req: KbApprovalRequest): Promise<KbApprovalResponse> => {
    asked.push(req);
    const type = answers[req.kind] ?? 'denied';
    if (type === 'approved') return { id: req.id, type, scope: 'once' };
    if (type === 'redact') return { id: req.id, type };
    if (type === 'answer') return { id: req.id, type, text: '' };
    return { id: req.id, type: 'denied', reason: 'test' };
  };
  return { asked, approve };
}

// ---- compaction ------------------------------------------------------------------------

const CITE = js('const c = cite(hits[0], {quote: "Full-time employees receive 27 days of paid annual leave per calendar year"});\nprint(c);', 'Cite the rule.');
const MORE = js('const exp = kb.bm25("expense claims receipts", {k: 2});\nprint(exp.length, exp[0].docName);', 'Look at expenses too.');
const ROBOTS = js('const robots = kb.grep("robots", {limit: 2});\nprint(robots.length);', 'And the pilot.');
const SUBMIT_C = js('submit({answer: "Full-time employees get 27 days of paid annual leave per calendar year " + c + ".", citations: [c], status: "ok", unanswered: []});', 'Done.');

describe('root-context compaction', () => {
  it('summarizes older turns, keeps the prefix fixed, and still finishes with valid citations', async () => {
    const kb = await makeKb();
    const gw = scriptedGateway({ steps: [js('const = 1;'), LEAVE_FIND, CITE, MORE, ROBOTS, SUBMIT_C] });
    const r = await runAgent(kb, gw, { compaction: { maxChars: 1, keepTurns: 1 } });
    expect(r.view.status).toBe('ok');
    expect(r.view.stoppedBy).toBe('done');
    expect(r.answer).toBe('Full-time employees get 27 days of paid annual leave per calendar year [1].');
    const c = r.view.citations[0];
    expect(kb.texts['handbook.md'].slice(c.start, c.end)).toBe(c.quote);

    // The fixed prefix (system + opening) is byte-identical in every step.
    for (const s of gw.steps) expect(s.messages.slice(0, 2)).toEqual(gw.steps[0].messages.slice(0, 2));
    // The last step: prefix, marker, summary, then exactly one verbatim turn.
    const last = gw.steps[gw.steps.length - 1];
    expect(last.messages).toHaveLength(6);
    expect(last.messages[2]).toMatchObject({ role: 'assistant' });
    expect(String(last.messages[2].content)).toMatch(/Turns 1–3 were compacted/);
    const summary = String(last.messages[3].content);
    expect(last.messages[3].role).toBe('user');
    expect(summary).toContain('Task: How many days of paid annual leave');
    expect(summary).toMatch(/- hits \(turn 1\) = kb\.grep\("annual leave", \{limit: 5\}\)/);
    expect(summary).toMatch(/- c \(turn 2\) = cite\(hits\[0\]/);
    expect(summary).toMatch(/\[c1\] handbook\.md: "Full-time employees receive 27 days/);
    expect(summary).toMatch(/Errors from earlier turns[\s\S]*SyntaxError/);
    // Document text in the summary is wrapped as untrusted data, so it is metered.
    expect(summary).toMatch(/<doc id="summary" docs="[^"]+" trust="untrusted">/);
    expect(String(last.messages[4].content)).toContain('const robots');

    const compactSpans = spans(r.events).filter((s) => s.label === 'Compacted earlier turns');
    expect(compactSpans.length).toBeGreaterThanOrEqual(2);
    expect(compactSpans[0]).toMatchObject({ kind: 'phase', status: 'done' });
    expect(compactSpans[0].detail).toMatch(/^turns 1–\d summarized · \S+ → \S+ characters \(~\S+ tokens\)$/);
  });

  it('does nothing below the threshold (default budget)', async () => {
    const kb = await makeKb();
    const gw = scriptedGateway({ steps: [LEAVE_FIND, CITE, SUBMIT_C] });
    const r = await runAgent(kb, gw);
    expect(r.view.status).toBe('ok');
    expect(spans(r.events).some((s) => s.label === 'Compacted earlier turns')).toBe(false);
    expect(gw.steps[2].messages).toHaveLength(6);
  });

  it('can be turned off', async () => {
    const kb = await makeKb();
    const gw = scriptedGateway({ steps: [LEAVE_FIND, CITE, MORE, SUBMIT_C] });
    const r = await runAgent(kb, gw, { compaction: false });
    expect(r.view.status).toBe('ok');
    expect(gw.steps[3].messages).toHaveLength(8);
  });

  it('replays deterministically on resume (compacted steps hit the cache)', async () => {
    const kb = await makeKb();
    const log = new MemoryRunLog();
    const now = () => 1_000_000;
    const crash = () => {
      throw new Error('tab closed');
    };
    const opts = { runLog: log, now, compaction: { maxChars: 1, keepTurns: 1 } };
    const gw1 = scriptedGateway({ steps: [LEAVE_FIND, CITE, MORE, crash, crash, crash] });
    const r1 = await runAgent(kb, gw1, opts);
    expect(r1.view.stoppedBy).toBe('error');
    const compactedWire = gw1.steps[3];
    expect(String(compactedWire.messages[3].content)).toContain('Summary of earlier turns');

    const gw2 = scriptedGateway({ steps: [SUBMIT_C] });
    const r2 = await runAgent(kb, gw2, { ...opts, resume: true });
    // Turns 1–3 came from the step cache; the one new step saw the same compacted history.
    expect(gw2.steps).toHaveLength(1);
    expect(gw2.steps[0].messages).toEqual(compactedWire.messages);
    expect(r2.view.status).toBe('ok');
    expect(r2.answer).toContain('27 days');
  });

  it('optionally lets a sub-model write the findings (cached, counted as a sub-call)', async () => {
    const kb = await makeKb();
    const gw = scriptedGateway({
      steps: [LEAVE_FIND, CITE, MORE, SUBMIT_C],
      llm: (it) => (it.id === 'compact' ? '- handbook.md: 27 days of paid annual leave per year (found with kb.grep).' : 'NOT FOUND'),
    });
    const r = await runAgent(kb, gw, { compaction: { maxChars: 1, keepTurns: 1, summarizer: 'model' } });
    expect(r.view.status).toBe('ok');
    const calls = gw.llmCalls.filter((c) => c.items.some((i) => i.id === 'compact'));
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0].items[0].prompt).toMatch(/Transcript of the turns to compress/);
    const summary = String(gw.steps[gw.steps.length - 1].messages[3].content);
    expect(summary).toContain('27 days of paid annual leave per year (found with kb.grep)');
    expect(r.view.usage!.subcalls).toBeGreaterThanOrEqual(1);
  });
});

// ---- over-budget approval (HiTL #4) ---------------------------------------------------------

const LEAVE_FIND_2 = js('const more = kb.bm25("paid leave days", {k: 3});\nprint(more.length);');
const TWO_LLM = js(`const a = llm("What is the leave entitlement?", [hits[0]]);
const b = llm("Again?", [hits[0]]);
print(String(a), isFailed(b));`);

describe('over-budget approval', () => {
  it('approved: the turn budget grows by 1.5× and the run finishes normally', async () => {
    const kb = await makeKb();
    const gw = scriptedGateway({ steps: [LEAVE_FIND, LEAVE_FIND_2, LEAVE_SUBMIT] });
    const a = approver({ 'over-budget': 'approved' });
    const r = await runAgent(kb, gw, { budgets: { turns: 2 }, approve: a.approve });
    expect(a.asked).toHaveLength(1);
    expect(a.asked[0]).toMatchObject({ id: 'run-1:over-budget:turns', kind: 'over-budget', title: 'Allow more turns for this question?' });
    expect(a.asked[0].detail).toMatch(/^Turn limit reached \(2 of 2 turns\)\. Continue with up to 3 turns \(1 more\)\?/);
    expect(lastUser(gw.steps[2])).toMatch(/the turn limit is now 3 turns/);
    expect(lastUser(gw.steps[2])).not.toContain(LAST_CALL.trim().slice(0, 40));
    expect(r.view.status).toBe('ok');
    expect(r.view.stoppedBy).toBe('done');
    expect(r.view.budgets?.turns).toBe(3);
  });

  it('denied: the current behaviour (grace turn, partial with stoppedBy)', async () => {
    const kb = await makeKb();
    const gw = scriptedGateway({ steps: [LEAVE_FIND, LEAVE_FIND_2, LEAVE_SUBMIT] });
    const a = approver({ 'over-budget': 'denied' });
    const r = await runAgent(kb, gw, { budgets: { turns: 2 }, approve: a.approve });
    expect(a.asked.map((q) => q.kind)).toEqual(['over-budget']);
    expect(lastUser(gw.steps[2])).toContain(LAST_CALL.trim().slice(0, 40));
    expect(r.view.status).toBe('partial');
    expect(r.view.stoppedBy).toBe('budget:turns');
  });

  it('no approver: never asks, stops as before', async () => {
    const kb = await makeKb();
    const gw = scriptedGateway({ steps: [LEAVE_FIND, LEAVE_FIND_2, LEAVE_SUBMIT] });
    const r = await runAgent(kb, gw, { budgets: { turns: 2 } });
    expect(approvals(r.events)).toHaveLength(0);
    expect(r.view.stoppedBy).toBe('budget:turns');
  });

  it('sub-calls: asks once with an estimate, the model can retry after the extension', async () => {
    const kb = await makeKb();
    const RETRY = js('const b2 = llm("Again?", [hits[0]]);\nprint(isFailed(b2), String(b2));');
    const gw = scriptedGateway({ steps: [LEAVE_FIND, TWO_LLM, RETRY, LEAVE_SUBMIT], llm: () => '27 days' });
    const a = approver({ 'over-budget': 'approved' });
    const r = await runAgent(kb, gw, { budgets: { subcalls: 1 }, approve: a.approve, budgetExtension: 3 });
    expect(a.asked).toHaveLength(1);
    expect(a.asked[0]).toMatchObject({ id: 'run-1:over-budget:subcalls', estimate: { subcalls: 2 } });
    expect(lastUser(gw.steps[2])).toMatch(/27 days true/);
    expect(lastUser(gw.steps[2])).toMatch(/sub-call limit is now 3 sub-calls/);
    expect(lastUser(gw.steps[3])).toMatch(/false 27 days/);
    expect(r.view.stoppedBy).toBe('done');
    expect(r.view.status).toBe('ok');
  });

  it('asks at most once per budget kind per question', async () => {
    const kb = await makeKb();
    const MORE_LLM = js('const d1 = llm("Q1?", [hits[0]]);\nconst d2 = llm("Q2?", [hits[0]]);\nprint(isFailed(d1), isFailed(d2));');
    const gw = scriptedGateway({ steps: [LEAVE_FIND, TWO_LLM, MORE_LLM, LEAVE_SUBMIT], llm: () => '27 days' });
    const a = approver({ 'over-budget': 'approved' });
    const r = await runAgent(kb, gw, { budgets: { subcalls: 1 }, approve: a.approve });
    expect(a.asked.filter((q) => q.id === 'run-1:over-budget:subcalls')).toHaveLength(1);
    expect(r.view.stoppedBy).toBe('budget:subcalls');
    expect(r.view.status).toBe('partial');
  });

  it('egress: approved extension lets the withheld observation through on the next try', async () => {
    const kb = await makeKb();
    const AGAIN = js('hits.slice(0, 1).forEach(h => print(h.docName, h.text.slice(0, 120)));');
    const gw = scriptedGateway({ steps: [LEAVE_FIND, AGAIN, LEAVE_SUBMIT] });
    const a = approver({ 'over-budget': 'approved' });
    const r = await runAgent(kb, gw, { budgets: { egressChars: 100 }, approve: a.approve });
    expect(lastUser(gw.steps[1])).toMatch(/Output withheld/);
    expect(a.asked[0]).toMatchObject({ kind: 'over-budget', id: 'run-1:over-budget:egress' });
    expect(a.asked[0].estimate?.egressChars).toBeGreaterThan(0);
    expect(lastUser(gw.steps[2])).toContain('27 days');
    expect(r.view.status).toBe('ok');
  });

  it('decisions are not extendable', async () => {
    const kb = await makeKb();
    const gw = scriptedGateway({ steps: [LEAVE_FIND, LEAVE_SUBMIT], decide: async (req) => ({ kind: 'decide', engine: 'decide', ms: 1, answers: req.questions.map((q) => (q.type === 'choice' ? { id: q.id, type: 'choice' as const, choice: q.id === 'G0:policy' ? 'ok' : q.id === 'G1:route' ? 'kb' : q.id.startsWith('G9') ? 'supported' : q.options[0], p: 0.9 } : { id: q.id, type: 'noul' as const, p: 0.05 })) }) });
    const a = approver({ 'over-budget': 'approved' });
    const r = await runAgent(kb, gw, { budgets: { decisions: 2 }, approve: a.approve });
    expect(a.asked.some((q) => q.kind === 'over-budget')).toBe(false);
    expect(r.view.stoppedBy).toBe('budget:decisions');
  });
});

// ---- sensitive-egress approval (HiTL #3) --------------------------------------------------------

const OWNER_FIND = js('const o = kb.grep("Owner", {limit: 2}); print(o[0].text);');
const OWNER_SUBMIT = (phone: string) =>
  js(`const c = cite(o[0], {quote: "Owner: Dana Smit, phone ${phone}"});
submit({answer: "The pilot owner is Dana Smit (phone ${phone}) " + c + ".", citations: [c], status: "ok", unanswered: []});`);
const OWNER_Q = 'Who owns the Rotterdam pilot and how do I call them?';
const ALL_BUT_PHONE = { types: ['EMAIL', 'CARD', 'IBAN', 'SSN', 'APIKEY'] as ('EMAIL' | 'CARD' | 'IBAN' | 'SSN' | 'APIKEY')[] };

describe('sensitive-egress approval', () => {
  it('default (redact everything): never asks', async () => {
    const kb = await makeKb();
    const a = approver({});
    const gw = scriptedGateway({ steps: [OWNER_FIND, OWNER_SUBMIT('[PHONE_1]')] });
    const r = await runAgent(kb, gw, { question: OWNER_Q, approve: a.approve });
    expect(a.asked).toHaveLength(0);
    expect(JSON.stringify(gw.steps)).not.toContain('1234 5678');
    expect(r.answer).toContain('+31 6 1234 5678');
  });

  it('a category redaction keeps: asks once, with counts and never the value; approved sends it', async () => {
    const kb = await makeKb();
    const a = approver({ 'sensitive-egress': 'approved' });
    const gw = scriptedGateway({ steps: [OWNER_FIND, OWNER_SUBMIT('+31 6 1234 5678')] });
    const r = await runAgent(kb, gw, { question: OWNER_Q, approve: a.approve, redactPii: ALL_BUT_PHONE });
    const asked = a.asked.filter((q) => q.kind === 'sensitive-egress');
    expect(asked).toHaveLength(1);
    expect(asked[0].id).toBe('run-1:sensitive-egress:pii');
    expect(asked[0].detail).toMatch(/1 phone number/);
    expect(JSON.stringify(asked[0])).not.toMatch(/1234|5678/);
    expect(lastUser(gw.steps[1])).toContain('+31 6 1234 5678');
    expect(r.view.status).toBe('ok');
    expect(r.answer).toContain('+31 6 1234 5678');
  });

  it('denied ("don\'t send") or "redact": the category is redacted from then on and restored locally', async () => {
    for (const answer of ['denied', 'redact'] as const) {
      const kb = await makeKb();
      const a = approver({ 'sensitive-egress': answer });
      const gw = scriptedGateway({ steps: [OWNER_FIND, OWNER_SUBMIT('[PHONE_1]')] });
      const r = await runAgent(kb, gw, { question: OWNER_Q, approve: a.approve, redactPii: ALL_BUT_PHONE });
      expect(a.asked.filter((q) => q.kind === 'sensitive-egress')).toHaveLength(1);
      expect(JSON.stringify(gw.steps)).not.toContain('1234 5678');
      expect(lastUser(gw.steps[1])).toContain('[PHONE_1]');
      expect(r.answer).toContain('+31 6 1234 5678');
      expect(r.view.citations[0].quote).toBe('Owner: Dana Smit, phone +31 6 1234 5678');
    }
  });

  it('no approver: redacts (sensitive actions are denied) and logs the request', async () => {
    const kb = await makeKb();
    const gw = scriptedGateway({ steps: [OWNER_FIND, OWNER_SUBMIT('[PHONE_1]')] });
    const r = await runAgent(kb, gw, { question: OWNER_Q, redactPii: false });
    expect(approvals(r.events).filter((q) => q.kind === 'sensitive-egress')).toHaveLength(1);
    expect(JSON.stringify(gw.steps)).not.toContain('1234 5678');
    expect(r.answer).toContain('+31 6 1234 5678');
  });

  it('opt-in snippet limit: longer passages need consent; denied cuts them to the limit', async () => {
    const kb = await makeKb();
    const READ = js('const hs = kb.bm25("unused leave carried over annual", {k: 3});\nhs.forEach(h => print(h.text));');
    const SUBMIT = js(`const hits = kb.grep("annual leave", {limit: 5});
const c = cite(hits[0], {quote: "Full-time employees receive 27 days of paid annual leave per calendar year"});
submit({answer: "Full-time employees get 27 days of paid annual leave per calendar year " + c + ".", citations: [c], status: "ok", unanswered: []});`);
    const a = approver({ 'sensitive-egress': 'denied' });
    const gw = scriptedGateway({ steps: [READ, SUBMIT] });
    const r = await runAgent(kb, gw, { approve: a.approve, snippetConsentChars: 120 });
    const asked = a.asked.filter((q) => q.id === 'run-1:sensitive-egress:passages');
    expect(asked).toHaveLength(1);
    expect(asked[0].detail).toMatch(/snippets are up to 120/);
    expect(lastUser(gw.steps[1])).toMatch(/characters not sent: longer passages were not approved/);
    expect(r.view.status).toBe('ok');

    const kb2 = await makeKb();
    const a2 = approver({ 'sensitive-egress': 'approved' });
    const gw2 = scriptedGateway({ steps: [READ, SUBMIT] });
    await runAgent(kb2, gw2, { approve: a2.approve, snippetConsentChars: 120 });
    expect(lastUser(gw2.steps[1])).not.toMatch(/not approved/);
    expect(lastUser(gw2.steps[1])).toContain('Unused leave of up to 5 days');
  });
});

// ---- cross-tab lock -------------------------------------------------------------------------------

/** Minimal Web Locks (exclusive mode, ifAvailable, signal). */
class FakeLocks {
  private held = new Set<string>();
  private waiters = new Map<string, (() => void)[]>();

  async request<T>(name: string, a: unknown, b?: unknown): Promise<T> {
    const opts = (typeof a === 'function' ? {} : a) as { ifAvailable?: boolean; signal?: AbortSignal };
    const cb = (typeof a === 'function' ? a : b) as (lock: { name: string } | null) => Promise<T> | T;
    if (opts.ifAvailable && this.held.has(name)) return cb(null);
    while (this.held.has(name)) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
      await new Promise<void>((resolve, reject) => {
        const list = this.waiters.get(name) ?? [];
        list.push(resolve);
        this.waiters.set(name, list);
        opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason ?? new DOMException('Aborted', 'AbortError')), { once: true });
      });
    }
    this.held.add(name);
    try {
      return await cb({ name });
    } finally {
      this.held.delete(name);
      for (const w of this.waiters.get(name) ?? []) w();
      this.waiters.delete(name);
    }
  }

  /** Another tab holds the lock until the returned function is called. */
  holdElsewhere(name: string): () => void {
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    void this.request(name, {}, () => done);
    return release;
  }
}

describe('cross-tab run lock', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('runs at once when the lock is free', async () => {
    const locks = new FakeLocks();
    vi.stubGlobal('navigator', { locks });
    const kb = await makeKb();
    const r = await runAgent(kb, scriptedGateway({ steps: [LEAVE_FIND, LEAVE_SUBMIT] }));
    expect(r.view.status).toBe('ok');
    expect(spans(r.events).some((s) => s.id === 'run-1:lock')).toBe(false);
  });

  it('a second tab waits (visible in the trace, not in the run log), then runs', async () => {
    const locks = new FakeLocks();
    vi.stubGlobal('navigator', { locks });
    const release = locks.holdElsewhere('kb-run:run-1');
    const kb = await makeKb();
    const log = new MemoryRunLog();
    const seen: KbAgentEvent[] = [];
    const gw = scriptedGateway({ steps: [LEAVE_FIND, LEAVE_SUBMIT] });
    const p = runAgent(kb, gw, {
      runLog: log,
      emit: (e) => {
        seen.push(e);
        if (e.t === 'span' && e.id === 'run-1:lock' && e.status === 'running') setTimeout(release, 20);
      },
    });
    const r = await p;
    const lockSpans = spans(seen).filter((s) => s.id === 'run-1:lock');
    expect(lockSpans.map((s) => s.status)).toEqual(['running', 'done']);
    expect(lockSpans[0].label).toMatch(/Waiting for another tab/);
    expect(r.view.status).toBe('ok');
    expect((await log.load('run-1')).some((e) => e.t === 'span' && e.id === 'run-1:lock')).toBe(false);
  });

  it('gives up after the timeout with the old error', async () => {
    const locks = new FakeLocks();
    vi.stubGlobal('navigator', { locks });
    const release = locks.holdElsewhere('kb-run:run-1');
    const kb = await makeKb();
    const gw = scriptedGateway({ steps: [LEAVE_FIND, LEAVE_SUBMIT] });
    const r = await runAgent(kb, gw, { lockWaitMs: 30 });
    release();
    expect(finish(r.events)).toMatchObject({ status: 'failed', stoppedBy: 'error' });
    expect(r.view.error).toBe('This run is already active in another tab.');
    expect(gw.total).toBe(0);
  });

  it('the stop button ends the wait', async () => {
    const locks = new FakeLocks();
    vi.stubGlobal('navigator', { locks });
    const release = locks.holdElsewhere('kb-run:run-1');
    const kb = await makeKb();
    const ctrl = new AbortController();
    const gw = scriptedGateway({ steps: [LEAVE_FIND, LEAVE_SUBMIT] });
    const r = await runAgent(kb, gw, {
      signal: ctrl.signal,
      emit: (e) => {
        if (e.t === 'span' && e.id === 'run-1:lock' && e.status === 'running') setTimeout(() => ctrl.abort(), 10);
      },
    });
    release();
    expect(finish(r.events)).toMatchObject({ status: 'partial', stoppedBy: 'user-abort' });
    expect(r.view.state).toBe('aborted');
    expect(r.events.some((e) => e.t === 'error')).toBe(false);
    expect(gw.total).toBe(0);
  });
});

