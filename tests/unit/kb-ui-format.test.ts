import { describe, expect, it } from 'vitest';
import {
  anchorCitation,
  budgetRows,
  citationLabel,
  citationsToMarkdown,
  citedNumbers,
  decisionTitle,
  egressSummary,
  fanOutProgress,
  formatBytes,
  formatMs,
  formatTokens,
  formatUsd,
  groupCitationsByDoc,
  locatorLabel,
  parseCitationMarkers,
  primitiveTitle,
  shortArg,
  turnSummary,
  viewerWindow,
} from '@/components/kb/format';
import { emptyRunView } from '@/lib/kb/agent/apply-event';
import type { KbCitation, KbRunView } from '@/lib/kb/contracts';
import { LOOKUP_BUDGETS } from '@/lib/kb/contracts';

const cite = (n: number, over: Partial<KbCitation> = {}): KbCitation => ({
  n,
  docId: `d${n}`,
  docName: `Doc ${n}.pdf`,
  start: 0,
  end: 5,
  quote: 'hello',
  quoteHash: 'x',
  locator: { page: n },
  tier: 'exact',
  verdict: 'supported',
  ...over,
});

describe('citation markers', () => {
  it('splits text and [cN] markers, merging adjacent ones', () => {
    expect(parseCitationMarkers('A [c1] b [c2][c3] c [c1, c4].')).toEqual([
      { type: 'text', text: 'A ' },
      { type: 'cite', ns: [1], raw: '[c1]' },
      { type: 'text', text: ' b ' },
      { type: 'cite', ns: [2, 3], raw: '[c2][c3]' },
      { type: 'text', text: ' c ' },
      { type: 'cite', ns: [1, 4], raw: '[c1, c4]' },
      { type: 'text', text: '.' },
    ]);
  });

  it('leaves an escaped prose \\[2\\] as text even when 2 is a citation', () => {
    expect(citationsToMarkdown('Owner is Tomasz [2]. See step \\[2\\] of the list.', [cite(1), cite(2)])).toBe(
      'Owner is Tomasz [2](#kb-cite-2). See step \\[2\\] of the list.',
    );
  });

  it('ignores plain [1] unless bareNumbers, and markdown links', () => {
    expect(parseCitationMarkers('see [1] and [c2](http://x)')).toEqual([{ type: 'text', text: 'see [1] and [c2](http://x)' }]);
    expect(parseCitationMarkers('see [1]', { bareNumbers: true })[1]).toEqual({ type: 'cite', ns: [1], raw: '[1]' });
  });

  it('drops a trailing incomplete marker while streaming', () => {
    expect(parseCitationMarkers('Fact [c1] more [c', { streaming: true }).at(-1)).toEqual({ type: 'text', text: ' more ' });
    expect(parseCitationMarkers('Fact [c1, c', { streaming: true }).map((p) => p.type)).toEqual(['text']);
  });

  it('rewrites markers to chip links, drops unknown ones when final, leaves code alone', () => {
    const md = citationsToMarkdown('X [c1] Y [c9] `[c1]`\n```\n[c2]\n```', [cite(1), cite(2)]);
    expect(md).toBe('X [1](#kb-cite-1) Y  `[c1]`\n```\n[c2]\n```');
  });

  it('turns verified display numbers ("[1]") into chips and keeps other bracketed numbers', () => {
    expect(citationsToMarkdown('Payload is 1,450 kg. [1] Owner is Tomasz. [2] See [2021] and [7].', [cite(1), cite(2)])).toBe(
      'Payload is 1,450 kg. [1](#kb-cite-1) Owner is Tomasz. [2](#kb-cite-2) See [2021] and [7].',
    );
  });

  it('shows plain escaped numbers while streaming (no chips)', () => {
    expect(citationsToMarkdown('X [c1] Y [c2', [cite(1)], { streaming: true })).toBe('X \\[1\\] Y ');
  });

  it('lists cited numbers in first-appearance order', () => {
    expect(citedNumbers('a [c3] b [c1][c3] c [c2]')).toEqual([3, 1, 2]);
  });

  it('groups citations by document in number order', () => {
    const g = groupCitationsByDoc([cite(2, { docId: 'a', docName: 'A' }), cite(1, { docId: 'b', docName: 'B' }), cite(3, { docId: 'a', docName: 'A' })]);
    expect(g.map((x) => [x.docName, x.items.map((i) => i.n)])).toEqual([
      ['B', [1]],
      ['A', [2, 3]],
    ]);
  });
});

describe('labels', () => {
  it('builds the chip accessible name', () => {
    expect(citationLabel(cite(3, { docName: 'Contract.pdf', locator: { page: 12 } }))).toBe('Source 3: Contract.pdf, page 12');
    expect(citationLabel(cite(1, { docName: 'notes.md', locator: {} }))).toBe('Source 1: notes.md');
  });

  it('formats locators', () => {
    expect(locatorLabel({ page: 4, pageEnd: 6 })).toBe('pages 4–6');
    expect(locatorLabel({ slide: 3 })).toBe('slide 3');
    expect(locatorLabel({ sheet: 'Q1', range: 'A1:C9' })).toBe('Q1!A1:C9');
    expect(locatorLabel({ line: 40 })).toBe('line 40');
    expect(locatorLabel({ headingPath: ['Intro', 'Scope'] })).toBe('Intro › Scope');
    expect(locatorLabel(undefined)).toBe('');
  });

  it('formats numbers', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(52_300)).toBe('52k');
    expect(formatTokens(1_250_000)).toBe('1.3M');
    expect(formatMs(850)).toBe('850ms');
    expect(formatMs(41_200)).toBe('41s');
    expect(formatMs(125_000)).toBe('2m 5s');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(12 * 1024 * 1024)).toBe('12 MB');
    expect(formatUsd(0)).toBe('$0');
    expect(formatUsd(0.0012)).toBe('$0.0012');
    expect(formatUsd(1.234)).toBe('$1.23');
  });

  it('writes decisions and primitives as sentences with status', () => {
    expect(decisionTitle({ choice: 'grep before reading', p: 0.823 })).toBe('Decided: grep before reading (0.82)');
    expect(primitiveTitle({ fn: 'grep', args: '["refund policy"]', status: 'done' })).toBe('Searched text for “refund policy”');
    expect(primitiveTitle({ fn: 'kb.read', args: '{"docId":"Contract"}', status: 'running' })).toBe('Reading “Contract”');
    expect(primitiveTitle({ fn: 'bm25', args: '"x"', status: 'error', attempt: 2 })).toBe('Failed to search for “x” (attempt 2)');
    expect(primitiveTitle({ fn: 'mystery', args: '{}', status: 'done' })).toBe('Ran mystery');
    expect(shortArg('"' + 'a'.repeat(100) + '"', 10)).toBe('“aaaaaaaaa…”');
    expect(fanOutProgress('7/12 slices')).toEqual({ done: 7, total: 12 });
    expect(fanOutProgress(undefined)).toBeNull();
  });
});

describe('run summaries', () => {
  const view = (over: Partial<KbRunView> = {}): KbRunView => ({ ...emptyRunView('r1', 'q', 1000), ...over });

  it('summarises a finished turn', () => {
    const v = view({
      citations: [cite(1, { docId: 'a' }), cite(2, { docId: 'b' })],
      egress: [{ t: 'egress', chars: 100, purpose: 'step', docIds: ['c'], at: 0 }],
      usage: { turns: 3, depth: 0, subcalls: 20, decisions: 8, egressChars: 100, elapsedMs: 41_000, tokensIn: 50_000, tokensOut: 2_300, costUsd: 0.01 },
      finishedAt: 42_000,
    });
    expect(turnSummary(v)).toBe('Explored 3 docs in 41s · 31 calls · 52k tok');
    expect(turnSummary(view(), { running: true, now: 3000 })).toBe('Exploring 0 docs in 2s');
  });

  it('discloses egress', () => {
    expect(egressSummary(view())).toBe('No document text left this device');
    const v = view({
      provider: 'mercury',
      egress: [
        { t: 'egress', chars: 1000, purpose: 'snippets', docIds: ['a', 'b'], at: 0 },
        { t: 'egress', chars: 240, purpose: 'verify', docIds: ['a'], at: 1 },
        { t: 'egress', chars: 0, purpose: 'decide', docIds: [], at: 2 },
      ],
    });
    expect(egressSummary(v)).toBe('Sent to Mercury: 2 snippets, 1,240 characters from 2 documents');
    expect(egressSummary({ ...v, provider: 'cloudflare', egress: [v.egress[1]] })).toBe('Sent to Cloudflare Workers AI: 1 snippet, 240 characters from 1 document');
  });

  it('lists budget rows against the limits', () => {
    const rows = budgetRows(
      { turns: 2, depth: 1, subcalls: 10, decisions: 4, egressChars: 12_000, elapsedMs: 5000, tokensIn: 1000, tokensOut: 200, costUsd: 0.002 },
      LOOKUP_BUDGETS,
    );
    expect(rows.find((r) => r.key === 'turns')).toMatchObject({ used: 2, limit: 10, display: '2 / 10' });
    expect(rows.find((r) => r.key === 'egress')?.display).toBe('12k chars / 120k');
    expect(rows.find((r) => r.key === 'cost')?.display).toBe('$0.002');
    expect(budgetRows(undefined, undefined).every((r) => r.limit === undefined)).toBe(true);
  });
});

describe('viewer anchoring', () => {
  const text = 'Intro.\n\nThe fee is 12 EUR.\n\nLater: the fee is 12 EUR again.';
  it('keeps exact offsets', () => {
    const s = text.indexOf('fee is 12');
    expect(anchorCitation(text, { start: s, end: s + 9, quote: 'fee is 12' })).toEqual({ start: s, end: s + 9, status: 'exact' });
  });
  it('re-anchors a moved quote to the nearest occurrence', () => {
    const second = text.lastIndexOf('fee is 12');
    expect(anchorCitation(text, { start: second + 3, end: second + 12, quote: 'fee is 12' })).toEqual({ start: second, end: second + 9, status: 'moved' });
  });
  it('flags a missing quote', () => {
    expect(anchorCitation(text, { start: 500, end: 510, quote: 'nope' }).status).toBe('missing');
  });
  it('snaps the window to paragraph breaks', () => {
    const s = text.indexOf('Later');
    const w = viewerWindow(text, s, s + 5, 15);
    expect(text.slice(w.from, w.to).startsWith('Later')).toBe(true);
    expect(viewerWindow(text, 0, 3, 10_000)).toEqual({ from: 0, to: text.length });
  });
});
