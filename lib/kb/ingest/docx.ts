// DOCX → blocks via mammoth.convertToHtml (keeps headings, lists and tables,
// unlike extractRawText) → Markdown (turndown) → blocks. Locator: heading
// path and block index (DOCX has no stable pages).
import type { ParsedDoc, Parser } from '../contracts';
import { htmlToMarkdown, parseHtmlDocument } from './html';
import { firstHeading, markdownToBlocks } from './markdown';

type Mammoth = typeof import('mammoth');

async function loadMammoth(): Promise<Mammoth> {
  // CommonJS module: the namespace may expose it directly or under default.
  const mod = (await import('mammoth')) as unknown as Partial<Mammoth> & { default?: Mammoth };
  return (typeof mod.convertToHtml === 'function' ? mod : mod.default) as Mammoth;
}

const STYLE_MAP = [
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Subtitle'] => h2:fresh",
  "p[style-name='Quote'] => blockquote:fresh",
  "p[style-name='Intense Quote'] => blockquote:fresh",
];

export const parseDocx: Parser = async (bytes) => {
  const mammoth = await loadMammoth();
  const { value: html, messages } = await mammoth.convertToHtml(
    // The browser build reads `arrayBuffer`, the Node build (tests) `buffer`.
    (typeof Buffer !== 'undefined' ? { buffer: Buffer.from(bytes) } : { arrayBuffer: bytes.slice().buffer as ArrayBuffer }) as { arrayBuffer: ArrayBuffer },
    {
      styleMap: STYLE_MAP,
      // Images carry no text; skip encoding them as data: URIs.
      convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
    },
  );
  const body = parseHtmlDocument(`<!doctype html><html><body>${html}</body></html>`).body;
  const blocks = markdownToBlocks(htmlToMarkdown(body as unknown as Element));
  const warnings = messages.filter((m) => m.type === 'error').map((m) => `docx: ${m.message}`);
  return { blocks, title: firstHeading(blocks), ...(warnings.length ? { warnings } : {}) } satisfies ParsedDoc;
};
