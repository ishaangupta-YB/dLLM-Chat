// HTML → Markdown → blocks. Used for saved web pages (with Readability to
// drop navigation and boilerplate) and for DOCX (mammoth's HTML). Workers
// have no DOMParser, so HTML is parsed with linkedom (its self-contained
// `worker` build, which has no optional native `canvas` dependency) and the
// DOM node is handed to turndown, which then never needs a parser of its own.
import TurndownService from 'turndown';
import { parseHTML } from 'linkedom/worker';
import { Readability } from '@mozilla/readability';
import type { ParsedDoc, Parser } from '../contracts';
import { decodeText, firstHeading, markdownToBlocks } from './markdown';

type DomNode = TurndownService.Node;

const cellText = (cell: Element) => (cell.textContent ?? '').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');

/** Rows of a table as plain cell strings (first row is the header when it has <th> or a <thead>). */
export function tableRows(table: Element): string[][] {
  const rows: string[][] = [];
  for (const tr of Array.from(table.querySelectorAll('tr'))) {
    // Skip rows of nested tables; they are rendered inside their own cell text.
    if (tr.closest('table') !== table) continue;
    const cells = Array.from(tr.children).filter((c) => c.tagName === 'TD' || c.tagName === 'TH');
    if (cells.length) rows.push(cells.map(cellText));
  }
  return rows;
}

/** Markdown table; ragged rows are padded. */
export function markdownTable(rows: string[][]): string {
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(width - r.length).fill('')];
  const line = (r: string[]) => `| ${pad(r).join(' | ')} |`;
  return [line(rows[0]), `| ${Array(width).fill('---').join(' | ')} |`, ...rows.slice(1).map(line)].join('\n');
}

let service: TurndownService | null = null;

function turndown(): TurndownService {
  if (service) return service;
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '_',
    strongDelimiter: '**',
  });
  // Canon text is for reading and quoting, not for round-tripping Markdown:
  // escaping would put backslashes into quotes ("2025\." for "2025.").
  td.escape = (s: string) => s;
  td.remove(['script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed', 'canvas', 'svg', 'head', 'button', 'select', 'input', 'form'] as TurndownService.Filter);
  td.addRule('table', {
    filter: 'table',
    replacement: (_content, node) => `\n\n${markdownTable(tableRows(node as unknown as Element))}\n\n`,
  });
  td.addRule('image', {
    // Images carry no text (mammoth would inline them as huge data: URIs); keep alt text only.
    filter: 'img',
    replacement: (_content, node) => {
      const alt = ((node as unknown as Element).getAttribute('alt') ?? '').trim();
      return alt ? `[${alt}]` : '';
    },
  });
  td.addRule('localLink', {
    // Keep http(s)/mailto links; drop anchors and relative links to their text (TOC entries, internal refs).
    filter: (node) => node.nodeName === 'A' && !/^(https?:|mailto:)/i.test((node as unknown as Element).getAttribute('href') ?? ''),
    replacement: (content) => content,
  });
  service = td;
  return td;
}

export function parseHtmlDocument(html: string): Document {
  return parseHTML(html).document as unknown as Document;
}

/** Convert an HTML element (or fragment string) to Markdown. */
export function htmlToMarkdown(input: string | Element): string {
  const node = typeof input === 'string' ? parseHtmlDocument(`<!doctype html><html><body>${input}</body></html>`).body : input;
  return turndown().turndown(node as unknown as DomNode);
}

const visibleText = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

export interface HtmlContent {
  title?: string;
  markdown: string;
  usedReadability: boolean;
}

/**
 * Main content of a page as Markdown. Readability's article is used when it
 * keeps most of the page's text (or a substantial article); otherwise the
 * whole body, so plain documents (exports, docs pages) lose nothing.
 */
export function extractHtml(html: string): HtmlContent {
  const doc = parseHtmlDocument(html);
  const docTitle = visibleText(doc.querySelector('title')) || undefined;
  const bodyLen = visibleText(doc.body).length;
  let article: { title?: string | null; content?: string | null; textContent?: string | null } | null = null;
  try {
    // Readability mutates the document it reads (so it gets its own copy) and
    // demotes <h1> to <h2>; tag h1s so their level can be restored.
    const copy = parseHtmlDocument(html);
    for (const h of Array.from(copy.querySelectorAll('h1'))) h.setAttribute('data-kb-h1', '');
    article = new Readability(copy, { charThreshold: 200, keepClasses: false }).parse();
  } catch {
    article = null;
  }
  const articleLen = (article?.textContent ?? '').replace(/\s+/g, ' ').trim().length;
  if (article?.content && articleLen > 0 && (articleLen >= bodyLen * 0.5 || articleLen >= 1500)) {
    const articleDoc = parseHtmlDocument(`<!doctype html><html><body>${article.content}</body></html>`);
    for (const h of Array.from(articleDoc.querySelectorAll('[data-kb-h1]'))) {
      const h1 = articleDoc.createElement('h1');
      h1.innerHTML = h.innerHTML;
      h.replaceWith(h1);
    }
    const body = articleDoc.body;
    return { title: article.title?.trim() || docTitle, markdown: htmlToMarkdown(body as unknown as Element), usedReadability: true };
  }
  return { title: docTitle, markdown: doc.body ? htmlToMarkdown(doc.body as unknown as Element) : '', usedReadability: false };
}

export const parseHtml: Parser = async (bytes) => {
  const { title, markdown } = extractHtml(decodeText(bytes));
  const blocks = markdownToBlocks(markdown);
  return { blocks, title: title || firstHeading(blocks) } satisfies ParsedDoc;
};
