// OCR through LiteParse WASM + OCRia-nano-1 (owner decision 2026-12-05: the
// model licence is cleared). Everything here is lazy: the 23 MB WASM module
// and the model files are fetched only when a page or image actually needs
// OCR, and only once per worker. Importing this module loads nothing, so
// Node tests can import it freely.
//
// Loading:
//   WASM    browser: the package's own `init()`, whose
//           `new URL('liteparse_wasm_bg.wasm', import.meta.url)` webpack and
//           Turbopack emit as an asset; Node: the bytes from node_modules.
//   models  `OcriaNano.fromUrl({ baseUrl, scripts, layout, verify: true })`;
//           baseUrl = NEXT_PUBLIC_KB_MODEL_BASE (self-hosted copy of the
//           OCRia-nano-1 repo files) or the library default (Hugging Face).
//           Files are sha256-checked against the release pins.
//
// Failure policy: any load or recognition failure becomes an OcrUnavailable
// error that callers turn into "page skipped with a warning"; ingestion never
// crashes because of OCR. A failed load is retried on the next document.
import type { LayoutBlock as LpBlock, LayoutCell, OcriaNano, ParsedPage } from '@llamaindex/liteparse-wasm';
import type { BlockInput } from '../types';
import { markdownTable } from './html';
import { assignHeadings, layoutToBlockInput, linesToBlocks, runsToLines, toBBox, type Run } from './layout';

type LiteParseModule = typeof import('@llamaindex/liteparse-wasm');
type Script = 'latin' | 'cjk' | 'rtl' | 'world';

export interface OcrConfig {
  /** Where the OCRia-nano-1 files are (`<baseUrl>/<file>`). Undefined = library default (Hugging Face). */
  baseUrl?: string;
  /** Recognizers to download; Latin is always included. */
  scripts: Script[];
  /** Download LayoutNet (17 MB) for learned tables/layout. */
  layout: boolean;
  /** Render DPI for OCR (the models are tuned for 250). */
  dpi: number;
  /** Pages per LiteParse call (bounds WASM memory). */
  batchPages: number;
  /** Override the WASM source (bytes, URL or compiled module). */
  wasm?: BufferSource | URL | WebAssembly.Module;
  /** Override model loading (tests: OcriaNano.load from cached bytes). */
  loadModels?: (lp: LiteParseModule) => Promise<OcriaNano>;
}

export const OCR_ENGINE_NAME = 'ocria-nano-1';
export const MAX_OCR_BATCH = 25;

function envList(v: string | undefined): Script[] | undefined {
  const items = v
    ?.split(',')
    .map((s) => s.trim())
    .filter((s): s is Script => ['latin', 'cjk', 'rtl', 'world'].includes(s));
  return items?.length ? items : undefined;
}

/**
 * Defaults, overridable with NEXT_PUBLIC_KB_OCR_BASE (folder holding the OCRia
 * files), else NEXT_PUBLIC_KB_MODEL_BASE + '/llamaindex/OCRia-nano-1' (the
 * shared convention: MODEL_BASE is a root with one folder per Hugging Face repo
 * id, as the embedders use it), NEXT_PUBLIC_KB_OCR_SCRIPTS (comma list),
 * NEXT_PUBLIC_KB_OCR_LAYOUT (0/1).
 */
/** Hugging Face repo id of the OCR model; the folder name under NEXT_PUBLIC_KB_MODEL_BASE. */
export const OCRIA_REPO = 'llamaindex/OCRia-nano-1';

export function ocrConfigFromEnv(): OcrConfig {
  // Literal `process.env.NEXT_PUBLIC_*` reads so Next inlines them into worker bundles.
  const ocrBase = typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_KB_OCR_BASE : undefined;
  const modelBase = typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_KB_MODEL_BASE : undefined;
  const base = ocrBase?.trim() ? ocrBase.trim() : modelBase?.trim() ? `${modelBase.trim().replace(/\/+$/, '')}/${OCRIA_REPO}` : undefined;
  const scripts = typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_KB_OCR_SCRIPTS : undefined;
  const layout = typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_KB_OCR_LAYOUT : undefined;
  return {
    baseUrl: base?.trim() ? base.trim().replace(/\/+$/, '') : undefined,
    scripts: envList(scripts) ?? ['latin'],
    layout: layout == null || layout === '' ? true : layout === '1' || layout === 'true',
    dpi: 250,
    batchPages: MAX_OCR_BATCH,
  };
}

let config: OcrConfig = ocrConfigFromEnv();

/** Change OCR settings (call before the first OCR; resets a loaded engine). */
export function configureOcr(patch: Partial<OcrConfig>): void {
  config = { ...config, ...patch, batchPages: Math.max(1, Math.min(MAX_OCR_BATCH, patch.batchPages ?? config.batchPages)) };
  enginePromise = null;
}

export function getOcrConfig(): Readonly<OcrConfig> {
  return config;
}

export class OcrUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OcrUnavailableError';
  }
}

export interface OcrPageResult {
  /** 1-based page number in the source document (1 for images). */
  page: number;
  width: number;
  height: number;
  blocks: BlockInput[];
  /** Mean OCR confidence over recognised characters (0..1), when reported. */
  confidence?: number;
  chars: number;
}

export interface OcrEngine {
  readonly name: string;
  /** OCR the given 1-based pages of a PDF, in batches of ≤25 pages; yields per page. */
  ocrPdfPages(pdf: Uint8Array, pages: number[], signal?: AbortSignal): AsyncGenerator<OcrPageResult>;
  /** OCR an image (PNG, JPEG, TIFF, WebP, BMP, GIF) as a one-page document. */
  ocrImage(bytes: Uint8Array, signal?: AbortSignal): Promise<OcrPageResult>;
}

const isNode = () => typeof process !== 'undefined' && !!process.versions?.node && typeof window === 'undefined' && typeof (globalThis as { importScripts?: unknown }).importScripts !== 'function';

let liteparsePromise: Promise<LiteParseModule> | null = null;

async function loadLiteParse(): Promise<LiteParseModule> {
  liteparsePromise ??= (async () => {
    const mod = await import('@llamaindex/liteparse-wasm');
    if (config.wasm) await mod.default({ module_or_path: config.wasm });
    else if (isNode()) {
      const fs = await import(/* webpackIgnore: true */ 'node:fs/promises');
      const { createRequire } = await import(/* webpackIgnore: true */ 'node:module');
      const file = createRequire(import.meta.url).resolve('@llamaindex/liteparse-wasm/liteparse_wasm_bg.wasm');
      await mod.default({ module_or_path: await fs.readFile(file) });
    } else await mod.default();
    return mod;
  })();
  liteparsePromise.catch(() => {
    liteparsePromise = null;
  });
  return liteparsePromise;
}

let enginePromise: Promise<OcrEngine> | null = null;

/** The OCR engine, loading WASM and models on first use. Rejects with OcrUnavailableError. */
export function getOcrEngine(): Promise<OcrEngine> {
  enginePromise ??= (async () => {
    let lp: LiteParseModule;
    try {
      lp = await loadLiteParse();
    } catch (err) {
      throw new OcrUnavailableError(`OCR runtime failed to load: ${(err as Error)?.message ?? err}`, { cause: err });
    }
    let models: OcriaNano;
    try {
      models = config.loadModels
        ? await config.loadModels(lp)
        : await lp.OcriaNano.fromUrl({ baseUrl: config.baseUrl, scripts: config.scripts, layout: config.layout, verify: true });
    } catch (err) {
      throw new OcrUnavailableError(`OCR models failed to load${config.baseUrl ? ` from ${config.baseUrl}` : ''}: ${(err as Error)?.message ?? err}`, { cause: err });
    }
    return createLiteParseEngine(lp, models, config);
  })();
  enginePromise.catch(() => {
    enginePromise = null;
  });
  return enginePromise;
}

/** For tests: swap in a fake engine (or null to reset to the real one). */
export function setOcrEngineForTests(engine: OcrEngine | null): void {
  enginePromise = engine ? Promise.resolve(engine) : null;
}

function createLiteParseEngine(lp: LiteParseModule, models: OcriaNano, cfg: OcrConfig): OcrEngine {
  const base = { ocrEnabled: true, outputFormat: 'json' as const, extractBlocks: true, quiet: true, continueOnPageError: true };
  return {
    name: OCR_ENGINE_NAME,
    async *ocrPdfPages(pdf, pages, signal) {
      // LiteParse batch sessions cannot target pages, so each batch is one
      // parse() over ≤25 target pages with its parser freed right after.
      for (let i = 0; i < pages.length; i += cfg.batchPages) {
        signal?.throwIfAborted();
        const batch = pages.slice(i, i + cfg.batchPages);
        const parser = lp.LiteParse.withOcriaNano({ ...base, dpi: cfg.dpi, targetPages: batch.join(',') }, models);
        let result;
        try {
          result = await parser.parse(pdf);
        } catch (err) {
          throw new OcrUnavailableError(`OCR failed on pages ${batch.join(', ')}: ${(err as Error)?.message ?? err}`, { cause: err });
        } finally {
          parser.free();
        }
        for (const page of result.pages) if (batch.includes(page.pageNum)) yield mapOcrPage(page, page.pageNum);
      }
    },
    async ocrImage(bytes, signal) {
      signal?.throwIfAborted();
      const parser = lp.LiteParse.withOcriaNano({ ...base }, models);
      try {
        const result = await parser.parse(bytes);
        const page = result.pages[0];
        if (!page) throw new Error('no page');
        return mapOcrPage(page, 1);
      } catch (err) {
        throw new OcrUnavailableError(`OCR failed on the image: ${(err as Error)?.message ?? err}`, { cause: err });
      } finally {
        parser.free();
      }
    },
  };
}

// ---- Mapping LiteParse pages to blocks (pure; unit-tested with recorded output) ----

type PageLike = Pick<ParsedPage, 'pageNum' | 'width' | 'height' | 'textItems'> & { blocks?: LpBlock[] };

const rectBox = (r: { x: number; y: number; width: number; height: number } | undefined) => (r ? toBBox(r.x, r.y, r.x + r.width, r.y + r.height) : undefined);

function unionBox(boxes: (ReturnType<typeof rectBox> | undefined)[]) {
  const bs = boxes.filter((b): b is NonNullable<typeof b> => !!b);
  if (!bs.length) return undefined;
  return toBBox(Math.min(...bs.map((b) => b[0])), Math.min(...bs.map((b) => b[1])), Math.max(...bs.map((b) => b[2])), Math.max(...bs.map((b) => b[3])));
}

const cellText = (c: LayoutCell) => c.text.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');

/** Map one LiteParse page (layout blocks, else text items) to blocks with bboxes in top-left PDF points. */
export function mapOcrPage(page: PageLike, pageNo = page.pageNum): OcrPageResult {
  const items = page.textItems ?? [];
  let weight = 0;
  let confSum = 0;
  let chars = 0;
  for (const it of items) {
    const n = it.text.replace(/\s/g, '').length;
    chars += n;
    if (it.confidence != null) {
      confSum += it.confidence * n;
      weight += n;
    }
  }
  const blocks: BlockInput[] = [];
  const layout = page.blocks ?? [];
  if (layout.length) {
    let list: { lines: string[]; boxes: ReturnType<typeof rectBox>[] } | null = null;
    const flushList = () => {
      if (list?.lines.length) blocks.push({ kind: 'list', text: list.lines.join('\n'), page: pageNo, bbox: unionBox(list.boxes) });
      list = null;
    };
    for (const b of layout) {
      if (b.kind !== 'list_item') flushList();
      const bbox = rectBox(b.bbox);
      switch (b.kind) {
        case 'heading': {
          const level = Math.min(6, Math.max(1, b.level ?? 1));
          if (b.text?.trim()) blocks.push({ kind: 'heading', level, text: `${'#'.repeat(level)} ${b.text.trim()}`, page: pageNo, bbox });
          break;
        }
        case 'paragraph':
          if (b.text?.trim()) blocks.push({ kind: 'paragraph', text: b.text.trim(), page: pageNo, bbox });
          break;
        case 'list_item': {
          list ??= { lines: [], boxes: [] };
          const indent = '  '.repeat(Math.max(0, (b.level ?? 1) - 1));
          const marker = b.ordered ? (b.marker ?? '1.') : '-';
          if (b.text?.trim()) list.lines.push(`${indent}${marker} ${b.text.trim()}`);
          list.boxes.push(bbox);
          break;
        }
        case 'code':
        case 'grid_fallback':
          if (b.lines?.some((l) => l.trim())) blocks.push({ kind: 'code', text: b.lines.join('\n'), page: pageNo, bbox });
          break;
        case 'table': {
          const rows = [...(b.header ? [b.header] : []), ...(b.rows ?? [])].map((r) => r.map(cellText));
          if (rows.some((r) => r.some(Boolean))) blocks.push({ kind: 'table', text: markdownTable(rows), page: pageNo, bbox });
          break;
        }
        default:
          // figure, rule: no text
          break;
      }
    }
    flushList();
  } else if (items.length) {
    // No layout blocks: group the text items ourselves.
    const runs: Run[] = items.map((it) => ({
      text: it.text,
      x0: it.x,
      y0: it.y,
      x1: it.x + it.width,
      y1: it.y + it.height,
      baseline: it.y + it.height * 0.8,
      size: it.fontSize ?? it.height,
      eol: true,
      ...(it.confidence != null ? { conf: it.confidence } : {}),
    }));
    for (const b of assignHeadings(linesToBlocks(runsToLines(runs)))) blocks.push(layoutToBlockInput(b, pageNo));
  }
  return { page: pageNo, width: page.width, height: page.height, blocks, chars, ...(weight ? { confidence: confSum / weight } : {}) };
}
