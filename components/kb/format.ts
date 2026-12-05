// Pure helpers for the KB UI: citation markers, labels and summaries.
// No React, so they are unit tested in tests/unit/kb-ui-format.test.ts.
import type { BudgetUsage, EgressMode, KbBudgets, KbCitation, KbRunView, Locator, Verdict } from '@/lib/kb/contracts';
import type { AlignTier } from '@/lib/kb/cite/align';

/* -------------------------------------------------------------- numbers */

export function formatCount(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** 52_300 → "52k", 1_250_000 → "1.3M", 950 → "950". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
}

/** 850 → "850ms", 41_200 → "41s", 125_000 → "2m 5s". */
export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

export function formatUsd(v: number): string {
  if (v <= 0) return '$0';
  if (v < 0.01) return `$${v.toFixed(4).replace(/0+$/, '')}`;
  return `$${v.toFixed(2)}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${formatCount(n)} ${n === 1 ? one : many}`;

/* -------------------------------------------------------------- locator */

/** "page 12", "pages 4–6", "slide 3", "Sheet1!A1:C9", "line 40", or the heading trail. */
export function locatorLabel(loc: Locator | undefined): string {
  if (!loc) return '';
  if (loc.page != null) return loc.pageEnd && loc.pageEnd !== loc.page ? `pages ${loc.page}–${loc.pageEnd}` : `page ${loc.page}`;
  if (loc.slide != null) return `slide ${loc.slide}`;
  if (loc.sheet) return loc.range ? `${loc.sheet}!${loc.range}` : loc.sheet;
  if (loc.line != null) return `line ${loc.line}`;
  if (loc.headingPath?.length) return loc.headingPath.join(' › ');
  return '';
}

/** Accessible name of a citation chip: "Source 3: Contract.pdf, page 12". */
export function citationLabel(c: Pick<KbCitation, 'n' | 'docName' | 'locator'>): string {
  const loc = locatorLabel(c.locator);
  return `Source ${c.n}: ${c.docName}${loc ? `, ${loc}` : ''}`;
}

export const TIER_LABEL: Record<AlignTier, string> = {
  exact: 'Exact quote',
  normalized: 'Normalized match',
  fuzzy: 'Fuzzy match',
  none: 'Not found',
};

export const VERDICT_LABEL: Record<Verdict, string> = {
  supported: 'Supported',
  partial: 'Partly supported',
  unsupported: 'Unsupported',
  contradicted: 'Contradicted',
  unverified: 'Unverified',
};

export function verdictTone(v: Verdict): 'ok' | 'warn' | 'bad' | 'muted' {
  if (v === 'supported') return 'ok';
  if (v === 'partial') return 'warn';
  if (v === 'unsupported' || v === 'contradicted') return 'bad';
  return 'muted';
}

/* ------------------------------------------------------ citation markers */

export type AnswerPart = { type: 'text'; text: string } | { type: 'cite'; ns: number[]; raw: string };

// [c1], [c1, c3], [c1][c2] (each bracket is its own match), also [1] style only via `bareNumbers`.
const MARKER_RE = /\[(c\d+(?:\s*,\s*c\d+)*)\]/gi;
const BARE_RE = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

/**
 * Split answer text into text and citation parts. `[c3]` refers to the
 * citation with n = 3. Unknown numbers are kept in the part so the renderer
 * can show them as plain text; a trailing incomplete marker ("[c", "[c1,")
 * is dropped while the text is still streaming.
 */
export function parseCitationMarkers(text: string, opts: { streaming?: boolean; bareNumbers?: boolean } = {}): AnswerPart[] {
  let src = text;
  if (opts.streaming) src = src.replace(/\[c?[\d,\s c]*$/i, '');
  const re = opts.bareNumbers ? new RegExp(`${MARKER_RE.source}|${BARE_RE.source}`, 'gi') : new RegExp(MARKER_RE.source, 'gi');
  const parts: AnswerPart[] = [];
  let last = 0;
  for (const m of src.matchAll(re)) {
    const inner = m[1] ?? m[2] ?? '';
    // Skip markdown links "[1](url)" and footnote definitions "[1]:".
    const after = src[m.index + m[0].length];
    if (after === '(' || after === ':') continue;
    const ns = inner
      .split(',')
      .map((x) => Number.parseInt(x.trim().replace(/^c/i, ''), 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (!ns.length) continue;
    if (m.index > last) parts.push({ type: 'text', text: src.slice(last, m.index) });
    const prev = parts.at(-1);
    // Adjacent markers ("[c1][c2]") merge into one group.
    if (prev?.type === 'cite' && m.index === last) {
      prev.ns.push(...ns.filter((n) => !prev.ns.includes(n)));
      prev.raw += m[0];
    } else {
      parts.push({ type: 'cite', ns: [...new Set(ns)], raw: m[0] });
    }
    last = m.index + m[0].length;
  }
  if (last < src.length) parts.push({ type: 'text', text: src.slice(last) });
  return parts;
}

export const CITE_HREF_PREFIX = '#kb-cite-';

/**
 * Rewrite citation markers into markdown links the renderer turns into chips:
 * "[c1]" → "[1](#kb-cite-1)". Markers with no matching citation become plain
 * "[n]" text (or vanish once the run is final, so the reader is never pointed at
 * a source that does not exist). Markers inside code spans/fences are left alone.
 */
export function citationsToMarkdown(text: string, citations: Pick<KbCitation, 'n'>[], opts: { streaming?: boolean } = {}): string {
  const known = new Set(citations.map((c) => c.n));
  // Protect code (fences and inline) from rewriting.
  const pieces = text.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g);
  return pieces
    .map((piece, i) => {
      if (i % 2 === 1) return piece;
      // Final answers carry display numbers ("[1]", renumbered by verification);
      // the agent's raw tokens are "[c1]". Both become chips.
      return parseCitationMarkers(piece, { streaming: opts.streaming && i === pieces.length - 1, bareNumbers: true })
        .map((p) => {
          if (p.type === 'text') return p.text;
          // A bare "[2021]" that is not a citation stays as written.
          if (!/^\[c/i.test(p.raw) && !p.ns.some((n) => known.has(n))) return p.raw;
          return p.ns
            .map((n) => {
              if (known.has(n) && !opts.streaming) return `[${n}](${CITE_HREF_PREFIX}${n})`;
              if (known.has(n) || opts.streaming) return `\\[${n}\\]`;
              return '';
            })
            .join('');
        })
        .join('');
    })
    .join('');
}

/** Citation numbers in order of first appearance in the text. */
export function citedNumbers(text: string): number[] {
  const out: number[] = [];
  for (const p of parseCitationMarkers(text)) if (p.type === 'cite') for (const n of p.ns) if (!out.includes(n)) out.push(n);
  return out;
}

/** Citations grouped by document, in first-citation order (footnote list). */
export function groupCitationsByDoc(citations: KbCitation[]): { docId: string; docName: string; items: KbCitation[] }[] {
  const out = new Map<string, { docId: string; docName: string; items: KbCitation[] }>();
  for (const c of [...citations].sort((a, b) => a.n - b.n)) {
    const g = out.get(c.docId) ?? { docId: c.docId, docName: c.docName, items: [] };
    g.items.push(c);
    out.set(c.docId, g);
  }
  return [...out.values()];
}

/* ------------------------------------------------------------- summaries */

/** Distinct documents the run touched (citations, evidence, egress, primitives with doc args are not parsed). */
export function docsExplored(view: KbRunView): number {
  const ids = new Set<string>();
  for (const c of view.citations) ids.add(c.docId);
  for (const e of view.evidence) ids.add(e.docId);
  for (const e of view.egress) for (const d of e.docIds) ids.add(d);
  return ids.size;
}

export function elapsedMs(view: KbRunView, now = Date.now()): number {
  if (view.usage?.elapsedMs) return view.usage.elapsedMs;
  return (view.finishedAt ?? now) - view.startedAt;
}

/** "Explored 6 docs in 41s · 31 calls · 52k tok" (or "Exploring …" while running). */
export function turnSummary(view: KbRunView, opts: { running?: boolean; now?: number } = {}): string {
  const docs = docsExplored(view);
  const u = view.usage;
  const calls = u ? u.subcalls + u.decisions + u.turns : view.primitives.length;
  const tokens = u ? u.tokensIn + u.tokensOut : 0;
  const verb = opts.running ? 'Exploring' : 'Explored';
  const head = `${verb} ${plural(docs, 'doc')} in ${formatMs(elapsedMs(view, opts.now))}`;
  const bits = [head];
  if (calls) bits.push(plural(calls, 'call'));
  if (tokens) bits.push(`${formatTokens(tokens)} tok`);
  return bits.join(' · ');
}

export const PROVIDER_LABEL: Record<string, string> = { mercury: 'Mercury', cloudflare: 'Cloudflare Workers AI' };

/** "Sent to Mercury: 3 snippets, 1,240 characters from 2 documents" (or "Nothing left this device"). */
export function egressSummary(view: Pick<KbRunView, 'egress' | 'provider'>): string {
  const sends = view.egress.filter((e) => e.chars > 0);
  if (!sends.length) return 'No document text left this device';
  const chars = sends.reduce((a, e) => a + e.chars, 0);
  const docs = new Set(sends.flatMap((e) => e.docIds)).size;
  const provider = PROVIDER_LABEL[view.provider ?? 'mercury'] ?? view.provider ?? 'the model';
  return `Sent to ${provider}: ${plural(sends.length, 'snippet')}, ${plural(chars, 'character')} from ${plural(docs, 'document')}`;
}

export interface BudgetRow {
  key: string;
  label: string;
  used: number;
  limit?: number;
  display: string;
}

/** Rows for the budget meter: turns, calls, egress, tokens, cost, time, depth. */
export function budgetRows(usage: BudgetUsage | undefined, budgets: KbBudgets | undefined): BudgetRow[] {
  const u: BudgetUsage = usage ?? { turns: 0, depth: 0, subcalls: 0, decisions: 0, egressChars: 0, elapsedMs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 };
  const b = budgets;
  const of = (used: string, limit?: string) => (limit ? `${used} / ${limit}` : used);
  return [
    { key: 'turns', label: 'Turns', used: u.turns, limit: b?.turns, display: of(formatCount(u.turns), b ? formatCount(b.turns) : undefined) },
    { key: 'subcalls', label: 'Sub-calls', used: u.subcalls, limit: b?.subcalls, display: of(formatCount(u.subcalls), b ? formatCount(b.subcalls) : undefined) },
    { key: 'decisions', label: 'Decisions', used: u.decisions, limit: b?.decisions, display: of(formatCount(u.decisions), b ? formatCount(b.decisions) : undefined) },
    { key: 'egress', label: 'Text sent', used: u.egressChars, limit: b?.egressChars, display: of(`${formatTokens(u.egressChars)} chars`, b ? formatTokens(b.egressChars) : undefined) },
    { key: 'tokens', label: 'Tokens', used: u.tokensIn + u.tokensOut, display: `${formatTokens(u.tokensIn)} in · ${formatTokens(u.tokensOut)} out` },
    { key: 'cost', label: 'Cost', used: u.costUsd, display: formatUsd(u.costUsd) },
    { key: 'time', label: 'Time', used: u.elapsedMs, limit: b?.wallclockMs, display: of(formatMs(u.elapsedMs), b ? formatMs(b.wallclockMs) : undefined) },
    { key: 'depth', label: 'Depth', used: u.depth, limit: b?.depth, display: of(formatCount(u.depth), b ? formatCount(b.depth) : undefined) },
  ];
}

/* ------------------------------------------------------------ egress mode */

export const EGRESS_MODES: { id: EgressMode; label: string; hint: string }[] = [
  { id: 'local', label: 'Local only', hint: 'Nothing leaves this device. Answers are built from exact quotes found by local search.' },
  { id: 'snippets', label: 'Snippets', hint: 'Short passages (about 1,500 characters each, 120k per question) are sent to the model. Every one is listed under the answer.' },
  { id: 'deep', label: 'Allow deep scan', hint: 'Whole documents may be read by the model, after you confirm each time with an estimate of what will be sent.' },
];

/** "Decided: grep before reading (0.82)". */
export function decisionTitle(d: { choice: string; p?: number }): string {
  return `Decided: ${d.choice}${d.p != null ? ` (${d.p.toFixed(2)})` : ''}`;
}

/** Primitive call as a sentence with status in the text: "Searched “refund policy”", "Failed to read doc", "Reading …". */
export function primitiveTitle(p: { fn: string; args: string; status: 'running' | 'done' | 'error'; attempt?: number }): string {
  const verbs: Record<string, [string, string, string]> = {
    list: ['Listing documents', 'Listed documents', 'list documents'],
    outline: ['Reading outline', 'Read outline', 'read the outline'],
    read: ['Reading', 'Read', 'read'],
    grep: ['Searching text for', 'Searched text for', 'search text for'],
    bm25: ['Searching for', 'Searched for', 'search for'],
    semantic: ['Searching by meaning for', 'Searched by meaning for', 'search by meaning for'],
    hybrid: ['Searching for', 'Searched for', 'search for'],
    neighbors: ['Reading around', 'Read around', 'read around'],
    llm_map: ['Querying slices', 'Queried slices', 'query slices'],
    llm: ['Asking a sub-model', 'Asked a sub-model', 'ask a sub-model'],
    rlm: ['Running a sub-agent', 'Ran a sub-agent', 'run a sub-agent'],
    cite: ['Resolving a citation', 'Resolved a citation', 'resolve a citation'],
    submit: ['Submitting the answer', 'Submitted the answer', 'submit the answer'],
  };
  const name = p.fn.replace(/^kb[._]/, '');
  const [running, done, failed] = verbs[name] ?? [`Running ${name}`, `Ran ${name}`, `run ${name}`];
  const arg = shortArg(p.args);
  const base = p.status === 'running' ? running : p.status === 'error' ? `Failed to ${failed}` : done;
  const retry = p.attempt && p.attempt > 1 ? ` (attempt ${p.attempt})` : '';
  return `${base}${arg ? ` ${arg}` : ''}${retry}`;
}

/** First string argument, quoted and shortened, for a primitive title. */
export function shortArg(args: string, max = 48): string {
  let first: unknown = args;
  try {
    const v = JSON.parse(args) as unknown;
    first = Array.isArray(v) ? v[0] : v && typeof v === 'object' ? Object.values(v as Record<string, unknown>)[0] : v;
  } catch {
    /* raw string */
  }
  if (typeof first !== 'string') return '';
  const s = first.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return `“${s.length > max ? s.slice(0, max - 1) + '…' : s}”`;
}

/** Count of `done/total` from a map span's detail ("7/12") or label. */
export function fanOutProgress(detail: string | undefined): { done: number; total: number } | null {
  const m = /(\d+)\s*\/\s*(\d+)/.exec(detail ?? '');
  if (!m) return null;
  const done = Number(m[1]);
  const total = Number(m[2]);
  return total > 0 ? { done: Math.min(done, total), total } : null;
}

/* ---------------------------------------------------------------- viewer */

/**
 * Where the cited span is in the current canonical text. Uses the stored
 * offsets when they still hold the quote; otherwise finds the quote nearest
 * to the old offset (the document was re-ingested) and flags it as moved.
 */
export function anchorCitation(
  text: string,
  c: Pick<KbCitation, 'start' | 'end' | 'quote'>,
): { start: number; end: number; status: 'exact' | 'moved' | 'missing' } {
  const inRange = c.start >= 0 && c.end <= text.length && c.end > c.start;
  if (inRange && (!c.quote || text.slice(c.start, c.end) === c.quote)) return { start: c.start, end: c.end, status: 'exact' };
  if (c.quote) {
    let best = -1;
    for (let i = text.indexOf(c.quote); i >= 0; i = text.indexOf(c.quote, i + 1)) {
      if (best < 0 || Math.abs(i - c.start) < Math.abs(best - c.start)) best = i;
      if (i > c.start) break;
    }
    if (best >= 0) return { start: best, end: best + c.quote.length, status: 'moved' };
  }
  if (inRange) return { start: c.start, end: c.end, status: 'missing' };
  return { start: 0, end: 0, status: 'missing' };
}

/** Window of text to render around a span: `radius` chars each side, snapped to paragraph breaks. */
export function viewerWindow(text: string, start: number, end: number, radius = 4_000): { from: number; to: number } {
  let from = Math.max(0, start - radius);
  let to = Math.min(text.length, end + radius);
  if (from > 0) {
    const p = text.indexOf('\n\n', from);
    if (p >= 0 && p < start) from = p + 2;
  }
  if (to < text.length) {
    const p = text.lastIndexOf('\n\n', to);
    if (p > end) to = p;
  }
  return { from, to };
}
