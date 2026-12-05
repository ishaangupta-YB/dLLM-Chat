// Canonical text per document: block texts joined by blank lines, with each
// block's [start, end) recorded. Spans index into this text; locators come
// from the blocks a span overlaps.
import type { BBox, Block, BlockInput, CanonDoc, DocId, Locator, Span } from './types';

/** Separator between blocks in the canonical text. */
export const BLOCK_SEPARATOR = '\n\n';

/**
 * Normalise one block's text for storage: NFC, LF line endings, no BOM or
 * zero-width characters, no trailing spaces, at most two consecutive blank lines.
 */
export function normalizeBlockText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/^﻿/, '')
    .replace(/[​‌‍⁠﻿]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Build the canonical text and block table for a document. */
export function buildCanon(docId: DocId, inputs: readonly BlockInput[]): CanonDoc {
  const blocks: Block[] = [];
  const parts: string[] = [];
  const trail: { level: number; text: string }[] = [];
  let offset = 0;

  for (const input of inputs) {
    const text = normalizeBlockText(input.text);
    if (!text) continue;
    if (input.kind === 'heading') {
      const level = clampLevel(input.level);
      while (trail.length && trail[trail.length - 1].level >= level) trail.pop();
      trail.push({ level, text: headingLabel(text) });
    }
    if (parts.length) offset += BLOCK_SEPARATOR.length;
    const start = offset;
    const end = start + text.length;
    blocks.push({
      ...input,
      text,
      id: `${docId}:b${blocks.length}`,
      docId,
      index: blocks.length,
      start,
      end,
      headingPath: trail.map((t) => t.text),
    });
    parts.push(text);
    offset = end;
  }

  return { docId, text: parts.join(BLOCK_SEPARATOR), blocks };
}

function clampLevel(level: number | undefined): number {
  return Math.min(6, Math.max(1, Math.round(level ?? 1)));
}

/** Heading text without Markdown markers, capped for display in trails. */
function headingLabel(text: string): string {
  const line = text.split('\n', 1)[0].replace(/^#{1,6}\s+/, '').trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/** Index of the block containing `offset`, or the nearest block before it (separator positions). -1 if none. */
export function blockIndexAt(doc: CanonDoc, offset: number): number {
  const { blocks } = doc;
  let lo = 0;
  let hi = blocks.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].start <= offset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** Blocks overlapping [start, end). */
export function blocksInRange(doc: CanonDoc, start: number, end: number): Block[] {
  if (end <= start || !doc.blocks.length) return [];
  const first = Math.max(0, blockIndexAt(doc, start));
  const out: Block[] = [];
  for (let i = first; i < doc.blocks.length; i++) {
    const b = doc.blocks[i];
    if (b.start >= end) break;
    if (b.end > start) out.push(b);
  }
  return out;
}

/** Check a span is well-formed and inside the document. */
export function isValidSpan(doc: CanonDoc, span: Span): boolean {
  return (
    span.docId === doc.docId &&
    Number.isInteger(span.start) &&
    Number.isInteger(span.end) &&
    span.start >= 0 &&
    span.end > span.start &&
    span.end <= doc.text.length
  );
}

export function sliceSpan(doc: CanonDoc, span: Span): string {
  if (!isValidSpan(doc, span)) throw new RangeError(`Span ${span.docId}[${span.start},${span.end}) is outside the document`);
  return doc.text.slice(span.start, span.end);
}

/** Resolve a span to a locator in the original file. */
export function locate(doc: CanonDoc, span: Span): Locator {
  const hit = blocksInRange(doc, span.start, span.end);
  if (!hit.length) return {};
  const first = hit[0];
  const loc: Locator = {};
  if (first.headingPath.length) loc.headingPath = first.headingPath;
  if (first.page != null) {
    loc.page = first.page;
    const last = hit.reduce((m, b) => (b.page != null && b.page > m ? b.page : m), first.page);
    if (last !== first.page) loc.pageEnd = last;
    const boxes = hit.filter((b) => b.page === first.page && b.bbox).map((b) => b.bbox as BBox);
    if (boxes.length) loc.bboxes = boxes;
  }
  if (first.slide != null) loc.slide = first.slide;
  if (first.sheet != null) loc.sheet = first.sheet;
  if (first.range != null) loc.range = first.range;
  if (first.line != null) {
    // Lines inside the block before the span start.
    const before = doc.text.slice(first.start, Math.max(first.start, span.start));
    loc.line = first.line + (before.match(/\n/g)?.length ?? 0);
  }
  return loc;
}

/** Human-readable locator, e.g. "p. 12", "pp. 3–4", "slide 5", "Sheet1!A1:C9", "line 40". */
export function formatLocator(loc: Locator): string {
  if (loc.page != null) return loc.pageEnd != null ? `pp. ${loc.page}–${loc.pageEnd}` : `p. ${loc.page}`;
  if (loc.slide != null) return `slide ${loc.slide}`;
  if (loc.sheet != null) return loc.range ? `${loc.sheet}!${loc.range}` : loc.sheet;
  if (loc.line != null) return `line ${loc.line}`;
  if (loc.headingPath?.length) return loc.headingPath[loc.headingPath.length - 1];
  return '';
}
