import { describe, expect, it } from 'vitest';
import { buildCanon, locate } from '@/lib/kb/canon';
import type { ParsedDoc, Parser } from '@/lib/kb/contracts';
import type { BlockInput, CanonDoc } from '@/lib/kb/types';
import { parseDocx } from '@/lib/kb/ingest/docx';
import { extractHtml, parseHtml } from '@/lib/kb/ingest/html';
import { assignHeadings, linesToBlocks, runsToLines, type Run } from '@/lib/kb/ingest/layout';
import { decodeText, markdownToBlocks, parseMarkdown, parseText } from '@/lib/kb/ingest/markdown';
import { parsePdf, type ParsedPdf } from '@/lib/kb/ingest/pdf';
import { orderShapes, parsePptx } from '@/lib/kb/ingest/pptx';
import { countBadChars, routePage } from '@/lib/kb/ingest/route-pages';
import { detectFormat } from '@/lib/kb/ingest/router';
import { colIndex, colName, excelDate, isDateFormat, parseCsv, parseXlsx, rowsToBlocks } from '@/lib/kb/ingest/sheet';
import { parseXml, textOf, xmlTokens } from '@/lib/kb/ingest/xml';
import { makeDocx, makePdf, makePptx, makeReportPdf, makeXlsx } from '../fixtures/kb/builders';

const enc = (s: string) => new TextEncoder().encode(s);
const run = (p: Parser, bytes: Uint8Array, name: string, mime = '') => p(bytes, name, mime, { ocr: 'off' });

/** Canon round-trip: every block's slice equals its text, and locate() returns its locator fields. */
function roundTrip(parsed: ParsedDoc): CanonDoc {
  const canon = buildCanon('doc', parsed.blocks);
  expect(canon.blocks.length).toBeGreaterThan(0);
  for (const b of canon.blocks) {
    expect(canon.text.slice(b.start, b.end)).toBe(b.text);
    const loc = locate(canon, { docId: 'doc', start: b.start, end: b.end });
    if (b.page != null) expect(loc.page).toBe(b.page);
    if (b.slide != null) expect(loc.slide).toBe(b.slide);
    if (b.sheet != null) expect(loc.sheet).toBe(b.sheet);
    if (b.range != null) expect(loc.range).toBe(b.range);
    if (b.line != null) expect(loc.line).toBe(b.line);
    if (b.bbox) expect(loc.bboxes?.[0]).toEqual(b.bbox);
  }
  return canon;
}

const summary = (blocks: BlockInput[]) => blocks.map((b) => `${b.kind}${b.level ? b.level : ''}: ${b.text.split('\n')[0]}`);

describe('xml reader', () => {
  it('tokenizes elements, attributes, entities, CDATA and skips comments', () => {
    const toks = [...xmlTokens('<?xml version="1.0"?><a x="1 &amp; 2" y=\'>\'><!-- c --><b/>t&lt;&#65;&#x42;<![CDATA[<raw>]]></a>')];
    expect(toks).toEqual([
      { t: 'open', name: 'a', attrs: { x: '1 & 2', y: '>' }, selfClosing: false },
      { t: 'open', name: 'b', attrs: {}, selfClosing: true },
      { t: 'text', text: 't<AB' },
      { t: 'text', text: '<raw>' },
      { t: 'close', name: 'a' },
    ]);
    expect(textOf(parseXml('<p><a:t> keep </a:t><a:t>x</a:t></p>'))).toBe(' keep x');
  });
});

describe('markdown and text', () => {
  const md = [
    '---',
    'title: x',
    '---',
    '# Guide',
    '',
    'Intro paragraph',
    'continues here.',
    '',
    '## Install',
    '',
    '- step one',
    '- step two',
    '',
    '  more for two',
    '',
    '```sh',
    'npm i',
    '',
    'npm test',
    '```',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    '> quoted',
    '',
    'Setext',
    '======',
    '',
    '***',
    'Last line.',
  ].join('\n');

  it('splits blocks with kinds, levels and 1-based lines (golden)', async () => {
    const parsed = await run(parseMarkdown, enc(md), 'guide.md');
    expect(parsed.title).toBe('Guide');
    expect(parsed.blocks.map((b) => [b.kind, b.level ?? null, b.line])).toEqual([
      ['other', null, 1],
      ['heading', 1, 4],
      ['paragraph', null, 6],
      ['heading', 2, 9],
      ['list', null, 11],
      ['code', null, 16],
      ['table', null, 22],
      ['quote', null, 26],
      ['heading', 1, 28],
      ['paragraph', null, 32],
    ]);
    expect(parsed.blocks[4].text).toBe('- step one\n- step two\n\n  more for two');
    expect(parsed.blocks[8].text).toBe('# Setext');
    const canon = roundTrip(parsed);
    // A span in the middle of the code block resolves to its own line.
    const at = canon.text.indexOf('npm test');
    expect(locate(canon, { docId: 'doc', start: at, end: at + 3 }).line).toBe(19);
  });

  it('plain text: paragraphs on blank lines, long runs cut, encodings decoded', async () => {
    const text = `alpha\nbeta\n\n\ngamma\n${Array.from({ length: 250 }, (_, i) => `l${i}`).join('\n')}`;
    const parsed = await run(parseText, enc(text), 'notes.txt');
    expect(parsed.blocks.map((b) => b.line)).toEqual([1, 5, 105, 205]);
    roundTrip(parsed);
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]))).toBe('hi');
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x68, 0, 0x69, 0]))).toBe('hi');
    expect(decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toBe('café'); // Windows-1252 fallback
  });

  it('markdownToBlocks without line numbers (HTML/DOCX output)', () => {
    expect(markdownToBlocks('# A\n\ntext')).toEqual([
      { kind: 'heading', level: 1, text: '# A' },
      { kind: 'paragraph', text: 'text' },
    ]);
  });
});

describe('html', () => {
  const page = `<!doctype html><html><head><title>Page title</title><style>p{}</style></head><body>
    <nav><a href="/">Home</a> | <a href="/about">About</a></nav>
    <h1>Quarterly update</h1>
    <p>Revenue rose <b>12%</b> to $4.2M. See <a href="https://example.com/r">the report</a> and <a href="#x">below</a>.</p>
    <h2>Details</h2>
    <ul><li>North: up</li><li>South: flat</li></ul>
    <table><thead><tr><th>Region</th><th>Q1</th></tr></thead><tbody><tr><td>North</td><td>1|2</td></tr></tbody></table>
    <pre><code>let x = 1;</code></pre>
    <img src="data:image/png;base64,AAAA" alt="Chart of revenue">
    <script>alert(1)</script>
  </body></html>`;

  it('turns a document into headings, paragraphs, lists, tables and code (golden)', async () => {
    const parsed = await run(parseHtml, enc(page), 'page.html');
    expect(parsed.title).toBe('Page title');
    expect(summary(parsed.blocks)).toEqual([
      'paragraph: Home | About',
      'heading1: # Quarterly update',
      'paragraph: Revenue rose **12%** to $4.2M. See [the report](https://example.com/r) and below.',
      'heading2: ## Details',
      'list: -   North: up',
      'table: | Region | Q1 |',
      'code: ```',
      'paragraph: [Chart of revenue]',
    ]);
    expect(parsed.blocks.find((b) => b.kind === 'table')!.text).toBe('| Region | Q1 |\n| --- | --- |\n| North | 1\\|2 |');
    expect(parsed.blocks.map((b) => b.text).join('\n')).not.toMatch(/alert|base64|p\{\}/);
    roundTrip(parsed);
  });

  it('uses Readability for article pages with boilerplate', () => {
    const para = (i: number) => `<p>This is paragraph ${i} of a long article about storage engines, durability and the trade-offs of write-ahead logging in embedded databases.</p>`;
    const html = `<html><head><title>Storage engines - Blog</title></head><body><header><nav>${Array.from({ length: 30 }, (_, i) => `<a href="/n${i}">Nav ${i}</a>`).join(' ')}</nav></header><article><h1>Storage engines</h1>${Array.from({ length: 12 }, (_, i) => para(i)).join('')}</article><footer>Copyright footer links</footer></body></html>`;
    const out = extractHtml(html);
    expect(out.usedReadability).toBe(true);
    expect(out.markdown).toContain('paragraph 11 of a long article');
    expect(out.markdown).not.toContain('Nav 7');
  });
});

describe('docx', () => {
  it('keeps headings, lists and tables from mammoth HTML (golden)', async () => {
    const bytes = await makeDocx([
      { style: 'Title', text: 'Supplier Policy' },
      { style: 'Heading1', text: 'Scope' },
      { text: ' applies to all vendors.', bold: 'This policy' },
      { list: ['Vendors must register', 'Invoices within 30 days'] },
      { style: 'Heading2', text: 'Rates' },
      { table: [['Tier', 'Rate'], ['Gold', '5%'], ['Silver', '3%']] },
    ]);
    expect(detectFormat(bytes, 'policy.docx')).toMatchObject({ ok: true, format: 'docx' });
    const parsed = await run(parseDocx, bytes, 'policy.docx');
    expect(parsed.title).toBe('Supplier Policy');
    expect(summary(parsed.blocks)).toEqual([
      'heading1: # Supplier Policy',
      'heading1: # Scope',
      'paragraph: **This policy** applies to all vendors.',
      'list: -   Vendors must register',
      'heading2: ## Rates',
      'table: | Tier | Rate |',
    ]);
    expect(parsed.blocks[5].text).toBe('| Tier | Rate |\n| --- | --- |\n| Gold | 5% |\n| Silver | 3% |');
    const canon = roundTrip(parsed);
    expect(canon.blocks[5].headingPath).toEqual(['Scope', 'Rates']);
  });
});

describe('pptx', () => {
  it('reads slides in presentation order with titles, bodies in reading order, tables and notes (golden)', async () => {
    const bytes = await makePptx([
      { title: 'Roadmap 2026', bodies: [['Ship KB agent', 'Add OCR'], ['Second box']], notes: 'Mention the OCR licence.' },
      { title: 'Numbers', table: [['Metric', 'Value'], ['Docs', '500']] },
    ]);
    expect(detectFormat(bytes, 'deck.pptx')).toMatchObject({ ok: true, format: 'pptx' });
    const parsed = await run(parsePptx, bytes, 'deck.pptx');
    expect(parsed.title).toBe('Roadmap 2026');
    expect(parsed.pages).toBe(2);
    expect(parsed.blocks.map((b) => [b.slide, b.kind, b.text])).toEqual([
      [1, 'heading', '# Roadmap 2026'],
      [1, 'list', '- Ship KB agent\n- Add OCR'],
      [1, 'paragraph', 'Second box'],
      [1, 'note', 'Mention the OCR licence.'],
      [2, 'heading', '# Numbers'],
      [2, 'table', '| Metric | Value |\n| --- | --- |\n| Docs | 500 |'],
    ]);
    roundTrip(parsed);
  });

  it('orders positioned shapes top-to-bottom, left-to-right', () => {
    const shapes = [
      { order: 0, x: 5_000_000, y: 1_000_000, paras: [{ lvl: 0, text: 'right' }] },
      { order: 1, x: 100, y: 1_010_000, paras: [{ lvl: 0, text: 'left' }] },
      { order: 2, x: 100, y: 3_000_000, paras: [{ lvl: 0, text: 'below' }] },
      { order: 3, ph: 'title', paras: [{ lvl: 0, text: 'T' }] },
    ];
    expect(orderShapes(shapes).map((s) => s.paras![0].text)).toEqual(['T', 'left', 'right', 'below']);
  });
});

describe('spreadsheets', () => {
  it('xlsx: sheet headings and ≤50-row tables with the header repeated and A1 ranges (golden)', async () => {
    const rows: (string | number | null)[][] = [['Name', 'Qty', null, 'Note']];
    for (let i = 1; i <= 60; i++) rows.push([`item ${i}`, i, null, i === 3 ? 'a|b' : null]);
    const bytes = await makeXlsx([
      { name: 'Stock', rows },
      { name: 'Empty', rows: [] },
      { name: 'Small', rows: [[null, 'x', 'y'], [null, 1, 2]] },
    ]);
    expect(detectFormat(bytes, 'stock.xlsx')).toMatchObject({ ok: true, format: 'xlsx' });
    const parsed = await run(parseXlsx, bytes, 'stock.xlsx');
    expect(parsed.blocks.map((b) => [b.kind, b.sheet, b.range ?? null])).toEqual([
      ['heading', 'Stock', null],
      ['table', 'Stock', 'A2:D51'],
      ['table', 'Stock', 'A52:D61'],
      ['heading', 'Small', null],
      ['table', 'Small', 'B2:C2'],
    ]);
    const second = parsed.blocks[2].text.split('\n');
    expect(second[0]).toBe('| Name | Qty |  | Note |');
    expect(second).toHaveLength(12);
    expect(parsed.blocks[1].text).toContain('| item 3 | 3 |  | a\\|b |');
    expect(parsed.blocks[4].text).toBe('| x | y |\n| --- | --- |\n| 1 | 2 |');
    roundTrip(parsed);
  });

  it('xlsx helpers: columns, date formats, serial dates', () => {
    expect([0, 25, 26, 701, 702].map(colName)).toEqual(['A', 'Z', 'AA', 'ZZ', 'AAA']);
    expect(colIndex('AB12')).toBe(27);
    expect(isDateFormat(14)).toBe(true);
    expect(isDateFormat(164, 'yyyy-mm-dd')).toBe(true);
    expect(isDateFormat(165, '0.00%')).toBe(false);
    expect(isDateFormat(166, '"Total:" #,##0')).toBe(false);
    expect(excelDate(45658)).toBe('2025-01-01');
    expect(excelDate(45658.5)).toBe('2025-01-01 12:00');
    expect(excelDate(0.25)).toBe('06:00');
  });

  it('csv and tsv via papaparse, keeping spreadsheet row numbers', async () => {
    const csv = 'city,pop\n"Paris, FR",2100000\n\nBerlin,3600000\n';
    const parsed = await run(parseCsv, enc(csv), 'cities.csv');
    expect(parsed.blocks).toEqual([{ kind: 'table', text: '| city | pop |\n| --- | --- |\n| Paris, FR | 2100000 |\n| Berlin | 3600000 |', sheet: 'cities.csv', range: 'A2:B4' }]);
    const tsv = await run(parseCsv, enc('a\tb\n1\t2'), 'x.tsv');
    expect(tsv.blocks[0].text).toContain('| 1 | 2 |');
    expect(rowsToBlocks('s', [])).toEqual([]);
  });
});

describe('pdf (pdf.js text layer)', () => {
  it('builds headings by font size, paragraphs, bboxes in top-left points and a title (golden)', async () => {
    const bytes = makeReportPdf(2, { paragraphsPerPage: 2 });
    expect(detectFormat(bytes, 'r.pdf')).toMatchObject({ ok: true, format: 'pdf' });
    const parsed = (await run(parsePdf, bytes, 'report.pdf')) as ParsedPdf;
    expect(parsed.pages).toBe(2);
    expect(parsed.title).toBe('Annual Report 2025');
    expect(parsed.pageSizes).toEqual([{ w: 612, h: 792 }, { w: 612, h: 792 }]);
    expect(parsed.pageInfo.map((p) => p.route)).toEqual(['text', 'text']);
    expect(summary(parsed.blocks)).toEqual([
      'heading1: # Annual Report 2025',
      'heading2: ## Section 1: Operations review',
      'paragraph: Paragraph 1 on page 1 describes revenue of 100 thousand dollars and the supply chain results for region A.',
      'paragraph: Paragraph 2 on page 1 describes revenue of 101 thousand dollars and the supply chain results for region B.',
      'heading2: ## Section 2: Operations review',
      'paragraph: Paragraph 1 on page 2 describes revenue of 200 thousand dollars and the supply chain results for region A.',
      'paragraph: Paragraph 2 on page 2 describes revenue of 201 thousand dollars and the supply chain results for region B.',
    ]);
    // Title at baseline 72pt from the top, 24pt Helvetica (ascent .718, descent -.207).
    const [x0, y0, x1, y1] = parsed.blocks[0].bbox!;
    expect(x0).toBeCloseTo(72, 1);
    expect(y0).toBeCloseTo(72 - 0.718 * 24, 1);
    expect(y1).toBeCloseTo(72 + 0.207 * 24, 1);
    expect(x1).toBeGreaterThan(250);
    // Two-line paragraph box spans both lines (baselines 140 and 154 on page 1).
    const p1 = parsed.blocks[2].bbox!;
    expect(p1[1]).toBeCloseTo(140 - 0.718 * 11, 1);
    expect(p1[3]).toBeCloseTo(154 + 0.207 * 11, 1);
    expect(parsed.blocks.map((b) => b.page)).toEqual([1, 1, 1, 1, 2, 2, 2]);
    const canon = roundTrip(parsed);
    expect(canon.blocks[6].headingPath).toEqual(['Annual Report 2025', 'Section 2: Operations review']);
  });

  it('routes a blank page to skip and keeps bullet lists', async () => {
    const bytes = makePdf([
      {
        texts: [
          { text: 'Checklist', x: 72, top: 80, size: 20 },
          { text: '• First item to check before release', x: 72, top: 110, size: 11 },
          { text: '• Second item, wrapping onto', x: 72, top: 124, size: 11 },
          { text: 'a continuation line', x: 84, top: 138, size: 11 },
          { text: 'A closing paragraph that is long enough to count as body text for the heading heuristic.', x: 72, top: 170, size: 11 },
        ],
      },
      {},
    ]);
    const parsed = (await run(parsePdf, bytes, 'c.pdf')) as ParsedPdf;
    expect(parsed.pageInfo.map((p) => [p.route, p.reasons])).toEqual([
      ['text', []],
      ['skip', ['no-text']],
    ]);
    expect(summary(parsed.blocks)).toEqual(['heading1: # Checklist', 'list: - First item to check before release', 'paragraph: A closing paragraph that is long enough to count as body text for the heading heuristic.']);
    expect(parsed.blocks[1].text).toBe('- First item to check before release\n- Second item, wrapping onto a continuation line');
  });

  it('rejects broken PDFs with a readable error', async () => {
    await expect(run(parsePdf, enc('%PDF-1.4 garbage'), 'bad.pdf')).rejects.toThrow(/could not be read/);
  });
});

describe('layout and G14 routing', () => {
  const r = (text: string, x0: number, baseline: number, size = 10, eol = false): Run => ({ text, x0, x1: x0 + text.length * size * 0.5, y0: baseline - size * 0.8, y1: baseline + size * 0.2, baseline, size, eol });

  it('joins runs into lines with spaces only at gaps and keeps hyphenated words', () => {
    const lines = runsToLines([r('Hel', 10, 100), { ...r('lo', 25, 100) }, r('world', 45, 100, 10, true), r('well-', 10, 112), r('known', 10, 124)]);
    expect(lines.map((l) => l.text)).toEqual(['Hello world', 'well-', 'known']);
    const blocks = linesToBlocks(lines);
    expect(blocks.map((b) => b.text)).toEqual(['Hello world well-known']);
  });

  it('assigns heading levels by size rank', () => {
    const blocks = linesToBlocks(runsToLines([r('Big', 10, 50, 24), r('Body text that is long enough to dominate the body size.', 10, 100), r('Mid', 10, 150, 16), r('More body text that is also long.', 10, 200)]));
    assignHeadings(blocks);
    expect(blocks.map((b) => b.text)).toEqual(['# Big', 'Body text that is long enough to dominate the body size.', '## Mid', 'More body text that is also long.']);
  });

  it('applies the G14 thresholds', () => {
    const base = { textChars: 500, badChars: 0, imageCoverage: 0, largestImage: 0, pathOps: 0 };
    expect(routePage(base).route).toBe('text');
    expect(routePage({ ...base, badChars: 60 })).toEqual({ route: 'ocr', reasons: ['garbled'] });
    expect(routePage({ ...base, textChars: 10, largestImage: 0.95, imageCoverage: 0.95 })).toEqual({ route: 'ocr', reasons: ['sparse-text'] });
    expect(routePage({ ...base, textChars: 0, largestImage: 1, imageCoverage: 1 }).reasons).toEqual(['scanned']);
    expect(routePage({ ...base, textChars: 0, imageCoverage: 0.1, largestImage: 0.1 }).reasons).toEqual(['embedded-images']);
    expect(routePage({ ...base, textChars: 0, pathOps: 500 }).reasons).toEqual(['vector-text']);
    expect(routePage({ ...base, textChars: 0 }).route).toBe('skip');
    expect(routePage({ ...base, textChars: 20 }).route).toBe('text');
    expect(routePage({ ...base, textChars: 0, largestImage: 1, imageCoverage: 1 }, 'off')).toEqual({ route: 'skip', reasons: ['scanned', 'ocr-off'] });
    expect(routePage(base, 'force').route).toBe('ocr');
    expect(countBadChars('ab�c')).toBe(2);
  });
});

describe('router', () => {
  it('detects formats from magic bytes before names', () => {
    expect(detectFormat(enc('%PDF-1.7 ...'), 'x.txt')).toMatchObject({ ok: true, format: 'pdf' });
    expect(detectFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]), 'scan')).toMatchObject({ ok: true, format: 'image', mime: 'image/png' });
    expect(detectFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'a.jpg')).toMatchObject({ format: 'image', mime: 'image/jpeg' });
    expect(detectFormat(enc('# hi'), 'README.md')).toMatchObject({ format: 'markdown' });
    expect(detectFormat(enc('<!DOCTYPE html><p>x'), 'saved')).toMatchObject({ format: 'html' });
    expect(detectFormat(enc('<p>x</p>'), 'a.htm')).toMatchObject({ format: 'html' });
    expect(detectFormat(enc('a,b\n1,2'), 'a.csv')).toMatchObject({ format: 'csv' });
    expect(detectFormat(enc('const x = 1;'), 'a.ts')).toMatchObject({ format: 'text' });
  });

  it('rejects binaries, archives, media, old Office and fake extensions with reasons', () => {
    const bad = (bytes: Uint8Array, name: string) => {
      const d = detectFormat(bytes, name);
      expect(d.ok).toBe(false);
      return d.ok ? '' : d.reason;
    };
    expect(bad(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2]), 'tool')).toMatch(/binary/);
    expect(bad(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]), 'a.zip')).toMatch(/Archives/);
    expect(bad(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1]), 'a.doc')).toMatch(/Old Office/);
    expect(bad(enc('ID3....'), 'song.mp3')).toMatch(/Audio and video/);
    expect(bad(enc('not a pdf'), 'fake.pdf')).toMatch(/valid \.pdf/);
    expect(bad(enc('x'), 'photo.heic')).toMatch(/heic images/);
    expect(bad(new Uint8Array(0), 'empty.txt')).toMatch(/empty/);
  });
});
