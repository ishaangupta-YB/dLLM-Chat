// PDF → blocks. Born-digital pages use pdf.js getTextContent (positions match
// the viewer's text layer): runs → lines → paragraphs/lists, headings from
// font size relative to the body size across the document, bboxes in
// top-left PDF points via the page viewport (rotation-aware). Each page is
// routed by G14 rules (route-pages.ts); `ocr` pages go to LiteParse +
// OCRia-nano-1 in batches of ≤25 with per-page checkpoints, and any OCR
// failure keeps the page's text layer (if any) or skips it with a warning.
import type { PageRoute, ParsedDoc, Parser, ParseOptions } from '../contracts';
import type { BlockInput } from '../types';
import { assignHeadings, bodySize, layoutToBlockInput, linesToBlocks, runsToLines, type LayoutBlock, type Run } from './layout';
import { getOcrEngine, OCR_ENGINE_NAME, type OcrPageResult } from './ocr';
import { countBadChars, routePage, type PageSignals } from './route-pages';

type PdfJs = typeof import('pdfjs-dist');

let pdfjsPromise: Promise<PdfJs> | null = null;

/**
 * pdf.js for the current realm. Node (tests, benchmarks): the legacy build,
 * which runs its worker in-process. Browser (ingest worker or main thread):
 * the modern build with a nested module worker, the same entry the chat
 * attachments use (lib/attachments/pdf.worker.ts). Importing pdf.worker.mjs
 * directly here would bind pdf.js to the ingest worker's own message port.
 */
export function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= (async () => {
    if (typeof window === 'undefined' && typeof process !== 'undefined' && process.versions?.node && typeof (globalThis as { importScripts?: unknown }).importScripts !== 'function') {
      return (await import(/* webpackIgnore: true */ 'pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJs;
    }
    const pdfjs = await import('pdfjs-dist');
    if (!pdfjs.GlobalWorkerOptions.workerPort) {
      pdfjs.GlobalWorkerOptions.workerPort = new Worker(new URL('../../attachments/pdf.worker.ts', import.meta.url), { type: 'module', name: 'pdfjs' });
    }
    return pdfjs;
  })();
  pdfjsPromise.catch(() => {
    pdfjsPromise = null;
  });
  return pdfjsPromise;
}

export interface PageInfo {
  n: number;
  w: number;
  h: number;
  route: PageRoute;
  reasons: string[];
  chars: number;
  /** OCR confidence mean (0..1) for OCR pages. */
  confidence?: number;
  /** OCR was wanted but failed or was off; the text layer (if any) was kept. */
  ocrFailed?: boolean;
}

/** ParsedDoc plus per-page routing details (stored in the `meta:<docId>` segment). */
export interface ParsedPdf extends ParsedDoc {
  pageInfo: PageInfo[];
}

/** Per-page OCR checkpoints so a resumed ingest does not OCR the same page twice. */
export interface PageCheckpoint {
  get(page: number): Promise<OcrPageResult | undefined>;
  put(page: number, result: OcrPageResult): Promise<void>;
}

export interface PdfParseOptions extends ParseOptions {
  /** Called when the parser moves into OCR (the pipeline sets status 'ocr'). */
  onPhase?: (phase: 'ocr', pages: number) => void;
  checkpoint?: PageCheckpoint;
  /** Stop after this many pages (default: all). */
  maxPages?: number;
}

interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  fontName: string;
  hasEOL: boolean;
}

type Matrix = [number, number, number, number, number, number];

const mul = (m: number[], n: number[]): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

/** Text items → positioned runs in viewport space (top-left origin, points at scale 1). */
function itemsToRuns(items: PdfTextItem[], viewportTransform: number[], styles: Record<string, { ascent?: number; descent?: number }>): Run[] {
  const runs: Run[] = [];
  for (const it of items) {
    const tx = mul(viewportTransform, it.transform);
    const size = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 1;
    const angle = Math.atan2(tx[1], tx[0]);
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const style = styles[it.fontName] ?? {};
    const ascent = style.ascent && style.ascent > 0 ? style.ascent : 0.8;
    const descent = style.descent && style.descent < 0 ? style.descent : -0.2;
    // it.width is in user-space units; viewport scale is 1.
    const w = it.width;
    const bx = tx[4];
    const by = tx[5];
    // Up vector in a y-down space for text running along (cos, sin).
    const ux = sin;
    const uy = -cos;
    const xs = [bx + ux * ascent * size, bx + ux * descent * size, bx + cos * w + ux * ascent * size, bx + cos * w + ux * descent * size];
    const ys = [by + uy * ascent * size, by + uy * descent * size, by + sin * w + uy * ascent * size, by + sin * w + uy * descent * size];
    runs.push({ text: it.str, x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), baseline: by, size, eol: it.hasEOL });
  }
  return runs;
}

/** Image coverage and path-operator count from the operator list (only for low-text pages). */
async function imageSignals(page: import('pdfjs-dist').PDFPageProxy, OPS: PdfJs['OPS'], area: number): Promise<Pick<PageSignals, 'imageCoverage' | 'largestImage' | 'pathOps'>> {
  const list = await page.getOperatorList();
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Matrix[] = [];
  let covered = 0;
  let largest = 0;
  let pathOps = 0;
  const imageOps = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup].filter((x) => x != null));
  for (let i = 0; i < list.fnArray.length; i++) {
    const fn = list.fnArray[i];
    const args = list.argsArray[i] as unknown[];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.transform) ctm = mul(ctm, args as number[]);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      if (Array.isArray(args?.[0]) && (args[0] as number[]).length === 6) ctm = mul(ctm, args[0] as number[]);
    } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
    else if (imageOps.has(fn)) {
      const a = Math.min(1, Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]) / (area || 1));
      covered += a;
      largest = Math.max(largest, a);
    } else if (fn === OPS.constructPath) pathOps++;
  }
  return { imageCoverage: Math.min(1, covered), largestImage: largest, pathOps };
}

function errorName(err: unknown): string | undefined {
  return (err as { name?: string })?.name;
}

const useless = (t: string | undefined) => !t || /^(untitled|microsoft word - .*|document\d*|\s*)$/i.test(t.trim());

export const parsePdf: Parser = async (bytes, _name, _mime, baseOpts) => {
  const opts = baseOpts as PdfParseOptions;
  const pdfjs = await loadPdfJs();
  // pdf.js transfers (detaches) the buffer it is given; keep the caller's bytes intact for OCR.
  const task = pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: false, disableFontFace: true, verbosity: 0 });
  let doc: import('pdfjs-dist').PDFDocumentProxy;
  try {
    doc = await task.promise;
  } catch (err) {
    void task.destroy();
    if (errorName(err) === 'PasswordException') throw new Error('This PDF is password-protected.');
    throw new Error('This PDF could not be read. It may be damaged.');
  }
  const warnings: string[] = [];
  try {
    const total = Math.min(doc.numPages, opts.maxPages ?? Infinity);
    if (total < doc.numPages) warnings.push(`pdf: only the first ${total} of ${doc.numPages} pages were ingested`);
    const pageInfo: PageInfo[] = [];
    const textBlocks: (LayoutBlock & { level?: number; page: number })[][] = [];
    const ocrPages: number[] = [];
    for (let n = 1; n <= total; n++) {
      opts.signal?.throwIfAborted();
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const items = content.items.filter((i) => 'str' in i) as unknown as PdfTextItem[];
      const runs = itemsToRuns(items, viewport.transform, content.styles as Record<string, { ascent?: number; descent?: number }>);
      const blocks = linesToBlocks(runsToLines(runs)).map((b) => ({ ...b, page: n }));
      const text = items.map((i) => i.str).join('');
      const textChars = text.replace(/\s/g, '').length;
      const signals: PageSignals = { textChars, badChars: countBadChars(text), imageCoverage: 0, largestImage: 0, pathOps: 0 };
      if (textChars < 50 || opts.ocr === 'force') Object.assign(signals, await imageSignals(page, pdfjs.OPS, viewport.width * viewport.height));
      const { route, reasons } = routePage(signals, opts.ocr ?? 'auto');
      pageInfo.push({ n, w: Math.round(viewport.width * 100) / 100, h: Math.round(viewport.height * 100) / 100, route, reasons, chars: textChars });
      textBlocks.push(route === 'skip' ? [] : blocks);
      if (route === 'ocr') ocrPages.push(n);
      if (reasons.includes('ocr-off')) warnings.push(`pdf: page ${n} looks scanned (${reasons[0]}) but OCR is off`);
      page.cleanup();
      opts.onProgress?.(n, total, `page ${n}/${total}`);
    }

    // Headings by size rank across the whole document's text layer.
    const flat = textBlocks.flat();
    assignHeadings(flat, bodySize(flat));

    const ocrResults = new Map<number, OcrPageResult>();
    let ocrConfSum = 0;
    let ocrConfN = 0;
    if (ocrPages.length) {
      opts.onPhase?.('ocr', ocrPages.length);
      let done = 0;
      const todo: number[] = [];
      for (const n of ocrPages) {
        const cached = await opts.checkpoint?.get(n);
        if (cached) {
          ocrResults.set(n, cached);
          done++;
        } else todo.push(n);
      }
      opts.onProgress?.(done, ocrPages.length, 'ocr');
      if (todo.length) {
        try {
          const engine = await getOcrEngine();
          for await (const res of engine.ocrPdfPages(bytes, todo, opts.signal)) {
            ocrResults.set(res.page, res);
            await opts.checkpoint?.put(res.page, res);
            opts.onProgress?.(++done, ocrPages.length, `ocr page ${res.page}`);
          }
        } catch (err) {
          if (errorName(err) === 'AbortError' || opts.signal?.aborted) throw err;
          warnings.push(`ocr: ${(err as Error)?.message ?? err}`);
        }
      }
      for (const n of ocrPages) {
        const info = pageInfo[n - 1];
        const res = ocrResults.get(n);
        if (res && res.blocks.length) {
          if (res.confidence != null) {
            info.confidence = Math.round(res.confidence * 1000) / 1000;
            ocrConfSum += res.confidence;
            ocrConfN++;
          }
          info.chars = res.chars;
        } else {
          info.ocrFailed = true;
          if (!res) warnings.push(textBlocks[n - 1].length ? `ocr: page ${n} kept its sparse text layer (OCR unavailable)` : `ocr: page ${n} skipped (OCR unavailable)`);
          else if (!res.blocks.length) warnings.push(`ocr: page ${n} has no recognisable text`);
        }
      }
    }

    const blocks: BlockInput[] = [];
    for (let n = 1; n <= total; n++) {
      const ocr = ocrResults.get(n);
      if (ocr && ocr.blocks.length) blocks.push(...ocr.blocks);
      else for (const b of textBlocks[n - 1]) blocks.push(layoutToBlockInput(b, n));
    }

    let title: string | undefined;
    try {
      const meta = await doc.getMetadata();
      const t = (meta.info as { Title?: unknown })?.Title;
      if (typeof t === 'string' && !useless(t)) title = t.trim();
    } catch {
      // metadata is optional
    }
    title ??= blocks.find((b) => b.kind === 'heading')?.text.replace(/^#{1,6}\s+/, '');

    const ocrUsed = [...ocrResults.values()].filter((r) => r.blocks.length).length;
    return {
      blocks,
      pages: doc.numPages,
      title,
      pageSizes: pageInfo.map((p) => ({ w: p.w, h: p.h })),
      pageInfo,
      ...(ocrUsed ? { ocr: { engine: OCR_ENGINE_NAME, pages: ocrUsed, confidenceMean: ocrConfN ? Math.round((ocrConfSum / ocrConfN) * 1000) / 1000 : 0 } } : {}),
      ...(warnings.length ? { warnings } : {}),
    } satisfies ParsedPdf;
  } finally {
    await task.destroy().catch(() => {});
  }
};
