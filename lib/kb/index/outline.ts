// Document outline from the canonical block table: a heading tree with span
// ranges (a section runs until the next heading of the same or higher level),
// or, for documents without headings, one node per page, slide or sheet.
import type { OutlineNode } from '../contracts';
import type { Block, CanonDoc } from '../types';

/** Heading text without Markdown markers, first line only. */
export function headingTitle(text: string): string {
  return text.split('\n', 1)[0].replace(/^#{1,6}\s+/, '').trim();
}

/** End offset of the section opened by heading block `i`. */
export function sectionEnd(doc: CanonDoc, i: number): number {
  const level = doc.blocks[i].level ?? 1;
  let last = doc.blocks[i];
  for (let j = i + 1; j < doc.blocks.length; j++) {
    const b = doc.blocks[j];
    if (b.kind === 'heading' && (b.level ?? 1) <= level) break;
    last = b;
  }
  return last.end;
}

function placeNode(b: Block, title: string, level: number, start: number, end: number): OutlineNode {
  const node: OutlineNode = { title, level, start, end, children: [] };
  if (b.page != null) node.page = b.page;
  if (b.slide != null) node.slide = b.slide;
  return node;
}

function headingTree(doc: CanonDoc): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  doc.blocks.forEach((b, i) => {
    if (b.kind !== 'heading') return;
    const level = b.level ?? 1;
    const node = placeNode(b, headingTitle(b.text), level, b.start, sectionEnd(doc, i));
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    (stack.length ? stack[stack.length - 1].children : roots).push(node);
    stack.push(node);
  });
  return roots;
}

/** Group consecutive blocks by a key (page, slide, sheet) into flat nodes. */
function groupNodes(doc: CanonDoc, key: (b: Block) => string | number | undefined, label: (b: Block) => string): OutlineNode[] {
  const out: OutlineNode[] = [];
  let cur: { k: string | number; node: OutlineNode } | null = null;
  for (const b of doc.blocks) {
    const k = key(b);
    if (k == null) continue;
    if (cur && cur.k === k) {
      cur.node.end = b.end;
      continue;
    }
    cur = { k, node: placeNode(b, label(b), 1, b.start, b.end) };
    out.push(cur.node);
  }
  return out;
}

const firstLine = (b: Block) => {
  const line = headingTitle(b.text);
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

export function buildOutline(doc: CanonDoc): OutlineNode[] {
  if (doc.blocks.some((b) => b.kind === 'heading')) return headingTree(doc);
  if (doc.blocks.some((b) => b.slide != null)) return groupNodes(doc, (b) => b.slide, (b) => `Slide ${b.slide}: ${firstLine(b)}`);
  if (doc.blocks.some((b) => b.page != null)) return groupNodes(doc, (b) => b.page, (b) => `Page ${b.page}`);
  if (doc.blocks.some((b) => b.sheet != null)) return groupNodes(doc, (b) => b.sheet, (b) => `Sheet ${b.sheet}`);
  return [];
}
