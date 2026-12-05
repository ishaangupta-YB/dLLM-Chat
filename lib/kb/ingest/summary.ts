// Title and extractive summary for a document (no model calls): used by
// kb.list() and the G2 scope decision. Summary = first heading (when it is
// not the title) + the first sentences of the first prose block, ≤200 chars.
import type { CanonDoc } from '../types';

export const SUMMARY_MAX = 200;

const label = (text: string) => text.split('\n', 1)[0].replace(/^#{1,6}\s+/, '').replace(/\s+#+\s*$/, '').trim();

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/, '')}…`;
}

/** Document title: parser title, else the first heading, else the file name without extension. */
export function docTitle(canon: CanonDoc, parsedTitle: string | undefined, fileName: string): string {
  const fromParser = parsedTitle?.replace(/\s+/g, ' ').trim();
  if (fromParser) return clip(fromParser, SUMMARY_MAX);
  const h = canon.blocks.find((b) => b.kind === 'heading');
  if (h && label(h.text)) return clip(label(h.text), SUMMARY_MAX);
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  return base.replace(/\.[^.]+$/, '') || base;
}

export function docSummary(canon: CanonDoc, title?: string): string {
  const heading = canon.blocks.find((b) => b.kind === 'heading');
  const head = heading ? label(heading.text) : '';
  const prose =
    canon.blocks.find((b) => (b.kind === 'paragraph' || b.kind === 'quote' || b.kind === 'note') && b.text.replace(/\s+/g, ' ').trim().length >= 40) ??
    canon.blocks.find((b) => b.kind !== 'heading' && b.text.trim());
  let body = '';
  if (prose) {
    const flat = prose.text.replace(/\s+/g, ' ').trim();
    const sentences = flat.match(/[^.!?。！？]+(?:[.!?。！？]+["')\]]?|$)\s*/g) ?? [flat];
    for (const s of sentences) {
      if (body && body.length + s.length > SUMMARY_MAX) break;
      body += s;
    }
    body = body.trim();
  }
  const prefix = head && head !== title && !body.startsWith(head) ? `${head}: ` : '';
  return clip(`${prefix}${body}` || head, SUMMARY_MAX);
}
