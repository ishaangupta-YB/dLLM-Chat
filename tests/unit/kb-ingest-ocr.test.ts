import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ParsedPage } from '@llamaindex/liteparse-wasm';
import { buildCanon, locate } from '@/lib/kb/canon';
import { parseImage } from '@/lib/kb/ingest/image';
import { configureOcr, getOcrEngine, mapOcrPage, ocrConfigFromEnv, OcrUnavailableError, setOcrEngineForTests, type OcrEngine, type OcrPageResult } from '@/lib/kb/ingest/ocr';
import { parsePdf, type ParsedPdf, type PdfParseOptions } from '@/lib/kb/ingest/pdf';

const FIX = path.join(__dirname, '..', 'fixtures', 'kb');
const scanned = new Uint8Array(readFileSync(path.join(FIX, 'scanned.pdf')));
const scanPng = new Uint8Array(readFileSync(path.join(FIX, 'scan.png')));
const recorded = JSON.parse(readFileSync(path.join(FIX, 'ocr-page.json'), 'utf8')) as ParsedPage;

function fakeEngine(opts: { fail?: boolean; calls?: number[][] } = {}): OcrEngine {
  return {
    name: 'fake',
    async *ocrPdfPages(_pdf, pages) {
      opts.calls?.push([...pages]);
      if (opts.fail) throw new OcrUnavailableError('OCR models failed to load: offline');
      for (const page of pages) {
        yield { page, width: 612, height: 792, chars: 20, confidence: 0.9, blocks: [{ kind: 'paragraph', text: `OCR text of page ${page}`, page, bbox: [70, 100, 300, 115] }] };
      }
    },
    async ocrImage() {
      if (opts.fail) throw new OcrUnavailableError('OCR models failed to load: offline');
      return { page: 1, width: 1275, height: 1650, chars: 10, confidence: 0.8, blocks: [{ kind: 'paragraph', text: 'Image text', page: 1, bbox: [1, 2, 3, 4] }] };
    },
  };
}

afterEach(() => {
  setOcrEngineForTests(null);
  configureOcr({ loadModels: undefined });
});

describe('OCR mapping (recorded LiteParse + OCRia-nano-1 output)', () => {
  it('maps layout blocks to headings and paragraphs with top-left point bboxes and confidence', () => {
    const res = mapOcrPage(recorded, 1);
    expect(res.blocks.map((b) => [b.kind, b.level ?? null, b.text.slice(0, 40)])).toEqual([
      ['heading', 1, '# Annual Report 2025'],
      ['heading', 2, '## Section 1: Operations review'],
      ['paragraph', null, 'Paragraph 1 on page 1 describes revenue '],
    ]);
    expect(res.blocks.every((b) => b.page === 1)).toBe(true);
    const [x0, y0, x1, y1] = res.blocks[0].bbox!;
    // The scan was rendered from a page whose title sits at x=72pt, baseline 72pt.
    expect(x0).toBeGreaterThan(60);
    expect(x0).toBeLessThan(80);
    expect(y0).toBeGreaterThan(40);
    expect(y1).toBeLessThan(90);
    expect(x1).toBeGreaterThan(x0);
    expect(res.confidence).toBeGreaterThan(0.9);
    expect(res.width).toBe(612);
    const canon = buildCanon('d', res.blocks);
    const at = canon.text.indexOf('revenue of 101');
    expect(locate(canon, { docId: 'd', start: at, end: at + 14 })).toMatchObject({ page: 1, bboxes: [res.blocks[2].bbox] });
  });

  it('falls back to grouping text items when there are no layout blocks', () => {
    const res = mapOcrPage({ ...recorded, blocks: undefined }, 3);
    expect(res.blocks[0]).toMatchObject({ kind: 'heading', text: '# Annual Report 2025', page: 3 });
    expect(res.blocks.map((b) => b.text).join(' ')).toContain('revenue of 102 thousand');
  });

  it('maps tables and list items', () => {
    const res = mapOcrPage({
      pageNum: 2,
      width: 100,
      height: 100,
      textItems: [],
      blocks: [
        { kind: 'list_item', text: 'one', level: 1, bold: false, italic: false, textItemIndices: [], bbox: { x: 1, y: 1, width: 10, height: 2 } },
        { kind: 'list_item', text: 'two', level: 2, bold: false, italic: false, textItemIndices: [], bbox: { x: 1, y: 4, width: 10, height: 2 } },
        { kind: 'table', bold: false, italic: false, textItemIndices: [], header: [{ text: 'A', textItemIndices: [] }], rows: [[{ text: '1|2', textItemIndices: [] }]] },
        { kind: 'figure', bold: false, italic: false, textItemIndices: [] },
      ],
    });
    expect(res.blocks).toEqual([
      { kind: 'list', text: '- one\n  - two', page: 2, bbox: [1, 1, 11, 6] },
      { kind: 'table', text: '| A |\n| --- |\n| 1\\|2 |', page: 2, bbox: undefined },
    ]);
  });

  it('reads its configuration from NEXT_PUBLIC_* variables', () => {
    const env = process.env;
    process.env = { ...env, NEXT_PUBLIC_KB_MODEL_BASE: '/models/', NEXT_PUBLIC_KB_OCR_SCRIPTS: 'latin,cjk,bogus', NEXT_PUBLIC_KB_OCR_LAYOUT: '0' };
    try {
      // MODEL_BASE is a root with one folder per repo id (shared with the embedders).
      expect(ocrConfigFromEnv()).toMatchObject({ baseUrl: '/models/llamaindex/OCRia-nano-1', scripts: ['latin', 'cjk'], layout: false, dpi: 250, batchPages: 25 });
      // OCR_BASE points straight at the folder holding the OCRia files and wins.
      process.env.NEXT_PUBLIC_KB_OCR_BASE = '/ocr/';
      expect(ocrConfigFromEnv().baseUrl).toBe('/ocr');
    } finally {
      process.env = env;
    }
    expect(ocrConfigFromEnv()).toMatchObject({ baseUrl: undefined, scripts: ['latin'], layout: true });
  });
});

describe('PDF page routing with OCR', () => {
  it('sends scanned pages to OCR, keeps the text layer elsewhere and skips blank pages', async () => {
    const calls: number[][] = [];
    setOcrEngineForTests(fakeEngine({ calls }));
    const phases: number[] = [];
    const parsed = (await parsePdf(scanned, 'scanned.pdf', 'application/pdf', { ocr: 'auto', onPhase: (_p, n) => phases.push(n) } as PdfParseOptions)) as ParsedPdf;
    expect(parsed.pageInfo.map((p) => [p.n, p.route, p.reasons])).toEqual([
      [1, 'ocr', ['scanned']],
      [2, 'text', []],
      [3, 'skip', ['no-text']],
      [4, 'ocr', ['scanned']],
    ]);
    expect(calls).toEqual([[1, 4]]);
    expect(phases).toEqual([2]);
    expect(parsed.blocks.map((b) => [b.page, b.text])).toEqual([
      [1, 'OCR text of page 1'],
      [2, '# Appendix: born-digital page'],
      [2, 'This page has a real text layer, so it is read with pdf.js and never sent to OCR.'],
      [4, 'OCR text of page 4'],
    ]);
    expect(parsed.ocr).toEqual({ engine: 'ocria-nano-1', pages: 2, confidenceMean: 0.9 });
    expect(parsed.title).toBe('Scanned report');
    expect(parsed.warnings).toBeUndefined();
  });

  it('degrades to "page skipped with a warning" when OCR is unavailable', async () => {
    setOcrEngineForTests(fakeEngine({ fail: true }));
    const parsed = (await parsePdf(scanned, 'scanned.pdf', 'application/pdf', { ocr: 'auto' })) as ParsedPdf;
    expect(parsed.blocks.map((b) => b.page)).toEqual([2, 2]);
    expect(parsed.ocr).toBeUndefined();
    expect(parsed.pageInfo.filter((p) => p.ocrFailed).map((p) => p.n)).toEqual([1, 4]);
    expect(parsed.warnings).toEqual(['ocr: OCR models failed to load: offline', 'ocr: page 1 skipped (OCR unavailable)', 'ocr: page 4 skipped (OCR unavailable)']);
  });

  it('degrades when the real model download fails (WASM loads, models do not)', async () => {
    configureOcr({ loadModels: async () => Promise.reject(new Error('fetch blocked by CSP')) });
    await expect(getOcrEngine()).rejects.toBeInstanceOf(OcrUnavailableError);
    const parsed = (await parsePdf(scanned, 'scanned.pdf', 'application/pdf', { ocr: 'auto' })) as ParsedPdf;
    expect(parsed.warnings?.[0]).toMatch(/^ocr: OCR models failed to load: fetch blocked by CSP/);
    expect(parsed.blocks).toHaveLength(2);
  });

  it('uses per-page checkpoints and does not OCR a checkpointed page again', async () => {
    const calls: number[][] = [];
    setOcrEngineForTests(fakeEngine({ calls }));
    const saved = new Map<number, OcrPageResult>([[1, { page: 1, width: 612, height: 792, chars: 5, blocks: [{ kind: 'paragraph', text: 'from checkpoint', page: 1 }] }]]);
    const parsed = await parsePdf(scanned, 'scanned.pdf', 'application/pdf', {
      ocr: 'auto',
      checkpoint: { get: async (n) => saved.get(n), put: async (n, r) => void saved.set(n, r) },
    } as PdfParseOptions);
    expect(calls).toEqual([[4]]);
    expect(saved.has(4)).toBe(true);
    expect(parsed.blocks[0].text).toBe('from checkpoint');
  });

  it('ocr: off never loads OCR and warns about scanned pages', async () => {
    setOcrEngineForTests(fakeEngine({ fail: true }));
    const parsed = (await parsePdf(scanned, 'scanned.pdf', 'application/pdf', { ocr: 'off' })) as ParsedPdf;
    expect(parsed.pageInfo.map((p) => p.route)).toEqual(['skip', 'text', 'skip', 'skip']);
    expect(parsed.warnings).toEqual(['pdf: page 1 looks scanned (scanned) but OCR is off', 'pdf: page 4 looks scanned (scanned) but OCR is off']);
  });

  it('images go through OCR and degrade to a warning without it', async () => {
    setOcrEngineForTests(fakeEngine());
    const ok = await parseImage(scanPng, 'scan.png', 'image/png', { ocr: 'auto' });
    expect(ok).toMatchObject({ pages: 1, pageSizes: [{ w: 1275, h: 1650 }], ocr: { engine: 'ocria-nano-1', pages: 1, confidenceMean: 0.8 } });
    expect(ok.blocks[0].text).toBe('Image text');
    setOcrEngineForTests(fakeEngine({ fail: true }));
    const bad = await parseImage(scanPng, 'scan.png', 'image/png', { ocr: 'auto' });
    expect(bad.blocks).toEqual([]);
    expect(bad.warnings?.[0]).toMatch(/OCR models failed to load/);
  });
});

// ---- Real OCR (LiteParse WASM + OCRia-nano-1 in Node) --------------------------
// Model files are cached in node_modules/.cache/kb-ocria; they are downloaded
// from Hugging Face on first run and the suite is skipped when offline.
const MODEL_DIR = path.join(__dirname, '..', '..', 'node_modules', '.cache', 'kb-ocria');
const MODEL_FILES = ['det.onnx', 'det.meta.json', 'router.onnx', 'rec_latin.onnx', 'rec_latin.charset.json'];
const MODEL_BASE = 'https://huggingface.co/llamaindex/OCRia-nano-1/resolve/v1.0.1';

async function ensureModels(): Promise<boolean> {
  if (process.env.KB_OCR_SKIP === '1') return false;
  if (MODEL_FILES.every((f) => existsSync(path.join(MODEL_DIR, f)))) return true;
  try {
    mkdirSync(MODEL_DIR, { recursive: true });
    for (const f of MODEL_FILES) {
      if (existsSync(path.join(MODEL_DIR, f))) continue;
      const res = await fetch(`${MODEL_BASE}/${f}`, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) return false;
      writeFileSync(path.join(MODEL_DIR, f), new Uint8Array(await res.arrayBuffer()));
    }
    return true;
  } catch {
    return false;
  }
}

const haveModels = await ensureModels();

describe.runIf(haveModels)('real OCR with OCRia-nano-1 (Node WASM)', () => {
  const load = () => {
    const read = (f: string) => new Uint8Array(readFileSync(path.join(MODEL_DIR, f)));
    configureOcr({
      layout: false,
      loadModels: async (lp) =>
        lp.OcriaNano.load({ det: read('det.onnx'), detMeta: read('det.meta.json'), router: read('router.onnx'), recLatin: { onnx: read('rec_latin.onnx'), charset: read('rec_latin.charset.json') } }),
    });
  };

  it('OCRs the scanned pages of a PDF and keeps the born-digital page', async () => {
    load();
    const parsed = (await parsePdf(scanned, 'scanned.pdf', 'application/pdf', { ocr: 'auto' })) as ParsedPdf;
    expect(parsed.warnings).toBeUndefined();
    const text = (page: number) => parsed.blocks.filter((b) => b.page === page).map((b) => b.text).join('\n');
    expect(text(1)).toContain('Annual Report 2025');
    expect(text(1)).toContain('describes revenue of 100 thousand dollars');
    expect(text(4)).toContain('Section 2: Operations review');
    expect(text(2)).toContain('never sent to OCR');
    expect(parsed.ocr?.pages).toBe(2);
    expect(parsed.ocr!.confidenceMean).toBeGreaterThan(0.8);
    const title = parsed.blocks.find((b) => b.page === 1 && b.text.includes('Annual Report'))!;
    expect(title.bbox![0]).toBeGreaterThan(60);
    expect(title.bbox![0]).toBeLessThan(80);
  }, 60_000);

  it('OCRs an image', async () => {
    load();
    const parsed = await parseImage(scanPng, 'scan.png', 'image/png', { ocr: 'auto' });
    expect(parsed.blocks.map((b) => b.text).join('\n')).toContain('Section 1: Operations review');
  }, 60_000);
});
