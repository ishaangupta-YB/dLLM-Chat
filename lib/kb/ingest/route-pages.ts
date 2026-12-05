// G14: per-page parse route from cheap text-layer signals (report §3, local
// rules only; `ocr` when unsure). Thresholds from the ingestion notes:
//   scanned:  a large image and < 50 chars of text
//   garbled:  > 10% U+FFFD / private-use characters (missing ToUnicode maps)
//   no text:  blank page → skip, unless images or many vector paths (outlined text) → ocr
// `layout` (LiteParse without OCR, for multi-column/table pages) is reserved:
// born-digital pages always use the pdf.js text layer for now.
import type { PageRoute } from '../contracts';

export interface PageSignals {
  /** Non-whitespace characters in the text layer. */
  textChars: number;
  /** Characters that are U+FFFD or in a private-use area. */
  badChars: number;
  /** Fraction of the page covered by raster images (0..1, union approximated by sum, clamped). */
  imageCoverage: number;
  /** Largest single image / page area (0..1). */
  largestImage: number;
  /** Path-construction operators (outlined "vector text" when there is no text layer). */
  pathOps: number;
}

export const MIN_TEXT_CHARS = 50;
export const MAX_BAD_RATIO = 0.1;

export interface RouteDecision {
  route: PageRoute;
  reasons: string[];
}

export function routePage(s: PageSignals, mode: 'auto' | 'off' | 'force' = 'auto'): RouteDecision {
  if (mode === 'force') return { route: 'ocr', reasons: ['forced'] };
  const reasons: string[] = [];
  let route: PageRoute = 'text';
  if (s.textChars > 0 && s.badChars / s.textChars > MAX_BAD_RATIO) {
    route = 'ocr';
    reasons.push('garbled');
  } else if (s.textChars < MIN_TEXT_CHARS) {
    if (s.largestImage >= 0.5 || s.imageCoverage >= 0.5) {
      route = 'ocr';
      reasons.push(s.textChars ? 'sparse-text' : 'scanned');
    } else if (s.textChars === 0) {
      if (s.imageCoverage >= 0.05) {
        route = 'ocr';
        reasons.push('embedded-images');
      } else if (s.pathOps >= 200) {
        route = 'ocr';
        reasons.push('vector-text');
      } else {
        route = 'skip';
        reasons.push('no-text');
      }
    }
  }
  if (route === 'ocr' && mode === 'off') return { route: s.textChars ? 'text' : 'skip', reasons: [...reasons, 'ocr-off'] };
  return { route, reasons };
}

/** Count U+FFFD and private-use characters. */
export function countBadChars(text: string): number {
  let n = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c === 0xfffd || (c >= 0xe000 && c <= 0xf8ff) || (c >= 0xf0000 && c <= 0x10ffff)) n++;
  }
  return n;
}
