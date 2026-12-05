// A small, allocation-light XML reader for OOXML parts (slides, sheets,
// shared strings). Workers have no DOMParser, and a DOM for a 100k-cell
// sheet is wasteful, so parsers walk tokens or a light element tree instead.
// Handles elements, attributes, text, CDATA, comments, processing
// instructions and the five named entities plus numeric references. Not a
// validating parser: malformed input yields best-effort tokens, never throws.

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}
export type XmlNode = XmlElement | string;

export type XmlToken =
  | { t: 'open'; name: string; attrs: Record<string, string>; selfClosing: boolean }
  | { t: 'close'; name: string }
  | { t: 'text'; text: string };

const ENTITY = /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g;
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(ENTITY, (m, dec: string, hex: string, name: string) => {
    if (name) return NAMED[name];
    const cp = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}

const ATTR = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

function parseAttrs(s: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!s) return attrs;
  for (const m of s.matchAll(ATTR)) attrs[m[1]] = decodeEntities(m[3] ?? m[4] ?? '');
  return attrs;
}

/** Stream tokens from an XML string. */
export function* xmlTokens(xml: string): Generator<XmlToken> {
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      if (i < n) yield { t: 'text', text: decodeEntities(xml.slice(i)) };
      return;
    }
    if (lt > i) yield { t: 'text', text: decodeEntities(xml.slice(i, lt)) };
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      yield { t: 'text', text: xml.slice(lt + 9, end < 0 ? n : end) };
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (xml[lt + 1] === '?' || xml[lt + 1] === '!') {
      const end = xml.indexOf('>', lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    // Find the tag end, skipping '>' inside quoted attribute values.
    let j = lt + 1;
    let quote = '';
    for (; j < n; j++) {
      const c = xml[j];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
    }
    const body = xml.slice(lt + 1, j);
    i = j + 1;
    if (body[0] === '/') {
      yield { t: 'close', name: body.slice(1).trim() };
      continue;
    }
    const selfClosing = body.endsWith('/');
    const inner = selfClosing ? body.slice(0, -1) : body;
    const sp = inner.search(/\s/);
    const name = sp < 0 ? inner : inner.slice(0, sp);
    yield { t: 'open', name, attrs: parseAttrs(sp < 0 ? '' : inner.slice(sp + 1)), selfClosing };
  }
}

/** Parse into a light element tree. Whitespace-only text between elements is dropped. */
export function parseXml(xml: string): XmlElement {
  const root: XmlElement = { name: '#document', attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  for (const tok of xmlTokens(xml)) {
    const top = stack[stack.length - 1];
    if (tok.t === 'text') {
      if (tok.text.trim() || top.name.endsWith(':t') || top.name === 't') top.children.push(tok.text);
    } else if (tok.t === 'open') {
      const el: XmlElement = { name: tok.name, attrs: tok.attrs, children: [] };
      top.children.push(el);
      if (!tok.selfClosing) stack.push(el);
    } else {
      // Pop to the matching element (tolerates unclosed children).
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === tok.name) {
          stack.length = k;
          break;
        }
      }
    }
  }
  return root;
}

export const isEl = (n: XmlNode): n is XmlElement => typeof n !== 'string';

/** Direct children with this qualified name. */
export function kids(el: XmlElement, name: string): XmlElement[] {
  return el.children.filter((c): c is XmlElement => isEl(c) && c.name === name);
}

export function kid(el: XmlElement, name: string): XmlElement | undefined {
  return el.children.find((c): c is XmlElement => isEl(c) && c.name === name);
}

/** All descendants with this qualified name, in document order. */
export function descendants(el: XmlElement, name: string, out: XmlElement[] = []): XmlElement[] {
  for (const c of el.children) {
    if (!isEl(c)) continue;
    if (c.name === name) out.push(c);
    descendants(c, name, out);
  }
  return out;
}

/** First descendant matching a path of qualified names, e.g. ['p:spPr', 'a:xfrm', 'a:off']. */
export function path(el: XmlElement, names: string[]): XmlElement | undefined {
  let cur: XmlElement | undefined = el;
  for (const n of names) {
    cur = cur && kid(cur, n);
    if (!cur) return undefined;
  }
  return cur;
}

/** Concatenated text of an element. */
export function textOf(el: XmlElement): string {
  let s = '';
  for (const c of el.children) s += typeof c === 'string' ? c : textOf(c);
  return s;
}
