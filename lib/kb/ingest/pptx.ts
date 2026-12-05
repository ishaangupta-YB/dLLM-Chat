// PPTX → blocks with JSZip + DrawingML. Per slide, in presentation order:
// the title placeholder as a heading, then text shapes in reading order
// (top-to-bottom, left-to-right when every shape has a position; otherwise
// document order), tables (a:tbl) as Markdown tables, and the notes slide as
// a `note` block. Every block carries its 1-based slide number.
import JSZip from 'jszip';
import type { ParsedDoc, Parser } from '../contracts';
import type { BlockInput } from '../types';
import { markdownTable } from './html';
import { readRels, readXmlPart, relType } from './ooxml';
import { descendants, isEl, kid, kids, path, textOf, type XmlElement } from './xml';

interface Para {
  lvl: number;
  text: string;
}

interface Shape {
  order: number;
  x?: number;
  y?: number;
  ph?: string;
  paras?: Para[];
  table?: string[][];
}

const TITLE_PH = new Set(['title', 'ctrTitle']);
/** Placeholder types whose paragraphs are bullets. `obj` = a placeholder with only an idx. */
const BODY_PH = new Set(['body', 'obj']);
const SKIP_PH = new Set(['sldNum', 'dt', 'ftr', 'hdr', 'sldImg']);

function paragraphText(p: XmlElement): string {
  let s = '';
  for (const c of p.children) {
    if (!isEl(c)) continue;
    if (c.name === 'a:r' || c.name === 'a:fld') s += textOf(kid(c, 'a:t') ?? { name: '', attrs: {}, children: [] });
    else if (c.name === 'a:br') s += '\n';
  }
  return s.replace(/[ \t ]+/g, ' ').trim();
}

function paragraphsOf(txBody: XmlElement | undefined): Para[] {
  if (!txBody) return [];
  return kids(txBody, 'a:p')
    .map((p) => ({ lvl: Number(path(p, ['a:pPr'])?.attrs.lvl ?? 0) || 0, text: paragraphText(p) }))
    .filter((p) => p.text);
}

function offsetOf(el: XmlElement | undefined): { x?: number; y?: number } {
  if (!el) return {};
  const x = Number(el.attrs.x);
  const y = Number(el.attrs.y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : {};
}

function collectShapes(container: XmlElement, out: Shape[]): void {
  for (const c of container.children) {
    if (!isEl(c)) continue;
    if (c.name === 'p:sp') {
      const ph = path(c, ['p:nvSpPr', 'p:nvPr', 'p:ph']);
      const phType = ph ? (ph.attrs.type ?? 'obj') : undefined;
      if (phType && SKIP_PH.has(phType)) continue;
      const paras = paragraphsOf(kid(c, 'p:txBody'));
      if (paras.length) out.push({ order: out.length, ...offsetOf(path(c, ['p:spPr', 'a:xfrm', 'a:off'])), ph: phType, paras });
    } else if (c.name === 'p:graphicFrame') {
      const tbl = descendants(c, 'a:tbl')[0];
      if (!tbl) continue;
      const rows = kids(tbl, 'a:tr').map((tr) =>
        kids(tr, 'a:tc').map((tc) =>
          paragraphsOf(kid(tc, 'a:txBody'))
            .map((p) => p.text)
            .join(' ')
            .replace(/\|/g, '\\|'),
        ),
      );
      if (rows.some((r) => r.some(Boolean))) out.push({ order: out.length, ...offsetOf(path(c, ['p:xfrm', 'a:off'])), table: rows });
    } else if (c.name === 'p:grpSp') {
      collectShapes(c, out);
    } else if (c.name === 'mc:AlternateContent') {
      const branch = kid(c, 'mc:Choice') ?? kid(c, 'mc:Fallback');
      if (branch) collectShapes(branch, out);
    }
  }
}

/** Reading order: title first, then by position when all shapes have one, else document order. */
export function orderShapes(shapes: Shape[]): Shape[] {
  const titles = shapes.filter((s) => s.ph && TITLE_PH.has(s.ph));
  const rest = shapes.filter((s) => !(s.ph && TITLE_PH.has(s.ph)));
  if (rest.every((s) => s.y != null)) {
    // Shapes within ~0.1" vertically count as one row, read left to right.
    const band = 91_440;
    rest.sort((a, b) => Math.round(a.y! / band) - Math.round(b.y! / band) || a.x! - b.x! || a.order - b.order);
  }
  return [...titles, ...rest];
}

function shapeBlocks(s: Shape, slide: number): BlockInput[] {
  if (s.table) return [{ kind: 'table', text: markdownTable(s.table), slide }];
  const paras = s.paras ?? [];
  if (s.ph && TITLE_PH.has(s.ph)) return [{ kind: 'heading', level: 1, text: `# ${paras.map((p) => p.text.replace(/\n/g, ' ')).join(' ')}`, slide }];
  if (s.ph && BODY_PH.has(s.ph) && paras.length > 1) {
    return [{ kind: 'list', text: paras.map((p) => `${'  '.repeat(p.lvl)}- ${p.text.replace(/\n/g, ' ')}`).join('\n'), slide }];
  }
  return [{ kind: 'paragraph', text: paras.map((p) => p.text).join('\n'), slide }];
}

async function slideParts(zip: JSZip): Promise<string[]> {
  const pres = await readXmlPart(zip, 'ppt/presentation.xml');
  if (pres) {
    const rels = new Map((await readRels(zip, 'ppt/presentation.xml')).map((r) => [r.id, r]));
    const parts = descendants(pres, 'p:sldId')
      .map((s) => rels.get(s.attrs['r:id'] ?? ''))
      .filter((r) => r && relType(r, 'slide') && zip.file(r.target))
      .map((r) => r!.target);
    if (parts.length) return parts;
  }
  // No usable presentation part: fall back to slideN.xml in numeric order.
  return Object.keys(zip.files)
    .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)![1]) - Number(b.match(/(\d+)\.xml$/)![1]));
}

export const parsePptx: Parser = async (bytes, _name, _mime, opts) => {
  const zip = await JSZip.loadAsync(bytes);
  const parts = await slideParts(zip);
  if (!parts.length) throw new Error('No slides found in this presentation.');
  const blocks: BlockInput[] = [];
  let title: string | undefined;
  for (let i = 0; i < parts.length; i++) {
    opts.signal?.throwIfAborted();
    const slide = i + 1;
    const xml = await readXmlPart(zip, parts[i]);
    const tree = xml && path(xml, ['p:sld', 'p:cSld', 'p:spTree']);
    const shapes: Shape[] = [];
    if (tree) collectShapes(tree, shapes);
    for (const s of orderShapes(shapes)) blocks.push(...shapeBlocks(s, slide));
    if (!title) title = blocks.find((b) => b.slide === slide && b.kind === 'heading')?.text.replace(/^#\s+/, '');

    const notesRel = (await readRels(zip, parts[i])).find((r) => relType(r, 'notesSlide'));
    const notesXml = notesRel && (await readXmlPart(zip, notesRel.target));
    const notesTree = notesXml && path(notesXml, ['p:notes', 'p:cSld', 'p:spTree']);
    if (notesTree) {
      const noteShapes: Shape[] = [];
      collectShapes(notesTree, noteShapes);
      const text = noteShapes
        .filter((s) => s.ph === 'body' && s.paras)
        .flatMap((s) => s.paras!.map((p) => p.text))
        .join('\n');
      if (text.trim()) blocks.push({ kind: 'note', text, slide });
    }
    opts.onProgress?.(slide, parts.length);
  }
  return { blocks, title, pages: parts.length } satisfies ParsedDoc;
};
