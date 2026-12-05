// Regenerates the binary KB ingestion fixtures in tests/fixtures/kb/:
//   scanned.pdf     4 pages: scan of a report page, born-digital text, blank, scan of a second page
//   scan.png        one scanned page as an image (image OCR)
//   ocr-page.json   LiteParse + OCRia-nano-1 output for scanned.pdf page 1 (recorded, for mapping tests)
// Run: node_modules/.bin/jiti scripts/kb-make-fixtures.ts   (needs network for the OCR models)
// Pages are rendered by LiteParse (PDFium) from generated born-digital PDFs and
// re-encoded as grayscale JPEG/PNG with sharp.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import init, { LiteParse, OcriaNano } from '@llamaindex/liteparse-wasm';
import { makePdf, makeReportPdf, type PdfPage } from '../tests/fixtures/kb/builders';

const OUT = path.join(__dirname, '..', 'tests', 'fixtures', 'kb');
const DPI = 150;

async function render(pdf: Uint8Array, page: number): Promise<Uint8Array> {
  const lp = new LiteParse({ extractScreenshots: true, dpi: DPI, targetPages: String(page), quiet: true });
  try {
    const res = await lp.parse(pdf);
    return new Uint8Array(res.screenshots[0].imageBytes);
  } finally {
    lp.free();
  }
}

async function main() {
  await init({ module_or_path: readFileSync(require.resolve('@llamaindex/liteparse-wasm/liteparse_wasm_bg.wasm')) });
  const report = makeReportPdf(2, { paragraphsPerPage: 3 });
  const scans: PdfPage[] = [];
  for (const p of [1, 2]) {
    const png = await render(report, p);
    const jpg = await sharp(png).toColourspace('b-w').jpeg({ quality: 70 }).toBuffer();
    const meta = await sharp(jpg).metadata();
    scans.push({ jpeg: { bytes: new Uint8Array(jpg), width: meta.width!, height: meta.height!, gray: true } });
    if (p === 1) {
      const small = await sharp(png).toColourspace('b-w').png({ compressionLevel: 9, palette: true, colours: 16 }).toBuffer();
      writeFileSync(path.join(OUT, 'scan.png'), small);
    }
  }
  const born: PdfPage = {
    texts: [
      { text: 'Appendix: born-digital page', x: 72, top: 90, size: 16, bold: true },
      { text: 'This page has a real text layer, so it is read with pdf.js and never sent to OCR.', x: 72, top: 120, size: 11 },
    ],
  };
  const scanned = makePdf([scans[0], born, {}, scans[1]], { title: 'Scanned report' });
  writeFileSync(path.join(OUT, 'scanned.pdf'), scanned);

  const ocria = await OcriaNano.fromUrl({ scripts: ['latin'], layout: false });
  const lp = LiteParse.withOcriaNano({ ocrEnabled: true, outputFormat: 'json', extractBlocks: true, dpi: 250, targetPages: '1', quiet: true }, ocria);
  const res = await lp.parse(scanned);
  const page = res.pages[0];
  writeFileSync(path.join(OUT, 'ocr-page.json'), `${JSON.stringify({ pageNum: page.pageNum, width: page.width, height: page.height, textItems: page.textItems, blocks: page.blocks }, null, 1)}\n`);
  console.log('wrote scanned.pdf (%d B), scan.png, ocr-page.json; page 1 blocks:', scanned.length, page.blocks?.map((b) => b.text));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
