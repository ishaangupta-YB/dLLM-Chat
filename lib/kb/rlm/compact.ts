// Root-context compaction for long runs. Once the root agent's history grows
// past a budget, a contiguous block of older turns is replaced by a compact,
// deterministic summary; the system prompt, the opening and the last N turns
// stay verbatim:
//
//   before  [system, opening, a1, o1, a2, o2, a3, o3, a4, o4]
//   after   [system, opening, A*, S, a3, o3, a4, o4]      (keepTurns = 2)
//
//   A*  a short assistant note ("turns 1–2 were compacted"), so roles keep alternating
//   S   the summary (a user message): task, live variables and where each was
//       made, citation tokens already issued and the passage each supports,
//       key output of the dropped turns, errors not to repeat
//
// The fixed prefix (system + opening) is never touched, so provider prompt
// caching keeps working; a later compaction replaces [A*, S, …] again, i.e.
// always one contiguous block right after the prefix. The summary is built
// from run state only (no model call, no clock), so a resumed run rebuilds
// the same messages and hits the step cache. Document text in the summary
// (quotes, printed output) is wrapped as untrusted <doc> data like any
// observation, so the egress meter counts it. Optionally a sub-model writes
// the "findings" part (`summarizer: 'model'`), cached by content hash, with
// the deterministic summary as the fallback.
import type { WireMessage } from '@/lib/ai/types';
import type { IssuedCitation } from '../cite/registry';
import { findDocSegments, UNTRUSTED_RULE, wrapDoc } from '../guard/spotlight';
import { clipMiddle } from './text';

export interface CompactionOptions {
  /** Compact when the history exceeds this many characters (about 4 per token). Default 96,000 (~24k tokens). */
  maxChars?: number;
  /** Turns (assistant reply + its observation) kept verbatim at the end. Default 3. */
  keepTurns?: number;
  /** 'deterministic' (default): no model call. 'model': a sub-model writes the findings; falls back on failure. */
  summarizer?: 'deterministic' | 'model';
}

export const COMPACTION_DEFAULTS: Required<CompactionOptions> = { maxChars: 96_000, keepTurns: 3, summarizer: 'deterministic' };

/** What one root turn did, recorded by the orchestrator as it runs. */
export interface TurnRecord {
  turn: number;
  /** The model's code (or tool calls in safe mode). */
  code?: string;
  /** Output the model saw (may contain document text). */
  output?: string;
  error?: string;
  docIds: readonly string[];
  /** Globals the cell defined. */
  newVars: readonly string[];
}

/** Characters in a message list (contents and tool-call arguments). */
export function historyChars(messages: readonly WireMessage[]): number {
  let n = 0;
  for (const m of messages) {
    const c = (m as { content?: unknown }).content;
    if (typeof c === 'string') n += c.length;
    else if (c != null) n += JSON.stringify(c).length;
    const calls = (m as { tool_calls?: { function: { name: string; arguments: string } }[] }).tool_calls;
    if (calls) for (const t of calls) n += t.function.name.length + t.function.arguments.length;
  }
  return n;
}

/** Rough token estimate (4 characters per token). */
export const estimateTokens = (chars: number): number => Math.ceil(chars / 4);

/** First line of the statement that defines `name` in `code` (`const hits = kb.grep(…)`). */
export function definitionOf(name: string, code: string): string | undefined {
  const esc = name.replace(/[$]/g, '\\$');
  const re = new RegExp(`(?:^|[;\\n{])\\s*(?:(?:const|let|var)\\s+)?(?:\\{[^}]*\\b${esc}\\b[^}]*\\}|\\[[^\\]]*\\b${esc}\\b[^\\]]*\\]|${esc})\\s*=(?!=)\\s*([^;\\n]*)`);
  const m = re.exec(code);
  if (m) return m[1].trim().replace(/;$/, '');
  const fn = new RegExp(`function\\s+${esc}\\s*\\(([^)]*)\\)`).exec(code);
  return fn ? `function(${fn[1]})` : undefined;
}

export interface SummaryInput {
  task: string;
  /** Turn numbers covered by the dropped block. */
  fromTurn: number;
  toTurn: number;
  /** Live variables with where they came from. */
  vars: { name: string; turn?: number; from?: string }[];
  citations: readonly IssuedCitation[];
  /** Every turn compacted so far (oldest first). */
  turns: readonly TurnRecord[];
  /** Errors not to repeat (deduplicated, oldest first). */
  errors: readonly string[];
  evidenceCount: number;
  /** Model-written notes on the dropped turns (summarizer 'model'). */
  modelNotes?: string;
  /** Leave document text out (quotes, outputs): used when it would exceed the egress budget. */
  noDocText?: boolean;
}

const LIMITS = { task: 600, vars: 40, varFrom: 100, citations: 40, quote: 160, findings: 4_000, perTurn: 400, code: 120, errors: 8, error: 200 } as const;

const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The summary message that replaces the compacted block. Pure and deterministic. */
export function buildSummary(s: SummaryInput): string {
  const span = s.fromTurn === s.toTurn ? `turn ${s.fromTurn}` : `turns ${s.fromTurn}–${s.toTurn}`;
  const out: string[] = [`Summary of earlier turns (${span} were compacted to save context; your variables in the sandbox are intact).`, '', `Task: ${oneLine(s.task, LIMITS.task)}`];

  out.push('', 'Variables you defined (still in the sandbox; use vars() for types):');
  if (!s.vars.length) out.push('- (none)');
  for (const v of s.vars.slice(0, LIMITS.vars)) out.push(`- ${v.name}${v.turn != null ? ` (turn ${v.turn})` : ''}${v.from ? ` = ${oneLine(v.from, LIMITS.varFrom)}` : ''}`);
  if (s.vars.length > LIMITS.vars) out.push(`- … and ${s.vars.length - LIMITS.vars} more`);

  const docIds = new Set<string>();
  const docLines: string[] = [];
  if (s.citations.length) {
    docLines.push('Citation tokens already issued (use them in submit(); each supports the quoted passage):');
    for (const c of s.citations.slice(-LIMITS.citations)) {
      docIds.add(c.docId);
      docLines.push(`- [${c.token}] ${c.docName}: ${s.noDocText ? `characters ${c.start}–${c.end}` : `"${oneLine(c.quote, LIMITS.quote)}"`}`);
    }
    if (s.citations.length > LIMITS.citations) docLines.push(`- (${s.citations.length - LIMITS.citations} older tokens are still valid)`);
  }
  const findings: string[] = [];
  if (s.modelNotes?.trim()) findings.push(s.modelNotes.trim());
  else if (!s.noDocText) {
    // Newest dropped turns first get room; older ones keep at least their code line.
    let room: number = LIMITS.findings;
    const lines: string[] = [];
    for (const t of [...s.turns].reverse()) {
      const head = `- turn ${t.turn}: ${t.code ? `\`${oneLine(t.code, LIMITS.code)}\`` : '(no code)'}`;
      const body = t.error ? ` → error: ${oneLine(t.error, LIMITS.error)}` : t.output?.trim() ? ` → ${oneLine(t.output, Math.min(LIMITS.perTurn, Math.max(0, room - head.length)))}` : '';
      const line = room > head.length + 20 ? head + body : head;
      room -= line.length;
      lines.push(line);
      for (const d of t.docIds) docIds.add(d);
    }
    findings.push(...lines.reverse());
  }
  if (findings.length) docLines.push('', 'What the compacted turns did and printed:', ...findings);
  if (docLines.length) {
    out.push('');
    out.push(docIds.size && !s.noDocText ? wrapDoc({ id: 'summary', docs: [...docIds].sort(), text: docLines.join('\n') }) : docLines.join('\n'));
  }
  if (!findings.length && s.turns.length) {
    out.push('', 'Code the compacted turns ran:');
    for (const t of s.turns.slice(-12)) out.push(`- turn ${t.turn}: ${t.code ? `\`${oneLine(t.code, LIMITS.code)}\`` : '(no code)'}${t.error ? ' (error)' : ''}`);
  }

  if (s.errors.length) {
    out.push('', 'Errors from earlier turns (do not repeat them):');
    for (const e of s.errors.slice(-LIMITS.errors)) out.push(`- ${oneLine(e, LIMITS.error)}`);
  }
  out.push('', `Evidence found so far: ${s.evidenceCount} passage${s.evidenceCount === 1 ? '' : 's'}.`);
  if (docIds.size && !s.noDocText) out.push('', UNTRUSTED_RULE);
  return out.join('\n');
}

/** Characters of document text in a summary (for the egress budget). */
export const summaryDocChars = (summary: string): number => findDocSegments(summary).reduce((n, x) => n + x.text.length, 0);

/** System prompt and prompt for the optional model-written findings. */
export const COMPACT_SYSTEM =
  'You compress the earlier turns of an agent that searches a document library with JavaScript. Write at most 12 short bullet lines: what each search or read found (with document names and the exact figures, names and dates it printed), dead ends, and what is still missing. No preamble. Do not invent anything that is not in the transcript. ' +
  UNTRUSTED_RULE;

export function compactPrompt(task: string, transcript: string): string {
  return `Task of the agent: ${oneLine(task, LIMITS.task)}\n\nTranscript of the turns to compress:\n\n${transcript}`;
}

/** Text of a message block, for the model summarizer. */
export function transcriptOf(messages: readonly WireMessage[], maxChars: number): string {
  const parts = messages.map((m) => {
    const c = (m as { content?: unknown }).content;
    const calls = (m as { tool_calls?: { function: { name: string; arguments: string } }[] }).tool_calls;
    const text = typeof c === 'string' ? c : '';
    const tc = calls?.map((t) => `${t.function.name}(${t.function.arguments})`).join('\n') ?? '';
    return `[${m.role}]\n${[text, tc].filter(Boolean).join('\n')}`;
  });
  return clipMiddle(parts.join('\n\n'), maxChars, 'older part of the transcript elided');
}

/**
 * Where to cut: the block [start, end) to replace. `start` is right after the
 * fixed prefix (2); `end` is the first assistant message of the turns kept.
 * Null when there is nothing older than the kept turns to drop.
 */
export function findCut(messages: readonly WireMessage[], keepTurns: number, isMarker: (m: WireMessage) => boolean): { start: number; end: number } | null {
  const start = 2;
  const assistants: number[] = [];
  for (let i = start; i < messages.length; i++) if (messages[i].role === 'assistant' && !isMarker(messages[i])) assistants.push(i);
  const keep = Math.max(1, keepTurns);
  if (assistants.length <= keep) return null;
  const end = assistants[assistants.length - keep];
  // Something real must be dropped (not only an earlier marker + summary).
  const firstReal = assistants[0];
  if (end <= firstReal) return null;
  return { start, end };
}
