// Text utilities for the RLM loop, ported from rlm-ig (src/rlm_ig/text.py)
// and adapted to JavaScript cells: clip_middle, code-block extraction with
// repairs (applied only when the code does not compile), runaway detection.

export const DEFAULT_CLIP_HINT = 'print a slice or filter instead of the whole value';

/** Shorten `text` to about `limit` characters, keeping both ends (3/5 head, 2/5 tail). */
export function clipMiddle(text: string, limit: number, hint = DEFAULT_CLIP_HINT): string {
  if (limit <= 0 || text.length <= limit) return text;
  const head = Math.floor((limit * 3) / 5);
  const tail = limit - head;
  const omitted = text.length - limit;
  return `${text.slice(0, head)}\n... [${omitted.toLocaleString('en-US')} characters omitted; ${hint}] ...\n${text.slice(text.length - tail)}`;
}

/** Async compile check (QuickJS compile-only in the VM). */
export type ParseCheck = (code: string) => boolean | Promise<boolean>;

const CODE_LANGS = new Set(['js', 'javascript', 'jsx', 'mjs', 'cjs', 'node', 'repl']);
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([A-Za-z0-9_+.-]*)[^\n]*$/;

interface Block {
  lang: string;
  body: string;
  unterminated: boolean;
  /** Unterminated, and ended at the next fence opener with a language tag. */
  cut: boolean;
}

const isCode = (b: Block) => CODE_LANGS.has(b.lang);

function splitBlocks(lines: string[], cutAtTaggedFence = false): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const opened = FENCE_OPEN.exec(lines[i]);
    if (!opened) {
      i++;
      continue;
    }
    const fence = opened[1];
    const lang = opened[2].toLowerCase();
    let limit = lines.length;
    if (cutAtTaggedFence && CODE_LANGS.has(lang)) {
      for (let j = i + 1; j < lines.length; j++) {
        const next = FENCE_OPEN.exec(lines[j]);
        if (next && next[2]) {
          limit = j;
          break;
        }
      }
    }
    let end = -1;
    for (let j = i + 1; j < limit; j++) {
      const t = lines[j].trim();
      if (t.startsWith(fence) && t.replace(new RegExp(`[${fence[0]} \\t]`, 'g'), '') === '') {
        end = j;
        break;
      }
    }
    let unterminated = false;
    let cut = false;
    let nextI: number;
    if (end < 0) {
      end = limit;
      unterminated = true;
      cut = limit < lines.length;
      nextI = cut ? end : end + 1;
    } else {
      nextI = end + 1;
    }
    const body = lines.slice(i + 1, end).join('\n').replace(/^\n+|\n+$/g, '');
    blocks.push({ lang, body, unterminated, cut });
    i = nextI;
  }
  return blocks;
}

const MARKUP_LINE = /^\s*<\/?[A-Za-z_][\w:.-]*(?:\s[^<>\n]*)?\/?>\s*$/;
const CODE_CHARS = /[=()[\]{}]/;
const STRAY_TAG = /^\s*<[/\w][^>\n]*?(?:>|(?=\s))\s*/;

/** Code the model asks to run, plus a description of each repair made. */
export interface ExtractedCode {
  code: string | null;
  repairs: string[];
}

/**
 * Return the JavaScript a model reply asks to run. Fenced blocks tagged as JS
 * are joined in order; if none is tagged, untagged blocks that compile are
 * accepted. A final unterminated block (the reply was cut off) is kept.
 * Repairs run only when the code does not compile, and are used only when the
 * result compiles; otherwise the original code comes back so a genuine syntax
 * error still reaches the model.
 */
export async function extractCode(reply: string, parses: ParseCheck): Promise<ExtractedCode> {
  const lines = reply.split('\n');
  const blocks = splitBlocks(lines);
  const tagged = blocks.filter((b) => isCode(b) && b.body.trim()).map((b) => b.body);
  let chosen = tagged;
  if (!chosen.length) {
    const untagged: string[] = [];
    for (const b of blocks) if (b.lang === '' && b.body.trim() && (await parses(b.body))) untagged.push(b.body);
    chosen = untagged;
  }
  if (!chosen.length) return { code: await salvage(lines, parses), repairs: [] };
  const code = chosen.join('\n\n');
  if (await parses(code)) return { code, repairs: [] };
  const repaired = await repair(lines, parses);
  if (repaired) return repaired;
  // JS-specific: primitives are synchronous, so a stray `await` is the most common error.
  const unawaited = stripAwait(code);
  if (unawaited !== code && (await parses(unawaited))) return { code: unawaited, repairs: ['removed `await` (the primitives are synchronous)'] };
  return { code, repairs: [] };
}

/** Remove `await` before calls; top-level await is not allowed in a cell. */
export function stripAwait(code: string): string {
  return code.replace(/\bawait\s+(?=[\w$.([])/g, '');
}

async function repair(lines: string[], parses: ParseCheck): Promise<ExtractedCode | null> {
  const parts: string[] = [];
  let removed = 0;
  let dropped = 0;
  let closed = 0;
  for (const block of splitBlocks(lines, true)) {
    if (!isCode(block)) continue;
    if (!block.body.trim()) {
      closed += block.cut ? 1 : 0;
      continue;
    }
    const body = block.body;
    if (await parses(body)) {
      closed += block.cut ? 1 : 0;
      parts.push(body);
      continue;
    }
    const kept = body.split('\n').filter((l) => !MARKUP_LINE.test(l));
    const stripped = kept.join('\n').replace(/^\n+|\n+$/g, '');
    if (stripped.trim() && (await parses(stripped))) {
      closed += block.cut ? 1 : 0;
      removed += body.split('\n').length - kept.length;
      parts.push(stripped);
      continue;
    }
    const trimmed = block.cut ? await dropProseParagraph(stripped, parses) : null;
    if (trimmed == null) return null;
    removed += body.split('\n').length - kept.length;
    dropped++;
    parts.push(trimmed);
  }
  if (!parts.length) return null;
  const code = parts.join('\n\n');
  if (!(await parses(code))) return null;
  const repairs: string[] = [];
  if (removed) repairs.push(`removed ${removed} stray markup line${removed !== 1 ? 's' : ''}`);
  if (dropped) repairs.push(`dropped prose after an unclosed block${dropped > 1 ? ` (${dropped} times)` : ''}`);
  if (closed) repairs.push(`ended an unclosed block at the next fence${closed > 1 ? ` (${closed} times)` : ''}`);
  return { code, repairs };
}

async function dropProseParagraph(body: string, parses: ParseCheck): Promise<string | null> {
  const lines = body.split('\n');
  const blank = lines.map((l, k) => (l.trim() ? -1 : k)).filter((k) => k >= 0);
  if (!blank.length) return null;
  const last = blank[blank.length - 1];
  const paragraph = lines.slice(last + 1);
  if (paragraph.length < 1 || paragraph.length > 3) return null;
  for (const line of paragraph) if (!line || /^\s/.test(line) || CODE_CHARS.test(line)) return null;
  const rest = lines.slice(0, last).join('\n').replace(/^\n+|\n+$/g, '');
  return rest.trim() && (await parses(rest)) ? rest : null;
}

/** Recover code whose opening fence was mangled (e.g. `<invoke ...>` instead of a fence). */
async function salvage(lines: string[], parses: ParseCheck): Promise<string | null> {
  const fences = lines.map((l, i) => (/^\s*(```|~~~)/.test(l) ? i : -1)).filter((i) => i >= 0);
  if (fences.length !== 1 || fences[0] === 0) return null;
  const body = lines.slice(0, fences[0]);
  for (let start = 0; start < body.length; start++) {
    const first = body[start].replace(STRAY_TAG, '');
    const candidate = [first, ...body.slice(start + 1)].join('\n').replace(/^\n+|\n+$/g, '');
    if (!candidate.trim()) return null;
    if (/[=(.[]|^\s*(const|let|var|for|if|function|print|console)\b/m.test(candidate) && (await parses(candidate))) return candidate;
  }
  return null;
}

/**
 * True when a streamed reply has clearly degenerated: far longer than any
 * sensible step, or its tail is one short unit repeated ≥600 characters.
 */
export function looksRunaway(text: string, maxChars = 80_000): boolean {
  if (text.length > maxChars) return true;
  if (text.length < 1500) return false;
  const tail = text.slice(-1200);
  for (let period = 1; period <= 60; period++) {
    const unit = tail.slice(-period);
    if (!unit.trim()) continue;
    const need = Math.max(12, Math.ceil(600 / period));
    if (unit.length * need <= tail.length && tail.endsWith(unit.repeat(need))) return true;
  }
  return false;
}

/**
 * Rewrite top-level `const`/`let` declarations (column 0) to `var`, so that
 * re-running a cell that declares the same name does not throw a
 * redeclaration error: cells share one global scope, like a notebook.
 */
export function topLevelToVar(code: string): string {
  return code.replace(/^(const|let)(\s+)(?=[\w$[{])/gm, 'var$2');
}

/** Normalised code for duplicate detection: no comments, collapsed whitespace. */
export function normalizeCode(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(){}[\];,=+\-*/<>!?:.])\s*/g, '$1')
    .replace(/;+(?=[})]|$)/g, '')
    .trim();
}

/** First non-empty line, shortened for one-line display. */
export function firstLine(text: string, width = 100): string {
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line) return line.length <= width ? line : `${line.slice(0, width - 1)}…`;
  }
  return '';
}

/**
 * Split prose into sentences with their offsets. Keeps citation markers like
 * `[c3]` attached to the sentence they follow. Bullet lines count as sentences.
 */
// A fragment ending like this is not a sentence end: a title or common
// abbreviation, a single initial ("F."), or an initialism ("U.S.", "M.F.A.").
const NO_BREAK_AFTER = /(?:\b(?:mr|mrs|ms|mx|dr|prof|sr|jr|st|mt|ft|gen|col|lt|capt|cmdr|sgt|rev|hon|gov|sen|rep|pres|e\.g|i\.e|etc|vs|cf|al|approx|inc|ltd|co|corp|bros|dept|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)|(?:^|[\s("'“‘])(?:[a-z]\.)*[a-z])\.$/i;

export function splitSentences(text: string): { text: string; start: number; end: number }[] {
  const out: { text: string; start: number; end: number }[] = [];
  // A terminator followed by a non-space (2.5 kg, e.g.x, v1.2) does not end the sentence.
  const re = /(?:[^\n.!?]|[.!?](?=[^\s.!?"'”’)\]]))+(?:[.!?]+["'”’)]*)?(?:\s*\[[^\]\n]{1,40}\])*|[.!?]+/g;
  for (const m of text.matchAll(re)) {
    const raw = m[0];
    const lead = raw.length - raw.trimStart().length;
    const t = raw.trim();
    if (!t) continue;
    out.push({ text: t, start: m.index! + lead, end: m.index! + lead + t.length });
  }
  // Merge into the previous sentence the fragments that cannot start one: bare
  // citation markers; a lowercase start ("E! reality series", "M.F.A. starred");
  // or anything after a title/abbreviation ("Mrs. Eastwood", "Fig. 3") or an
  // initial/initialism ("John F. Kennedy", "U.S. Army"). Over-merging only joins
  // two claims under one sentence; over-splitting strands a claim away from its
  // citation, which verification then rejects as uncited.
  const merged: typeof out = [];
  for (const s of out) {
    const prev = merged[merged.length - 1];
    if (prev && (/^(\[[^\]]+\]\s*)+$/.test(s.text) || /^[.!?]+$/.test(s.text) || /^[a-z]/.test(s.text) || NO_BREAK_AFTER.test(prev.text) || /^[0-9]/.test(s.text) && /\b(no|nos|p|pp|fig|figs|vol|ch|sec|art|approx|ca|c)\.$/i.test(prev.text))) {
      prev.text = text.slice(prev.start, s.end);
      prev.end = s.end;
    } else merged.push({ ...s });
  }
  return merged;
}
