// Shared OOXML package helpers (PPTX, XLSX): relationships and part paths.
import type JSZip from 'jszip';
import { descendants, parseXml, type XmlElement } from './xml';

export interface Rel {
  id: string;
  type: string;
  /** Absolute part path inside the package, e.g. "ppt/slides/slide1.xml". */
  target: string;
  external: boolean;
}

/** Resolve a relationship target against the directory of its source part. */
export function resolvePart(fromPart: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const base = fromPart.split('/').slice(0, -1);
  for (const seg of target.split('/')) {
    if (seg === '..') base.pop();
    else if (seg && seg !== '.') base.push(seg);
  }
  return base.join('/');
}

function relsPathFor(part: string): string {
  const dir = part.split('/').slice(0, -1).join('/');
  const file = part.split('/').pop();
  return `${dir ? `${dir}/` : ''}_rels/${file}.rels`;
}

export async function readPart(zip: JSZip, part: string): Promise<string | undefined> {
  const f = zip.file(part);
  return f ? f.async('string') : undefined;
}

export async function readXmlPart(zip: JSZip, part: string): Promise<XmlElement | undefined> {
  const s = await readPart(zip, part);
  return s == null ? undefined : parseXml(s);
}

export async function readRels(zip: JSZip, part: string): Promise<Rel[]> {
  const xml = await readXmlPart(zip, relsPathFor(part));
  if (!xml) return [];
  return descendants(xml, 'Relationship').map((r) => {
    const external = r.attrs.TargetMode === 'External';
    return {
      id: r.attrs.Id ?? '',
      type: r.attrs.Type ?? '',
      target: external ? (r.attrs.Target ?? '') : resolvePart(part, r.attrs.Target ?? ''),
      external,
    };
  });
}

export const relType = (rel: Rel, suffix: string) => rel.type.endsWith(`/${suffix}`);
