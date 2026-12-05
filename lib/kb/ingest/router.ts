// Picks a parser from magic bytes first, then extension and MIME type
// (reusing the chat attachment classifier), and rejects binaries and
// unsupported formats with a user-facing reason.
import { classifyFile, extensionOf, isProbablyBinary } from '@/lib/attachments/extract';
import type { KbDocRecord, Parser } from '../contracts';
import { parseDocx } from './docx';
import { parseHtml } from './html';
import { parseImage } from './image';
import { parseMarkdown, parseText } from './markdown';
import { parsePdf } from './pdf';
import { parsePptx } from './pptx';
import { parseCsv, parseXlsx } from './sheet';

export type DocFormat = KbDocRecord['format'];

export type FormatDecision = { ok: true; format: DocFormat; mime: string } | { ok: false; reason: string };

const MIME: Record<DocFormat, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  html: 'text/html',
  markdown: 'text/markdown',
  text: 'text/plain',
  image: 'image/*',
};

const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((x, i) => b[at + i] === x);
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, Math.min(b.length, to)));

function sniffImage(b: Uint8Array): string | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(b, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (ascii(b, 0, 4) === 'GIF8') return 'image/gif';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'image/webp';
  if (startsWith(b, [0x49, 0x49, 0x2a, 0x00]) || startsWith(b, [0x4d, 0x4d, 0x00, 0x2a])) return 'image/tiff';
  if (ascii(b, 0, 2) === 'BM' && b.length > 26) return 'image/bmp';
  return null;
}

/** Which OOXML package a ZIP is, from part names in its central directory (end of file) or first entries. */
function sniffOoxml(b: Uint8Array): DocFormat | null {
  const window = 128 * 1024;
  const text = ascii(b, Math.max(0, b.length - window), b.length) + ascii(b, 0, Math.min(b.length, window));
  if (text.includes('word/document.xml')) return 'docx';
  if (text.includes('ppt/presentation.xml')) return 'pptx';
  if (text.includes('xl/workbook.xml')) return 'xlsx';
  return null;
}

const UNSUPPORTED_IMAGES = new Set(['heic', 'heif', 'avif', 'ico', 'svgz', 'jxl']);

/** Decide the format of a file, or why it cannot be ingested. */
export function detectFormat(bytes: Uint8Array, name: string, mime = ''): FormatDecision {
  const ext = extensionOf(name);
  const type = mime.toLowerCase();
  if (!bytes.length) return { ok: false, reason: 'The file is empty.' };
  if (ascii(bytes, 0, 1024).includes('%PDF-')) return { ok: true, format: 'pdf', mime: MIME.pdf };
  const img = sniffImage(bytes);
  if (img) return { ok: true, format: 'image', mime: img };
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    const fmt = sniffOoxml(bytes) ?? (['docx', 'pptx', 'xlsx'].includes(ext) ? (ext as DocFormat) : null);
    if (fmt) return { ok: true, format: fmt, mime: MIME[fmt] };
    if (ext === 'epub' || ext === 'odt' || ext === 'ods' || ext === 'odp') return { ok: false, reason: `.${ext} files aren’t supported yet. Export as PDF or DOCX and try again.` };
    return { ok: false, reason: 'Archives can’t be added to the knowledge base. Unzip them and add the files inside.' };
  }
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0])) {
    return { ok: false, reason: 'Old Office files (.doc, .xls, .ppt) aren’t supported. Save as .docx, .xlsx, .pptx or PDF and try again.' };
  }
  if (UNSUPPORTED_IMAGES.has(ext) || /^image\/(heic|heif|avif|x-icon|vnd\.microsoft\.icon)$/.test(type)) {
    return { ok: false, reason: `.${ext || type.split('/')[1]} images aren’t supported. Convert to PNG or JPEG and try again.` };
  }
  const kind = classifyFile(name, mime);
  if (kind === 'media') return { ok: false, reason: 'Audio and video files can’t be added to the knowledge base.' };
  if (kind === 'archive') return { ok: false, reason: 'Archives can’t be added to the knowledge base. Unzip them and add the files inside.' };
  if (kind === 'binary' || kind === 'office' || kind === 'image' || kind === 'pdf' || kind === 'docx') {
    // Claimed type but the bytes did not match its signature.
    return { ok: false, reason: kind === 'binary' ? 'This looks like a binary file, which can’t be added to the knowledge base.' : `This file doesn’t look like a valid .${ext || kind} file.` };
  }
  if (isProbablyBinary(bytes.subarray(0, 8192)) && !(bytes[0] === 0xff && bytes[1] === 0xfe) && !(bytes[0] === 0xfe && bytes[1] === 0xff)) {
    return { ok: false, reason: 'This looks like a binary file, which can’t be added to the knowledge base.' };
  }
  if (ext === 'csv' || ext === 'tsv' || type === 'text/csv' || type === 'text/tab-separated-values') return { ok: true, format: 'csv', mime: MIME.csv };
  if (['html', 'htm', 'xhtml', 'mhtml'].includes(ext) || type === 'text/html' || type === 'application/xhtml+xml') return { ok: true, format: 'html', mime: MIME.html };
  if (['md', 'markdown', 'mdx', 'mkd'].includes(ext) || type === 'text/markdown') return { ok: true, format: 'markdown', mime: MIME.markdown };
  // Extension-less HTML (saved pages, clipboard dumps).
  if (!ext && /^\s*(<!doctype html|<html[\s>])/i.test(ascii(bytes, 0, 512))) return { ok: true, format: 'html', mime: MIME.html };
  return { ok: true, format: 'text', mime: type.startsWith('text/') ? type : MIME.text };
}

export const PARSERS: Record<DocFormat, Parser> = {
  pdf: parsePdf,
  docx: parseDocx,
  pptx: parsePptx,
  xlsx: parseXlsx,
  csv: parseCsv,
  html: parseHtml,
  markdown: parseMarkdown,
  text: parseText,
  image: parseImage,
};

export function parserFor(format: DocFormat): Parser {
  return PARSERS[format];
}
