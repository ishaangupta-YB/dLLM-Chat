// Markdown and plain text → blocks with 1-based line locators. Markdown is
// kept verbatim per block (so quotes and line numbers match the file); the
// block splitter is also used for Markdown produced from HTML and DOCX
// (without line numbers).
import type { ParsedDoc, Parser } from '../contracts';
import type { BlockInput, BlockKind } from '../types';

/** Decode text bytes: BOM-aware, UTF-8 first, Windows-1252 when the bytes are not valid UTF-8. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+\S/;
const QUOTE = /^ {0,3}>/;
const BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const TABLE_DELIM = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const blank = (s: string | undefined) => s == null || !s.trim();

function startsBlock(lines: string[], i: number): boolean {
  const l = lines[i];
  return FENCE.test(l) || ATX.test(l) || QUOTE.test(l) || LIST_ITEM.test(l) || BREAK.test(l) || isTableStart(lines, i);
}

function isTableStart(lines: string[], i: number): boolean {
  return lines[i].includes('|') && i + 1 < lines.length && lines[i + 1].includes('-') && TABLE_DELIM.test(lines[i + 1]);
}

export interface MarkdownBlockOptions {
  /** Record 1-based line numbers (Markdown files). */
  lineNumbers?: boolean;
  /** Added to every line number (when the Markdown is a slice of a file). */
  lineOffset?: number;
}

/** Split Markdown into blocks: headings, paragraphs, lists, tables, code, quotes. */
export function markdownToBlocks(md: string, opts: MarkdownBlockOptions = {}): BlockInput[] {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: BlockInput[] = [];
  const push = (kind: BlockKind, from: number, to: number, text?: string, level?: number) => {
    const body = text ?? lines.slice(from, to).join('\n');
    if (!body.trim()) return;
    const b: BlockInput = { kind, text: body };
    if (level != null) b.level = level;
    if (opts.lineNumbers) b.line = from + 1 + (opts.lineOffset ?? 0);
    out.push(b);
  };

  let i = 0;
  // YAML front matter.
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) {
      push('other', 0, end + 1);
      i = end + 1;
    }
  }
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      let j = i + 1;
      while (j < lines.length && !new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`).test(lines[j])) j++;
      const end = Math.min(lines.length, j + 1);
      push('code', i, end);
      i = end;
      continue;
    }
    const atx = ATX.exec(line);
    if (atx) {
      push('heading', i, i + 1, line.trim(), atx[1].length);
      i++;
      continue;
    }
    if (BREAK.test(line)) {
      i++;
      continue;
    }
    if (isTableStart(lines, i)) {
      let j = i + 2;
      while (j < lines.length && !blank(lines[j]) && lines[j].includes('|')) j++;
      push('table', i, j);
      i = j;
      continue;
    }
    if (QUOTE.test(line)) {
      let j = i + 1;
      while (j < lines.length && !blank(lines[j]) && (QUOTE.test(lines[j]) || !startsBlock(lines, j))) j++;
      push('quote', i, j);
      i = j;
      continue;
    }
    if (LIST_ITEM.test(line)) {
      let j = i + 1;
      for (;;) {
        while (j < lines.length && !blank(lines[j]) && !(FENCE.test(lines[j]) || ATX.test(lines[j]) || isTableStart(lines, j) || BREAK.test(lines[j]))) j++;
        // A blank line continues the list only when an item or an indented line follows.
        let k = j;
        while (k < lines.length && blank(lines[k])) k++;
        if (k > j && k < lines.length && (LIST_ITEM.test(lines[k]) || /^( {2,}|\t)\S/.test(lines[k]))) {
          j = k;
          continue;
        }
        break;
      }
      push('list', i, j);
      i = j;
      continue;
    }
    // Paragraph (or setext heading).
    let j = i + 1;
    while (j < lines.length && !blank(lines[j]) && !startsBlock(lines, j) && !SETEXT.test(lines[j])) j++;
    if (j < lines.length && SETEXT.test(lines[j]) && !blank(lines[j - 1])) {
      const level = lines[j].trim()[0] === '=' ? 1 : 2;
      const title = lines.slice(i, j).join(' ').trim();
      push('heading', i, j + 1, `${'#'.repeat(level)} ${title}`, level);
      i = j + 1;
      continue;
    }
    push('paragraph', i, j);
    i = j;
  }
  return out;
}

/** First level-1 heading (else the first heading) without its markers. */
export function firstHeading(blocks: readonly BlockInput[]): string | undefined {
  const h = blocks.find((b) => b.kind === 'heading' && b.level === 1) ?? blocks.find((b) => b.kind === 'heading');
  return h?.text.split('\n', 1)[0].replace(/^#{1,6}\s+/, '').replace(/\s+#+\s*$/, '').trim() || undefined;
}

export const parseMarkdown: Parser = async (bytes) => {
  const blocks = markdownToBlocks(decodeText(bytes), { lineNumbers: true });
  return { blocks, title: firstHeading(blocks) } satisfies ParsedDoc;
};

/** Paragraphs split on blank lines; long runs are cut every `maxLines` lines. */
export function textToBlocks(text: string, maxLines = 100): BlockInput[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: BlockInput[] = [];
  let i = 0;
  while (i < lines.length) {
    if (blank(lines[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && !blank(lines[j]) && j - i < maxLines) j++;
    out.push({ kind: 'paragraph', text: lines.slice(i, j).join('\n'), line: i + 1 });
    i = j;
  }
  return out;
}

export const parseText: Parser = async (bytes) => ({ blocks: textToBlocks(decodeText(bytes)) });
