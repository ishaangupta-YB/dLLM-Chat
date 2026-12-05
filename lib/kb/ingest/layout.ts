// Positioned text runs → lines → paragraph/heading/list blocks. Shared by the
// pdf.js text-layer path and the OCR fallback (when LiteParse returns no
// layout blocks). Coordinates are top-left PDF points (y grows downwards).
import type { BBox, BlockInput } from '../types';

export interface Run {
  text: string;
  /** Box of the run: x0, y0 (top), x1, y1 (bottom). */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Baseline y (top-left origin). */
  baseline: number;
  /** Font size (glyph box height) in points. */
  size: number;
  /** The producer marked an end of line after this run. */
  eol?: boolean;
  /** OCR confidence (0..1) when known. */
  conf?: number;
}

export interface Line {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  baseline: number;
  size: number;
  conf?: number;
  confWeight?: number;
}

export interface LayoutBlock {
  kind: 'paragraph' | 'list' | 'heading';
  text: string;
  bbox: BBox;
  size: number;
  lines: number;
  conf?: number;
}

const round = (n: number) => Math.round(n * 100) / 100;
export const toBBox = (x0: number, y0: number, x1: number, y1: number): BBox => [round(x0), round(y0), round(x1), round(y1)];

/** Group runs (in content order) into lines. Whitespace-only runs become spaces. */
export function runsToLines(runs: readonly Run[]): Line[] {
  const lines: Line[] = [];
  let cur: (Line & { eol: boolean }) | null = null;
  let pendingSpace = false;
  for (const r of runs) {
    if (!r.text.trim()) {
      if (cur) {
        pendingSpace = true;
        if (r.eol) cur.eol = true;
      }
      continue;
    }
    const tol = 0.5 * Math.min(r.size || 1, cur?.size || r.size || 1);
    const same = cur != null && !cur.eol && Math.abs(r.baseline - cur.baseline) <= tol && r.x0 >= cur.x1 - Math.max(2, 0.5 * r.size);
    if (same && cur) {
      const gap = r.x0 - cur.x1;
      if ((pendingSpace || gap > 0.12 * r.size) && !cur.text.endsWith(' ') && !r.text.startsWith(' ')) cur.text += ' ';
      cur.text += r.text;
      cur.x1 = Math.max(cur.x1, r.x1);
      cur.y0 = Math.min(cur.y0, r.y0);
      cur.y1 = Math.max(cur.y1, r.y1);
      cur.size = Math.max(cur.size, r.size);
      if (r.conf != null) {
        const w = r.text.length;
        cur.conf = ((cur.conf ?? 0) * (cur.confWeight ?? 0) + r.conf * w) / ((cur.confWeight ?? 0) + w);
        cur.confWeight = (cur.confWeight ?? 0) + w;
      }
    } else {
      cur = { text: r.text, x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1, baseline: r.baseline, size: r.size, eol: false };
      if (r.conf != null) {
        cur.conf = r.conf;
        cur.confWeight = r.text.length;
      }
      lines.push(cur);
    }
    pendingSpace = false;
    if (r.eol) cur.eol = true;
  }
  return lines.map((l) => ({ ...l, text: l.text.replace(/\s+/g, ' ').trim() })).filter((l) => l.text);
}

const BULLET = /^([•●○◦▪■▫‣⁃∙·\-–*])\s+/;
const NUMBERED = /^(\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])\s+/;

function joinLines(prev: string, next: string): string {
  // Keep hyphens but drop the line break after them ("well-known", "exam-ple").
  if (/[\p{L}\p{N}]-$/u.test(prev)) return prev + next;
  return `${prev} ${next}`;
}

/** Group lines into paragraph and list blocks by vertical gaps and font size changes. */
export function linesToBlocks(lines: readonly Line[]): LayoutBlock[] {
  const out: (LayoutBlock & { items: Line[] })[] = [];
  let prev: Line | null = null;
  for (const line of lines) {
    const cur = out[out.length - 1];
    let same = false;
    if (prev && cur) {
      const ratio = line.size / (prev.size || 1);
      const gap = line.y0 - prev.y1;
      const lead = Math.max(prev.size, line.size);
      const startsItem = BULLET.test(line.text) || (cur.kind === 'list' && NUMBERED.test(line.text));
      same = ratio > 0.87 && ratio < 1.15 && gap > -0.6 * lead && gap < 0.8 * lead && !(startsItem && cur.kind !== 'list');
    }
    if (same && cur) {
      const isItem = cur.kind === 'list' && (BULLET.test(line.text) || NUMBERED.test(line.text));
      cur.text = isItem ? `${cur.text}\n${normalizeBullet(line.text)}` : joinLines(cur.text, line.text);
      cur.items.push(line);
    } else {
      const list = BULLET.test(line.text) || NUMBERED.test(line.text);
      out.push({ kind: list ? 'list' : 'paragraph', text: list ? normalizeBullet(line.text) : line.text, bbox: [0, 0, 0, 0], size: line.size, lines: 0, items: [line] });
    }
    prev = line;
  }
  return out.map(({ items, ...b }) => {
    const x0 = Math.min(...items.map((l) => l.x0));
    const y0 = Math.min(...items.map((l) => l.y0));
    const x1 = Math.max(...items.map((l) => l.x1));
    const y1 = Math.max(...items.map((l) => l.y1));
    const weighted = items.filter((l) => l.conf != null);
    const w = weighted.reduce((n, l) => n + (l.confWeight ?? 1), 0);
    const conf = w ? weighted.reduce((n, l) => n + l.conf! * (l.confWeight ?? 1), 0) / w : undefined;
    // A single-item "list" is just a paragraph that starts with a number ("1990 was...").
    const kind = b.kind === 'list' && items.length === 1 && !BULLET.test(items[0].text) ? 'paragraph' : b.kind;
    return { ...b, kind, text: kind === 'paragraph' && b.kind === 'list' ? items[0].text : b.text, bbox: toBBox(x0, y0, x1, y1), size: Math.max(...items.map((l) => l.size)), lines: items.length, ...(conf != null ? { conf } : {}) };
  });
}

function normalizeBullet(text: string): string {
  return text.replace(BULLET, '- ');
}

/** Body font size: the size covering the most characters (rounded to 0.5 pt). */
export function bodySize(blocks: readonly { size: number; text: string }[]): number {
  const weight = new Map<number, number>();
  for (const b of blocks) {
    const s = Math.round(b.size * 2) / 2;
    weight.set(s, (weight.get(s) ?? 0) + b.text.length);
  }
  let best = 0;
  let bestW = -1;
  for (const [s, w] of weight) if (w > bestW || (w === bestW && s < best)) [best, bestW] = [s, w];
  return best || 10;
}

/**
 * Mark short, larger-than-body blocks as headings, with levels by size rank
 * across the whole document (largest = 1). Mutates and returns the blocks.
 */
export function assignHeadings<T extends LayoutBlock>(blocks: T[], body = bodySize(blocks)): T[] {
  const isHeading = (b: LayoutBlock) => b.kind === 'paragraph' && b.size >= body * 1.18 && b.text.length <= 200 && b.lines <= 3 && /[\p{L}\p{N}]/u.test(b.text);
  const sizes = [...new Set(blocks.filter(isHeading).map((b) => Math.round(b.size * 2) / 2))].sort((a, b) => b - a);
  for (const b of blocks) {
    if (!isHeading(b)) continue;
    const level = Math.min(6, sizes.indexOf(Math.round(b.size * 2) / 2) + 1);
    b.kind = 'heading';
    b.text = `${'#'.repeat(level)} ${b.text}`;
    (b as LayoutBlock & { level?: number }).level = level;
  }
  return blocks;
}

export function layoutToBlockInput(b: LayoutBlock & { level?: number }, page: number): BlockInput {
  const out: BlockInput = { kind: b.kind, text: b.text, page, bbox: b.bbox };
  if (b.kind === 'heading') out.level = b.level ?? 1;
  return out;
}
