// Citation registry and answer verification (alignment, quoted text, G9,
// abstain rule, renumbering).
import { beforeAll, describe, expect, it } from 'vitest';
import type { KbAgentEvent, KbCallRequest, KbCallResponse } from '@/lib/kb/contracts';
import { CitationRegistry, tokensIn } from '@/lib/kb/cite/registry';
import { dropUnsupported, isClaim, verifyAnswer } from '@/lib/kb/cite/verify';
import type { GateContext } from '@/lib/kb/decide/gates';
import { BudgetLedger } from '@/lib/kb/rlm/ledger';
import { LOOKUP_BUDGETS } from '@/lib/kb/contracts';
import { makeKb, scriptedGateway, type TestKb } from './kb-agent-helpers';

let kb: TestKb;
beforeAll(async () => {
  kb = await makeKb();
});

function gates(verdict?: string, local = false): GateContext {
  const gw = scriptedGateway({
    steps: [],
    decide: async (req: Extract<KbCallRequest, { kind: 'decide' }>): Promise<Extract<KbCallResponse, { kind: 'decide' }>> => ({
      kind: 'decide',
      engine: 'decide',
      ms: 1,
      answers: req.questions.map((q) => ({ id: q.id, type: 'choice' as const, choice: verdict ?? 'supported', p: 0.9 })),
    }),
  });
  const events: KbAgentEvent[] = [];
  return { runId: 'v', gateway: gw, ledger: new BudgetLedger(LOOKUP_BUDGETS), emit: (e) => events.push(e), local, signal: new AbortController().signal, marker: '^' };
}

function issue(reg: CitationRegistry, name: string, quote: string) {
  const docId = kb.docIds[name];
  const start = kb.texts[name].indexOf(quote);
  if (start < 0) throw new Error(`quote not in ${name}`);
  return reg.issue({ docId, docName: name, start, end: start + quote.length, quote, locator: {}, tier: 'exact', agent: '0', turn: 1 });
}

describe('CitationRegistry', () => {
  it('issues one token per span and renumbers in order of use', () => {
    const reg = new CitationRegistry();
    const a = issue(reg, 'handbook.md', '27 days of paid annual leave');
    const b = issue(reg, 'notes.txt', 'The pilot covers 12 robots.');
    expect(issue(reg, 'handbook.md', '27 days of paid annual leave').token).toBe(a.token);
    expect(tokensIn(`x [${b.token}] y [${a.token}, ${b.token}]`)).toEqual([b.token, a.token, b.token]);
    const r = reg.renumber(`One [${b.token}]. Two [${a.token}].`, () => 'supported', () => 'exact');
    expect(r.text).toBe('One [1]. Two [2].');
    expect(r.citations.map((c) => c.docName)).toEqual(['notes.txt', 'handbook.md']);
    expect(reg.unknownTokens('see [c99]', [])).toEqual(['c99']);
    // Prose "[2]" is escaped so it cannot become a citation chip; code is untouched.
    const p = reg.renumber(`See step [2] of the checklist [${a.token}]. Links [3](x) stay. \`arr[2]\``, () => 'supported');
    expect(p.text).toBe('See step \\[2\\] of the checklist [1]. Links [3](x) stay. `arr[2]`');
  });
});

describe('verifyAnswer', () => {
  it('passes a supported answer and renumbers citations', async () => {
    const reg = new CitationRegistry();
    const c = issue(reg, 'handbook.md', 'Full-time employees receive 27 days of paid annual leave per calendar year');
    const v = await verifyAnswer(`Full-time employees get 27 days of paid leave a year [${c.token}].`, { service: kb.service, registry: reg, gates: gates() });
    expect(v.abstain).toBe(false);
    expect(v.unverified).toBe(false);
    expect(v.text).toBe('Full-time employees get 27 days of paid leave a year [1].');
    expect(v.citations[0]).toMatchObject({ n: 1, verdict: 'supported', tier: 'exact' });
    expect(v.feedback).toBeNull();
  });

  it('abstains when the key claim is contradicted, with repair feedback', async () => {
    const reg = new CitationRegistry();
    const c = issue(reg, 'handbook.md', 'Full-time employees receive 27 days of paid annual leave per calendar year');
    const v = await verifyAnswer(`Full-time employees get 40 days of leave [${c.token}].`, { service: kb.service, registry: reg, gates: gates('contradicted') });
    expect(v.abstain).toBe(true);
    expect(v.feedback).toMatch(/Not supported by its citations/);
  });

  it('abstains below 70% supported claims', async () => {
    const reg = new CitationRegistry();
    const c = issue(reg, 'handbook.md', 'Full-time employees receive 27 days of paid annual leave per calendar year');
    const answer = `Leave is 27 days [${c.token}]. Leave doubles after five years. Leave can be sold back. Managers approve leave in writing.`;
    const v = await verifyAnswer(answer, { service: kb.service, registry: reg, gates: gates() });
    expect(v.supportedRatio).toBeLessThan(0.7);
    expect(v.abstain).toBe(true);
    const trimmed = dropUnsupported(answer, v.claims);
    expect(trimmed).toBe(`Leave is 27 days [${c.token}].`);
  });

  it('rejects quoted text that is not in the cited passage', async () => {
    const reg = new CitationRegistry();
    const c = issue(reg, 'handbook.md', 'Full-time employees receive 27 days of paid annual leave per calendar year');
    const v = await verifyAnswer(`The handbook says "employees receive 40 days of paid annual leave" [${c.token}].`, { service: kb.service, registry: reg, gates: gates() });
    expect(v.claims[0].verdict).toBe('unsupported');
    expect(v.claims[0].problems.join()).toMatch(/quoted text not found/);
  });

  it('drops tokens whose passage vanished and never-issued tokens', async () => {
    const reg = new CitationRegistry();
    const ghost = reg.issue({ docId: kb.docIds['handbook.md'], docName: 'handbook.md', start: 0, end: 20, quote: 'text that is not there', locator: {}, tier: 'exact', agent: '0', turn: 1 });
    const v = await verifyAnswer(`Leave is generous [${ghost.token}] [c77].`, { service: kb.service, registry: reg, gates: gates() });
    expect(v.invalidTokens.sort()).toEqual(['c77', ghost.token].sort());
    expect(v.text).not.toMatch(/\[c/);
  });

  it('marks claims unverified (not passed silently) when G9 cannot run', async () => {
    const reg = new CitationRegistry();
    const c = issue(reg, 'handbook.md', 'Full-time employees receive 27 days of paid annual leave per calendar year');
    const v = await verifyAnswer(`Employees get 27 days [${c.token}].`, { service: kb.service, registry: reg, gates: gates(undefined, true) });
    expect(v.unverified).toBe(true);
    expect(v.citations[0].verdict).toBe('unverified');
    expect(v.abstain).toBe(false);
  });

  it('headings, connectives and "not found" sentences are not claims', () => {
    expect(isClaim('Here is what I found:')).toBe(false);
    expect(isClaim('The documents do not mention a bonus scheme.')).toBe(false);
    expect(isClaim('Full-time employees get 27 days of leave.')).toBe(true);
  });
});

describe('verifyAnswer: numbers computed from cited figures', () => {
  const setup = () => {
    const reg = new CitationRegistry();
    const a = issue(reg, 'notes.txt', 'The pilot covers 12 robots.');
    const b = issue(reg, 'handbook.md', '27 days of paid annual leave');
    return { reg, a, b };
  };

  it('accepts a sentence that shows its calculation over cited numbers', async () => {
    const { reg, a, b } = setup();
    const answer = `The pilot covers 12 robots [${a.token}]. Staff get 27 days of leave [${b.token}]. Together that is 12 + 27 = 39.`;
    const v = await verifyAnswer(answer, { service: kb.service, registry: reg, gates: gates() });
    const calc = v.claims.find((c) => c.text.includes('39'));
    expect(calc?.verdict).toBe('supported');
    expect(calc?.problems).toEqual(['computed from cited figures']);
  });

  it('does not accept an uncited number that merely happens to be derivable', async () => {
    const { reg, a, b } = setup();
    const answer = `The pilot covers 12 robots [${a.token}]. Staff get 27 days of leave [${b.token}]. Refunds take 15 days.`;
    const v = await verifyAnswer(answer, { service: kb.service, registry: reg, gates: gates() });
    expect(v.claims.find((c) => c.text.includes('Refunds'))?.verdict).toBe('unsupported');
  });
});
