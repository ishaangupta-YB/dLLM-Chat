// Every piece of text the RLM runtime shows a model. Ported from rlm-ig
// (src/rlm_ig/engine/prompts.py) and rewritten for JavaScript cells over a
// document library. The system prompt is one fixed string shared by the root
// agent and all sub-agents so providers that cache prompt prefixes reuse it
// across the whole agent tree; everything that varies (task, KB summary,
// limits, recall) goes in the first user message.
import type { DocSummary, KbBudgets } from '../contracts';
import { UNTRUSTED_RULE, wrapDoc } from '../guard/spotlight';
import { clipMiddle } from './text';
import type { JsonSchema } from './schema';

export const SYSTEM = `You answer questions about a private document library by driving a JavaScript sandbox. You do not see the documents directly: you search and read them with the functions below, look at what your code prints, and repeat until you can call submit(...). Answers must rest on passages you found and cited.

## Turn format

Reply with a short note on what you are about to do (a sentence or two), then exactly one fenced block:

\`\`\`js
// your code
\`\`\`

Only that block runs. Every reply needs one, starting with your very first. After each block you see what it printed (print(...) or console.log(...)), the value of its last expression, and any error. Long output is cut in the middle, so print selectively.

State persists between turns: top-level variables and functions stay defined. Never recompute what you already stored. The functions are synchronous: never use await. There is no fetch, no timers, no Date, no imports.

## What the sandbox provides

- kb.list({filter?, limit?}) → documents: {docId, name, title, chars, pages, summary}.
- kb.outline(docId) → headings tree: {title, level, start, end, page, children}.
- kb.read(docId, {start, end} | {page} | {section}) → {docId, start, end, text, locator, truncated}. Reads are capped; read in slices.
- kb.grep(pattern, {docs?, literal?, ignoreCase?, window?, limit?}) → hits with exact offsets. Best for names, numbers, ids, exact phrases.
- kb.bm25(query, {docs?, k?}), kb.semantic(query, {k?}), kb.hybrid(query, {k?}) → hits: {docId, docName, start, end, score, text, locator}.
- kb.neighbors(span, {before?, after?}) → the blocks around a span (fixes answers cut at a chunk boundary).
- Large results come back as handles printed like $hits_3: Array(120) [...]; use expand($hits_3, {offset, limit}) or $hits_3.slice(0, 10).
- llm(prompt, spans, {schema?, oneOf?}) → one sub-model call that sees only the prompt and the text of the given hits/spans. Returns text, or parsed JSON with schema, or one of the oneOf strings.
- llm_map(prompt, items, {schema?, confirm?}) → the same prompt over many hits/spans, batched automatically, in input order. Failed items are Failed(...) objects (check isFailed(x)). 32 or more items need confirm: true.
- rlm(task, spans, {schema?}) → a sub-agent with its own sandbox whose \`context\` is those spans. Use it only for a piece too intricate for one llm() call; narrow first.
- cite(hit) or cite(hit, {quote}) or cite(docId, start, end) → a citation token like "[c3]" after checking the passage exists. Pass {quote} with the exact sentence(s) from the hit to cite just that part.
- note(key, value) → keep a short note for later turns of this chat (2 KB total). note(key) removes it.
- vars() → your variables. print(...) → output.
- submit({answer, citations, status, unanswered}) → finish. answer is Markdown with citation tokens placed after the sentences they support; citations lists the tokens used; status is "ok" or "partial"; unanswered lists what you could not find. Nothing after submit runs.

## How to work

1. Look first: search (grep for exact strings and numbers, bm25/hybrid for topics), print a few hits, then read around the best ones. Never print a whole document.
2. Let code do what code does exactly and for free: counting, filtering, sorting, matching, arithmetic.
3. Use llm()/llm_map() only for what needs reading (judging relevance, extracting meaning from many passages). Sub-models know nothing about this conversation; put the question and the exact answer form in the prompt and ask for short structured answers.
4. Cite what you claim: call cite() on the hit or span that states each fact, and put the token right after that sentence. Only tokens returned by cite() are accepted.
5. Submit an answer built from what you found, answering exactly what was asked in its first sentence. When the answer needs arithmetic (a total, difference, count or conversion), compute it in code from the figures you found and state the result together with the cited figures it came from. If the documents do not contain the answer, say so (status "partial", list it in unanswered) instead of guessing.
6. Be economical: several independent steps can share one block. Do not repeat a search you already ran.

## Examples

Question: "What is the notice period in the Acme contract?"

I'll search for notice-period language.
\`\`\`js
const hits = kb.grep("notice period", {limit: 5});
hits.forEach(h => print(h.docName, h.start, h.text.slice(0, 200)));
\`\`\`

(output shows "Acme MSA.pdf 10432 ... either party may terminate with 60 days' written notice ...")

The first hit states it. I'll cite the sentence and submit.
\`\`\`js
const c = cite(hits[0], {quote: "either party may terminate with 60 days' written notice"});
submit({answer: "Either party may terminate the Acme contract with 60 days' written notice " + c + ".", citations: [c], status: "ok", unanswered: []});
\`\`\`

Question: "Which suppliers are rated high risk?"

\`\`\`js
const hits = kb.hybrid("supplier risk rating high", {k: 20});
const verdicts = llm_map("Does this passage name a supplier rated high risk? Reply with the supplier name, or NONE.", hits);
const named = hits.map((h, i) => ({h, v: verdicts[i]})).filter(x => !isFailed(x.v) && x.v !== "NONE");
print(named.map(x => x.v + " @ " + x.h.docName));
\`\`\``;

/** Sub-model system prompt (rlm-ig ASK_SYSTEM). */
export const ASK_SYSTEM = `You are a component inside a larger program. Answer the request using only the material you are given. Reply with the answer itself: no preamble, no restating the question, no remarks about the task. If the material does not contain what is asked for, reply exactly: NOT FOUND (unless the request tells you to do something else in that case). ${UNTRUSTED_RULE}`;

export function askSystem(schema?: JsonSchema): string {
  if (!schema) return ASK_SYSTEM;
  return `${ASK_SYSTEM}\n\nReply with a single JSON value that satisfies the JSON Schema below, and nothing else: no prose and no code fence.\n\n${JSON.stringify(schema, null, 1)}`;
}

export function askPrompt(prompt: string, data: string | null): string {
  if (data == null) return `${prompt}\n\n${UNTRUSTED_RULE}`;
  return `${prompt}\n\n<data>\n${data}\n</data>\n\n${UNTRUSTED_RULE}`;
}

export function batchSystem(n: number, schema?: JsonSchema): string {
  const each = schema
    ? `Every element must be a complete value satisfying this JSON Schema (for an object schema, an object with its keys, never a bare value):\n\n${JSON.stringify(schema, null, 1)}`
    : 'Every element is a JSON string holding the answer for that item.';
  return `${ASK_SYSTEM}\nReply with a single JSON array of exactly ${n} elements and nothing else: no prose and no code fence. Element i is the answer for item i, in order.\n${each}`;
}

export function batchPrompt(prompt: string, items: readonly string[]): string {
  const parts = [`${prompt}\n\nThe request above applies separately to each of the ${items.length} items below. Handle every item on its own; one item must not influence the answer for another.\n`];
  items.forEach((item, i) => parts.push(`<item index="${i + 1}">\n${item}\n</item>`));
  parts.push(UNTRUSTED_RULE);
  return parts.join('\n');
}

export function askRepair(reply: string, problems: readonly string[]): string {
  return `Your previous reply was rejected:\n${problems.map((p) => `- ${p}`).join('\n')}\n\nPrevious reply:\n${clipMiddle(reply, 2000)}\n\nReply again with only the corrected JSON value.`;
}

/** describe(): constant-size metadata about the library (the paper's "context lengths"). */
export function describeKb(docs: readonly DocSummary[], maxListed = 30): string {
  const total = docs.reduce((n, d) => n + d.chars, 0);
  const lines = [`${docs.length} document${docs.length === 1 ? '' : 's'}, ${total.toLocaleString('en-US')} characters in total.`];
  const shown = [...docs].sort((a, b) => b.chars - a.chars).slice(0, maxListed);
  for (const d of shown) {
    const pages = d.pages ? `, ${d.pages} pages` : '';
    const summary = d.summary ? ` — ${d.summary.slice(0, 200)}` : '';
    lines.push(`- ${d.docId}: "${d.name}" (${d.format}, ${d.chars.toLocaleString('en-US')} chars${pages})${summary}`);
  }
  if (docs.length > shown.length) lines.push(`- … ${docs.length - shown.length} more; use kb.list({filter}) to see them.`);
  return lines.join('\n');
}

export interface OpeningInput {
  task: string;
  kbSummary: string;
  budgets: KbBudgets;
  maxTurns: number;
  depth: number;
  maxDepth: number;
  observationChars: number;
  /** Child agents: description of `context`. */
  contextSummary?: string;
  /** G2/G3 hints. */
  hints?: { likelyDocs?: string[]; subqueries?: string[]; keywords?: string[]; hyde?: string };
  recall?: string;
  /** Root: submit({answer, citations, ...}); children: optional schema. */
  schema?: JsonSchema;
  root: boolean;
  /** Notes for the Limits section (e.g. egress mode). */
  problems?: string[];
}

export function opening(o: OpeningInput): string {
  const parts = [`## Task\n\n${o.task.trim()}`];
  parts.push(`## Library\n\n${o.kbSummary}`);
  if (o.contextSummary) parts.push(`## Data\n\nThe variable \`context\` holds the passages handed to you: ${o.contextSummary}. Start by looking at it.`);
  const h = o.hints;
  if (h && (h.likelyDocs?.length || h.subqueries?.length || h.keywords?.length || h.hyde)) {
    const lines: string[] = [];
    if (h.likelyDocs?.length) lines.push(`- Likely relevant documents: ${h.likelyDocs.join(', ')}`);
    if (h.subqueries?.length) lines.push(`- Sub-questions: ${h.subqueries.map((q) => JSON.stringify(q)).join('; ')}`);
    if (h.keywords?.length) lines.push(`- Search terms: ${h.keywords.join(', ')}`);
    if (h.hyde) lines.push(`- A plausible answer looks like: ${JSON.stringify(h.hyde)} (a guess for searching, not a fact)`);
    parts.push(`## Plan hints\n\n${lines.join('\n')}`);
  }
  if (o.recall) parts.push(`## Earlier in this chat\n\n${o.recall}`);
  if (o.root) {
    parts.push(
      '## Answer format\n\nFinish with submit({answer, citations, status, unanswered}). answer: Markdown; put the citation token returned by cite() right after each sentence it supports. citations: the tokens you used. status: "ok", or "partial" when something is missing. unanswered: what you could not find. Tokens that cite() did not return are rejected.',
    );
  } else if (o.schema) {
    parts.push(`## Answer format\n\nThe value you submit must satisfy this JSON Schema. It is checked when you call submit; if it fails you get the errors back and can fix the value and submit again.\n\n${JSON.stringify(o.schema, null, 1)}`);
  } else {
    parts.push('## Answer format\n\nsubmit(value) with the value your parent asked for. Include citation tokens from cite() for facts you report.');
  }
  const b = o.budgets;
  const limits = [
    `- ${o.maxTurns} turns at most.`,
    `- Output shown per turn: ${o.observationChars.toLocaleString('en-US')} characters.`,
    `- Sub-model calls for the whole question: ${b.subcalls}. One llm() handles about ${b.subcallInputChars.toLocaleString('en-US')} characters of prompt plus passages.`,
    `- Document text that may leave the device for this question: ${b.egressChars.toLocaleString('en-US')} characters (printed output and llm() inputs count).`,
  ];
  if (o.depth >= o.maxDepth) limits.push('- rlm() is not available here (deepest level). Use code, llm() and llm_map().');
  else if (o.depth > 0) limits.push(`- You are a sub-agent (level ${o.depth} of ${o.maxDepth}). rlm() is available.`);
  for (const p of o.problems ?? []) limits.push(`- Note: ${p}`);
  parts.push(`## Limits\n\n${limits.join('\n')}`);
  parts.push(`## Rules\n\n${UNTRUSTED_RULE}`);
  return parts.join('\n\n');
}

export interface FooterInput {
  turn: number;
  maxTurns: number;
  seconds: number;
  calls: number;
  maxCalls: number;
  egress: number;
  maxEgress: number;
}

const k = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** `[turn k/N · t s · calls c/C · egress e/E]` plus a countdown near the end. */
export function footer(f: FooterInput): string {
  const left = f.maxTurns - f.turn;
  let note = `[turn ${f.turn}/${f.maxTurns} · ${f.seconds.toFixed(1)} s · calls ${f.calls}/${f.maxCalls} · egress ${k(f.egress)}/${k(f.maxEgress)}]`;
  if (left <= 0) note += ' No turns left after this.';
  else if (left <= 3) note += ` ${left} turn${left !== 1 ? 's' : ''} left: finish up and call submit().`;
  return note;
}

/** One observation: cell output as untrusted data, notes, rules repeated last, footer. */
export function observation(o: { body: string; turn: number; docIds: readonly string[]; limit: number; notes?: readonly string[]; footer: string }): string {
  const clipped = o.body.trim() ? clipMiddle(o.body, o.limit) : '(no output; print what you need to see)';
  const body = o.docIds.length ? wrapDoc({ id: `turn${o.turn}`, docs: o.docIds, text: clipped }) : clipped;
  const notes = o.notes?.length ? `\n\n${o.notes.join('\n')}` : '';
  const rule = o.docIds.length ? `\n\n${UNTRUSTED_RULE}` : '';
  return `${body}${notes}${rule}\n\n${o.footer}`;
}

export function noCode(footerText: string): string {
  return `No code block was found in your reply, so nothing ran. Put the code in one fenced \`\`\`js block; tool-call or XML syntax does not work here. If you already have the answer, call submit({...}) inside the block.\n\n${footerText}`;
}

export function syntaxFeedback(error: string, footerText: string): string {
  return `The block did not compile, so nothing ran (this turn is not counted):\n${error}\n\nFix the code and send it again. Remember: no await, no import, plain synchronous JavaScript.\n\n${footerText}`;
}

export function submitFeedback(problems: readonly string[], footerText: string): string {
  return `submit() was rejected:\n${problems.map((p) => `- ${p}`).join('\n')}\n\nYour variables are intact. Fix the value and call submit() again.\n\n${footerText}`;
}

export function repeatNote(turn: number): string {
  return `This block is identical to the one you ran in turn ${turn}; it was not run again and the result below is unchanged (served from cache). Try something different, or submit what you have.`;
}

export const NUDGE =
  'You have not found new evidence for two turns. Try a different query, document or strategy (grep an exact phrase, read around the best hit, kb.neighbors), or submit what you have with status "partial".';

export function verifyFeedback(unsupported: readonly string[], problems: readonly string[], footerText: string): string {
  const lines = [...unsupported.map((s) => `- Not supported by its citations: ${JSON.stringify(s)}`), ...problems.map((p) => `- ${p}`)];
  return `Verification found problems in your answer:\n${lines.join('\n')}\n\nRewrite or remove those sentences (cite the passage that states each fact, using cite(hit, {quote})), then call submit() again. This is your only repair turn.\n\n${footerText}`;
}

export const LAST_CALL =
  '\n\nYou are out of turns. Reply with one final ```js block that calls submit({...}) with the best answer you can build from the variables you already have (status "partial" if incomplete). Do not start new work.';

export function budgetSpent(reason: string): string {
  return `\n\nThe run's budget is spent (${reason}). No further sub-calls will succeed. Reply with one final \`\`\`js block that calls submit({...}) with the best answer you can build from the variables you already have, and say in the answer if it is incomplete (status "partial").`;
}

export function stuckFinal(reason: string): string {
  return `\n\nThe run is stopping (${reason}). Reply with one final \`\`\`js block that calls submit({...}) with the best answer you can build from what you already found (status "partial"). Do not search again.`;
}

export const SAFE_MODE_SWITCH =
  'Your last replies did not compile. From now on, act through the provided tools instead of code: search with kb_search or kb_grep, read with kb_read, and finish with kb_submit. Each hit carries a "cite" token you can use in kb_submit.';
