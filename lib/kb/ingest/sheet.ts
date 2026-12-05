// XLSX and CSV → row-range blocks. Each sheet becomes a heading (XLSX only)
// and Markdown tables of at most 50 data rows with the header row repeated,
// located by sheet name and A1 range of the data rows. XLSX is read with
// JSZip and a streaming XML tokenizer (shared strings, number formats for
// dates, 1904 date system); CSV/TSV with papaparse (delimiter auto-detected).
import JSZip from 'jszip';
import Papa from 'papaparse';
import type { ParsedDoc, Parser } from '../contracts';
import type { BlockInput } from '../types';
import { markdownTable } from './html';
import { decodeText } from './markdown';
import { readPart, readRels, relType } from './ooxml';
import { xmlTokens } from './xml';

export const ROWS_PER_BLOCK = 50;

export interface SheetRow {
  /** 1-based row number in the sheet. */
  r: number;
  /** Cells by 0-based column index (sparse arrays allowed). */
  cells: string[];
}

/** 0-based column index → letters (0 → A, 26 → AA). */
export function colName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Column letters of an A1 reference → 0-based index. */
export function colIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

const cell = (s: string | undefined) => (s ?? '').replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();

/** Row-range table blocks for one sheet (empty rows and empty edge columns dropped). */
export function rowsToBlocks(sheet: string, rows: SheetRow[], opts: { heading?: boolean; rowsPerBlock?: number } = {}): BlockInput[] {
  const per = Math.max(1, opts.rowsPerBlock ?? ROWS_PER_BLOCK);
  const live = rows.filter((row) => row.cells.some((c) => c != null && String(c).trim()));
  if (!live.length) return [];
  let min = Infinity;
  let max = -1;
  for (const row of live) {
    row.cells.forEach((c, i) => {
      if (c != null && String(c).trim()) {
        min = Math.min(min, i);
        max = Math.max(max, i);
      }
    });
  }
  const span = (row: SheetRow) => Array.from({ length: max - min + 1 }, (_, k) => cell(row.cells[min + k]));
  const out: BlockInput[] = [];
  if (opts.heading) out.push({ kind: 'heading', level: 1, text: `# ${sheet}`, sheet });
  const [head, ...data] = live;
  const header = span(head);
  if (!data.length) {
    out.push({ kind: 'table', text: markdownTable([header]), sheet, range: `${colName(min)}${head.r}:${colName(max)}${head.r}` });
    return out;
  }
  for (let i = 0; i < data.length; i += per) {
    const group = data.slice(i, i + per);
    out.push({
      kind: 'table',
      text: markdownTable([header, ...group.map(span)]),
      sheet,
      range: `${colName(min)}${group[0].r}:${colName(max)}${group[group.length - 1].r}`,
    });
  }
  return out;
}

// ---- XLSX -----------------------------------------------------------------

const local = (name: string) => name.slice(name.indexOf(':') + 1);

function readSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const out: string[] = [];
  let cur: string | null = null;
  let inT = false;
  let skip = 0; // inside <rPh> (phonetic runs): not part of the value
  for (const tok of xmlTokens(xml)) {
    if (tok.t === 'open') {
      const n = local(tok.name);
      if (n === 'si') cur = '';
      else if (n === 'rPh' && !tok.selfClosing) skip++;
      else if (n === 't' && !tok.selfClosing) inT = true;
    } else if (tok.t === 'close') {
      const n = local(tok.name);
      if (n === 'si') {
        out.push(cur ?? '');
        cur = null;
      } else if (n === 'rPh') skip--;
      else if (n === 't') inT = false;
    } else if (inT && cur != null && !skip) cur += tok.text;
  }
  return out;
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

export function isDateFormat(id: number, code?: string): boolean {
  if (BUILTIN_DATE_FORMATS.has(id)) return true;
  if (!code) return false;
  const stripped = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[(?!h\]|m\]|s\])[^\]]*\]/gi, '');
  return /[dmyhs]/i.test(stripped) && !/^[#0.,%\s]*$/.test(stripped);
}

/** Per cellXfs index: whether the style formats a date/time. */
function readDateStyles(xml: string | undefined): boolean[] {
  if (!xml) return [];
  const codes = new Map<number, string>();
  const styles: boolean[] = [];
  let inXfs = false;
  for (const tok of xmlTokens(xml)) {
    if (tok.t === 'open') {
      const n = local(tok.name);
      if (n === 'numFmt') codes.set(Number(tok.attrs.numFmtId), tok.attrs.formatCode ?? '');
      else if (n === 'cellXfs') inXfs = !tok.selfClosing;
      else if (n === 'xf' && inXfs) {
        const id = Number(tok.attrs.numFmtId ?? 0);
        styles.push(isDateFormat(id, codes.get(id)));
      }
    } else if (tok.t === 'close' && local(tok.name) === 'cellXfs') inXfs = false;
  }
  return styles;
}

/** Excel serial date → ISO date (time appended when present). */
export function excelDate(serial: number, date1904 = false): string {
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const ms = Math.round((serial * 86_400_000) / 1000) * 1000;
  const d = new Date(epoch + ms);
  const iso = d.toISOString();
  const time = iso.slice(11, 19);
  if (serial < 1 && serial >= 0) return time.endsWith(':00') ? time.slice(0, 5) : time;
  if (time === '00:00:00') return iso.slice(0, 10);
  return `${iso.slice(0, 10)} ${time.endsWith(':00') ? time.slice(0, 5) : time}`;
}

function readSheet(xml: string, shared: string[], dateStyles: boolean[], date1904: boolean): SheetRow[] {
  const rows: SheetRow[] = [];
  let row: SheetRow | null = null;
  let c: { col: number; t?: string; s: number; v: string; inline: string } | null = null;
  let text: 'v' | 't' | null = null;
  let nextRow = 1;
  let nextCol = 0;
  for (const tok of xmlTokens(xml)) {
    if (tok.t === 'open') {
      const n = local(tok.name);
      if (n === 'row') {
        const r = Number(tok.attrs.r) || nextRow;
        row = { r, cells: [] };
        nextRow = r + 1;
        nextCol = 0;
        if (tok.selfClosing) {
          row = null;
        }
      } else if (n === 'c' && row) {
        const ref = tok.attrs.r;
        const col = ref ? colIndex(ref) : nextCol;
        nextCol = col + 1;
        c = { col, t: tok.attrs.t, s: Number(tok.attrs.s ?? 0), v: '', inline: '' };
        if (tok.selfClosing) c = null;
      } else if (n === 'v' && c && !tok.selfClosing) text = 'v';
      else if (n === 't' && c && !tok.selfClosing) text = 't';
    } else if (tok.t === 'close') {
      const n = local(tok.name);
      if (n === 'v' || n === 't') text = null;
      else if (n === 'c' && c && row) {
        row.cells[c.col] = cellValue(c, shared, dateStyles, date1904);
        c = null;
      } else if (n === 'row' && row) {
        rows.push(row);
        row = null;
      }
    } else if (c && text === 'v') c.v += tok.text;
    else if (c && text === 't') c.inline += tok.text;
  }
  return rows;
}

function cellValue(c: { t?: string; s: number; v: string; inline: string }, shared: string[], dateStyles: boolean[], date1904: boolean): string {
  switch (c.t) {
    case 's':
      return shared[Number(c.v)] ?? '';
    case 'inlineStr':
      return c.inline;
    case 'b':
      return c.v === '1' ? 'TRUE' : 'FALSE';
    case 'str':
    case 'e':
      return c.v;
    default: {
      const num = Number(c.v);
      if (c.v !== '' && Number.isFinite(num) && dateStyles[c.s]) return excelDate(num, date1904);
      return c.v;
    }
  }
}

export const parseXlsx: Parser = async (bytes, _name, _mime, opts) => {
  const zip = await JSZip.loadAsync(bytes);
  const wbPart = 'xl/workbook.xml';
  const wb = await readPart(zip, wbPart);
  if (!wb) throw new Error('Not a spreadsheet: xl/workbook.xml is missing.');
  const sheets: { name: string; rid: string }[] = [];
  let date1904 = false;
  for (const tok of xmlTokens(wb)) {
    if (tok.t !== 'open') continue;
    const n = local(tok.name);
    if (n === 'sheet') sheets.push({ name: tok.attrs.name ?? `Sheet${sheets.length + 1}`, rid: tok.attrs['r:id'] ?? '' });
    else if (n === 'workbookPr') date1904 = tok.attrs.date1904 === '1' || tok.attrs.date1904 === 'true';
  }
  const rels = await readRels(zip, wbPart);
  const byId = new Map(rels.map((r) => [r.id, r]));
  const sharedPart = rels.find((r) => relType(r, 'sharedStrings'))?.target ?? 'xl/sharedStrings.xml';
  const stylesPart = rels.find((r) => relType(r, 'styles'))?.target ?? 'xl/styles.xml';
  const shared = readSharedStrings(await readPart(zip, sharedPart));
  const dateStyles = readDateStyles(await readPart(zip, stylesPart));
  const blocks: BlockInput[] = [];
  for (let i = 0; i < sheets.length; i++) {
    opts.signal?.throwIfAborted();
    const target = byId.get(sheets[i].rid)?.target;
    const xml = target ? await readPart(zip, target) : undefined;
    if (xml) blocks.push(...rowsToBlocks(sheets[i].name, readSheet(xml, shared, dateStyles, date1904), { heading: true }));
    opts.onProgress?.(i + 1, sheets.length);
  }
  return { blocks, pages: sheets.length } satisfies ParsedDoc;
};

// ---- CSV / TSV ------------------------------------------------------------

export const parseCsv: Parser = async (bytes, name) => {
  const text = decodeText(bytes);
  const isTsv = /\.tsv$/i.test(name);
  const res = Papa.parse<string[]>(text, { skipEmptyLines: false, ...(isTsv ? { delimiter: '\t' } : {}) });
  const rows: SheetRow[] = res.data.map((cells, i) => ({ r: i + 1, cells: Array.isArray(cells) ? cells : [] }));
  const sheet = name.split(/[\\/]/).pop() || 'data.csv';
  const warnings = res.errors.length ? [`csv: ${res.errors.length} malformed row(s), e.g. ${res.errors[0].message} (row ${res.errors[0].row ?? '?'})`] : undefined;
  return { blocks: rowsToBlocks(sheet, rows), ...(warnings ? { warnings } : {}) } satisfies ParsedDoc;
};
