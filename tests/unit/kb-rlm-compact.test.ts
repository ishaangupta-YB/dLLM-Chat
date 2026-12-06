// Pure pieces behind the long-run and HiTL features: compaction helpers,
// ledger extension/pause, PII scan and the consent gateway.
import { describe, expect, it } from 'vitest';
import type { WireMessage } from '@/lib/ai/types';
import type { KbApprovalRequest, KbApprovalResponse, KbStepRequest, ModelGateway } from '@/lib/kb/contracts';
import { LOOKUP_BUDGETS } from '@/lib/kb/contracts';
import type { IssuedCitation } from '@/lib/kb/cite/registry';
import { describePiiCounts, PiiRedactor } from '@/lib/kb/guard/pii';
import { findDocSegments, wrapDoc } from '@/lib/kb/guard/spotlight';
import { clipDocSegments, consentGateway, longestDocSegment } from '@/lib/kb/privacy/consent';
import { buildSummary, definitionOf, estimateTokens, findCut, historyChars, summaryDocChars, transcriptOf, type SummaryInput } from '@/lib/kb/rlm/compact';
import { BudgetExceeded, BudgetLedger } from '@/lib/kb/rlm/ledger';

const sys: WireMessage = { role: 'system', content: 'S' };
const open: WireMessage = { role: 'user', content: 'O' };
const a = (n: number): WireMessage => ({ role: 'assistant', content: `a${n}` });
const u = (n: number): WireMessage => ({ role: 'user', content: `o${n}` });

describe('compaction helpers', () => {
  it('findCut keeps the prefix and the last N turns, cutting at an assistant message', () => {
    const msgs = [sys, open, a(1), u(1), a(2), u(2), a(3), u(3)];
    expect(findCut(msgs, 1, () => false)).toEqual({ start: 2, end: 6 });
    expect(findCut(msgs, 2, () => false)).toEqual({ start: 2, end: 4 });
    expect(findCut(msgs, 3, () => false)).toBeNull();
    expect(findCut([sys, open], 1, () => false)).toBeNull();
  });

  it('findCut treats an earlier marker + summary as part of the block, never as a kept turn', () => {
    const marker: WireMessage = { role: 'assistant', content: '(compacted)' };
    const msgs = [sys, open, marker, { role: 'user', content: 'summary' } as WireMessage, a(3), u(3), a(4), u(4)];
    const isMarker = (m: WireMessage) => m === marker;
    expect(findCut(msgs, 1, isMarker)).toEqual({ start: 2, end: 6 });
    // Only the marker and one real turn: nothing real to drop.
    expect(findCut([sys, open, marker, msgs[3], a(3), u(3)], 1, isMarker)).toBeNull();
  });

  it('findCut keeps safe-mode tool results with their assistant call', () => {
    const call: WireMessage = { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'kb_grep', arguments: '{}' } }] };
    const res: WireMessage = { role: 'tool', tool_call_id: 't1', content: 'hits' };
    const msgs = [sys, open, a(1), u(1), call, res, a(3), u(3)];
    expect(findCut(msgs, 2, () => false)).toEqual({ start: 2, end: 4 });
    expect(historyChars(msgs)).toBe(1 + 1 + 2 + 2 + 'kb_grep'.length + 2 + 4 + 2 + 2);
    expect(estimateTokens(10)).toBe(3);
  });

  it('definitionOf finds the defining statement', () => {
    const code = 'const hits = kb.grep("x", {limit: 5});\nlet n = hits.length; var {a, b} = obj;\nfunction pick(h, i) { return h; }\ncount = 3;';
    expect(definitionOf('hits', code)).toBe('kb.grep("x", {limit: 5})');
    expect(definitionOf('n', code)).toBe('hits.length');
    expect(definitionOf('b', code)).toBe('obj');
    expect(definitionOf('pick', code)).toBe('function(h, i)');
    expect(definitionOf('count', code)).toBe('3');
    expect(definitionOf('$x', 'const $x = 1')).toBe('1');
    expect(definitionOf('missing', code)).toBeUndefined();
    expect(definitionOf('hits', 'if (hits == null) print(1)')).toBeUndefined();
  });

  const cit = (token: string, quote: string): IssuedCitation => ({ token, docId: 'd1', docName: 'handbook.md', start: 10, end: 10 + quote.length, quote, quoteHash: 'h', locator: {}, tier: 'exact', agent: '0', turn: 1 });
  const input: SummaryInput = {
    task: 'How many days of leave?',
    fromTurn: 1,
    toTurn: 2,
    vars: [{ name: 'hits', turn: 1, from: 'kb.grep("leave")' }, { name: 'orphan' }],
    citations: [cit('c1', 'Employees receive 27 days of paid leave')],
    turns: [
      { turn: 1, code: 'const hits = kb.grep("leave")', output: 'handbook.md 120 Employees receive 27 days', docIds: ['d1'], newVars: ['hits'] },
      { turn: 2, code: 'hits.map(h => h.bad())', error: 'TypeError: not a function', docIds: [], newVars: [] },
    ],
    errors: ['turn 2: TypeError: not a function'],
    evidenceCount: 3,
  };

  it('buildSummary is deterministic and carries task, variables, tokens, findings and errors', () => {
    const s = buildSummary(input);
    expect(buildSummary(input)).toBe(s);
    expect(s).toContain('Task: How many days of leave?');
    expect(s).toContain('- hits (turn 1) = kb.grep("leave")');
    expect(s).toContain('- orphan\n');
    expect(s).toContain('- [c1] handbook.md: "Employees receive 27 days of paid leave"');
    expect(s).toContain('- turn 1: `const hits = kb.grep("leave")` → handbook.md 120 Employees receive 27 days');
    expect(s).toContain('- turn 2: `hits.map(h => h.bad())` → error: TypeError: not a function');
    expect(s).toMatch(/do not repeat them\):\n- turn 2: TypeError/);
    expect(s).toContain('Evidence found so far: 3 passages.');
    // Document text is wrapped, so the meter sees it.
    const segs = findDocSegments(s);
    expect(segs).toHaveLength(1);
    expect(segs[0].docIds).toEqual(['d1']);
    expect(summaryDocChars(s)).toBe(segs[0].text.length);
  });

  it('buildSummary without document text keeps tokens and code only, unwrapped', () => {
    const s = buildSummary({ ...input, noDocText: true });
    expect(summaryDocChars(s)).toBe(0);
    expect(s).toContain('- [c1] handbook.md: characters 10–49');
    expect(s).not.toContain('27 days');
    expect(s).toContain('Code the compacted turns ran:\n- turn 1: `const hits = kb.grep("leave")`');
  });

  it('buildSummary prefers model notes for the findings and bounds long inputs', () => {
    const s = buildSummary({ ...input, modelNotes: '- found 27 days in handbook.md' });
    expect(s).toContain('- found 27 days in handbook.md');
    expect(s).not.toContain('→ handbook.md 120');
    const many = buildSummary({
      ...input,
      vars: Array.from({ length: 60 }, (_, i) => ({ name: `v${i}`, turn: i })),
      turns: Array.from({ length: 40 }, (_, i) => ({ turn: i + 1, code: `step${i}()`, output: 'x'.repeat(2000), docIds: ['d1'], newVars: [] })),
    });
    expect(many).toContain('… and 20 more');
    expect(many.length).toBeLessThan(9_000);
    // Every turn keeps at least its code line; the newest keep their output.
    expect(many).toContain('- turn 1: `step0()`');
    expect(many).toMatch(/- turn 40: `step39\(\)` → x{100}/);
  });

  it('transcriptOf renders roles and tool calls and clips', () => {
    const call: WireMessage = { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'kb_grep', arguments: '{"pattern":"x"}' } }] };
    expect(transcriptOf([a(1), u(1), call], 10_000)).toBe('[assistant]\na1\n\n[user]\no1\n\n[assistant]\nkb_grep({"pattern":"x"})');
    expect(transcriptOf([{ role: 'user', content: 'y'.repeat(5000) }], 1000).length).toBeLessThan(1200);
  });
});

describe('BudgetLedger extension and pause', () => {
  it('extends a tripped budget by the factor and clears the trip', () => {
    const l = new BudgetLedger({ ...LOOKUP_BUDGETS, subcalls: 2 });
    l.reserve('subcalls', 2);
    expect(() => l.reserve('subcalls')).toThrow(BudgetExceeded);
    expect(l.reason()).toBe('subcalls');
    expect(l.extend('subcalls', 1.5, { dryRun: true })).toEqual({ from: 2, to: 3 });
    expect(l.budgets.subcalls).toBe(2);
    expect(l.extend('subcalls', 1.5)).toEqual({ from: 2, to: 3 });
    expect(l.reason()).toBeNull();
    l.reserve('subcalls');
    expect(l.counts.subcalls).toBe(3);
  });

  it('grows each kind and refuses depth and decisions', () => {
    let t = 0;
    const l = new BudgetLedger({ ...LOOKUP_BUDGETS }, { now: () => t, maxTokens: 1000 });
    expect(l.extend('turns', 1.5)).toEqual({ from: 10, to: 15 });
    expect(l.extend('egress', 1.5)).toEqual({ from: 120_000, to: 180_000 });
    t = 100_000; // past the 90 s budget
    expect(l.extend('wallclock', 1.5)).toEqual({ from: 90_000, to: 145_000 });
    expect(l.extend('tokens', 2)).toEqual({ from: 1000, to: 2000 });
    expect(l.maxTokens).toBe(2000);
    expect(l.extend('depth', 2)).toBeNull();
    expect(l.extend('decisions', 2)).toBeNull();
    // The factor is clamped to at most 4×.
    expect(l.extend('turns', 100)).toEqual({ from: 15, to: 60 });
  });

  it('pause() stops the wall clock (nested)', () => {
    let t = 0;
    const l = new BudgetLedger({ ...LOOKUP_BUDGETS }, { now: () => t });
    t = 1000;
    l.pause();
    l.pause();
    t = 50_000;
    expect(l.elapsedMs).toBe(1000);
    l.resume();
    t = 60_000;
    expect(l.elapsedMs).toBe(1000);
    l.resume();
    t = 61_000;
    expect(l.elapsedMs).toBe(2000);
    l.resume(); // unbalanced: no effect
    expect(l.elapsedMs).toBe(2000);
  });
});

describe('PII categories and scan', () => {
  const text = 'Mail jan@example.com or jan@example.com, call +31 6 1234 5678, card 4111 1111 1111 1111. Already [EMAIL_1].';

  it('redacts only the configured categories and can add more', () => {
    const r = new PiiRedactor({ types: ['EMAIL'] });
    expect(r.enabled).toBe(true);
    expect(r.keptTypes).toEqual(['PHONE', 'CARD', 'IBAN', 'SSN', 'APIKEY']);
    const out = r.redact(text);
    expect(out.text).toContain('[EMAIL_1]');
    expect(out.text).toContain('+31 6 1234 5678');
    r.addTypes(['PHONE']);
    expect(r.redact(text).text).not.toContain('1234 5678');
    expect(new PiiRedactor(false).enabled).toBe(false);
    expect(new PiiRedactor({ types: [] }).enabled).toBe(false);
    expect(new PiiRedactor(true).keptTypes).toEqual([]);
  });

  it('scan counts distinct values per category, ignores placeholders, never returns values', () => {
    const r = new PiiRedactor(false);
    expect(r.scan(text)).toEqual({ EMAIL: 1, PHONE: 1, CARD: 1 });
    expect(r.scan(text, ['PHONE'])).toEqual({ PHONE: 1 });
    expect(r.scan('')).toEqual({});
    expect(describePiiCounts({ EMAIL: 2, PHONE: 1 })).toBe('2 email addresses and 1 phone number');
    expect(describePiiCounts({ EMAIL: 1, PHONE: 1, CARD: 3 })).toBe('1 email address, 1 phone number and 3 payment card numbers');
    expect(describePiiCounts({})).toBe('');
  });
});

describe('consentGateway', () => {
  const doc = (text: string) => wrapDoc({ id: 'turn1', docs: ['d1'], text });
  function inner() {
    const sent: KbStepRequest[] = [];
    const gw: ModelGateway = {
      async step(req) {
        sent.push(req);
        return { text: 'ok', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'stop' };
      },
      async llm(req) {
        return { kind: 'llm', provider: 'mercury', model: 'm', results: req.items.map((i) => ({ id: i.id, ok: true, text: i.prompt })) };
      },
      async decide(req) {
        return { kind: 'decide', engine: 'decide', answers: [{ id: 'x', type: 'noul', p: 0 }], ms: 1, usage: { promptTokens: req.state.length, completionTokens: 0 } };
      },
    };
    return { sent, gw };
  }
  const step = (content: string): KbStepRequest => ({ model: 'm', messages: [{ role: 'user', content }] });

  it('asks once for kept PII (counts only), and applies the answer to every later call', async () => {
    for (const [answer, expectRaw] of [['approved', true], ['redact', false], ['denied', false]] as const) {
      const asked: KbApprovalRequest[] = [];
      const ask = async (req: KbApprovalRequest): Promise<KbApprovalResponse> => {
        asked.push(req);
        await new Promise((r) => setTimeout(r, 5));
        return answer === 'approved' ? { id: req.id, type: 'approved' } : answer === 'redact' ? { id: req.id, type: 'redact' } : { id: req.id, type: 'denied' };
      };
      const redactor = new PiiRedactor({ types: ['EMAIL'] });
      const { sent, gw } = inner();
      const c = consentGateway(gw, { runId: 'r', redactor, ask, egressMode: () => 'snippets' });
      // Two concurrent calls share one question.
      await Promise.all([c.step(step('call +31 6 1234 5678'), () => {}), c.step(step('again +31 6 1234 5678'), () => {})]);
      const res = await c.llm({ kind: 'llm', items: [{ id: 'i', prompt: 'x +31 6 1234 5678' }] });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ id: 'r:sensitive-egress:pii', kind: 'sensitive-egress' });
      expect(asked[0].detail).toContain('1 phone number');
      expect(JSON.stringify(asked[0])).not.toContain('5678');
      const all = JSON.stringify(sent) + res.results[0].text;
      expect(all.includes('1234 5678')).toBe(expectRaw);
      if (!expectRaw) expect(redactor.restore(res.results[0].text!)).toBe('x +31 6 1234 5678');
      expect(c.decisions.pii).toBe(answer === 'approved' ? 'allow' : 'redact');
    }
  });

  it('does nothing when every category is redacted or nothing sensitive is sent', async () => {
    const asked: KbApprovalRequest[] = [];
    const ask = async (req: KbApprovalRequest): Promise<KbApprovalResponse> => (asked.push(req), { id: req.id, type: 'approved' });
    const { sent, gw } = inner();
    const req = step('call [PHONE_1] about ' + doc('x'.repeat(500)));
    await consentGateway(gw, { runId: 'r', redactor: new PiiRedactor(true), ask, egressMode: () => 'snippets' }).step(req, () => {});
    await consentGateway(gw, { runId: 'r', redactor: new PiiRedactor(false), ask, egressMode: () => 'snippets' }).decide({ kind: 'decide', state: 'no pii here', questions: [] });
    expect(asked).toHaveLength(0);
    expect(sent[0]).toEqual(req);
  });

  it('opt-in snippet limit: asks in snippets mode only; denied clips the segments', async () => {
    const asked: KbApprovalRequest[] = [];
    const ask = async (req: KbApprovalRequest): Promise<KbApprovalResponse> => (asked.push(req), { id: req.id, type: 'denied' });
    const { sent, gw } = inner();
    const long = doc('A'.repeat(300) + 'B'.repeat(300));
    let mode: 'snippets' | 'deep' = 'deep';
    const c = consentGateway(gw, { runId: 'r', redactor: new PiiRedactor(true), ask, egressMode: () => mode, maxSnippetChars: 100 });
    await c.step(step(long), () => {});
    expect(asked).toHaveLength(0);
    expect(sent[0].messages[0].content).toBe(long);
    mode = 'snippets';
    await c.step(step(`short ${doc('ok')} and ${long}`), () => {});
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ id: 'r:sensitive-egress:passages', estimate: { egressChars: 600 } });
    const out = String(sent[1].messages[0].content);
    const segs = findDocSegments(out);
    expect(segs.map((s) => s.text.startsWith('ok'))).toEqual([true, false]);
    expect(segs[1].text).toMatch(/^A{60}\n\[… 500 characters not sent: longer passages were not approved …\]\nB{40}$/);
    expect(longestDocSegment(long)).toBe(600);
    expect(clipDocSegments(doc('short'), 100)).toBe(doc('short'));
  });
});
