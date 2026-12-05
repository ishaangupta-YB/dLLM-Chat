// Images → OCR blocks (one page; bboxes in the image's page space as
// LiteParse sizes it: from DPI metadata, else 150 dpi). EXIF GPS is never
// read or stored: only recognised text leaves this function.
import type { ParsedDoc, Parser } from '../contracts';
import { getOcrEngine, OCR_ENGINE_NAME } from './ocr';

export const parseImage: Parser = async (bytes, _name, _mime, opts) => {
  if (opts.ocr === 'off') return { blocks: [], pages: 1, warnings: ['ocr: images need OCR, which is off'] } satisfies ParsedDoc;
  try {
    const engine = await getOcrEngine();
    const res = await engine.ocrImage(bytes, opts.signal);
    return {
      blocks: res.blocks,
      pages: 1,
      pageSizes: [{ w: res.width, h: res.height }],
      ocr: { engine: OCR_ENGINE_NAME, pages: 1, confidenceMean: res.confidence != null ? Math.round(res.confidence * 1000) / 1000 : 0 },
      ...(res.blocks.length ? {} : { warnings: ['ocr: no text recognised in the image'] }),
    } satisfies ParsedDoc;
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError' || opts.signal?.aborted) throw err;
    return { blocks: [], pages: 1, warnings: [`ocr: ${(err as Error)?.message ?? err}`] } satisfies ParsedDoc;
  }
};
