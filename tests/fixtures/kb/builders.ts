// Fixture builders for the KB ingestion tests. Every format is generated in
// memory so the tests need no committed binaries:
//   makePdf      hand-written PDF 1.4 (Helvetica text runs, optional full-page JPEG)
//   makeDocx     minimal WordprocessingML package (JSZip)
//   makePptx     minimal PresentationML package with notes (JSZip)
//   makeXlsx     minimal SpreadsheetML package with shared strings (JSZip)
// The OOXML packages contain only the parts the parsers (and mammoth) read.
import JSZip from 'jszip';

const enc = new TextEncoder();

// ---- PDF -------------------------------------------------------------------

export interface PdfText {
  text: string;
  /** Left edge in points. */
  x: number;
  /** Baseline distance from the top of the page, in points. */
  top: number;
  size: number;
  bold?: boolean;
}

export interface PdfPage {
  width?: number;
  height?: number;
  texts?: PdfText[];
  /** A JPEG drawn over the whole page (a "scan"). */
  jpeg?: { bytes: Uint8Array; width: number; height: number; gray?: boolean };
}

// WinAnsi codes for the non-Latin-1 characters the fixtures use.
const WIN_ANSI: Record<string, number> = { '•': 0x95, '–': 0x96, '—': 0x97, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '€': 0x80 };

/** PDF literal string in WinAnsi, with non-ASCII bytes as octal escapes (keeps the stream ASCII). */
function pdfString(s: string): string {
  let out = '';
  for (const ch of s) {
    const code = WIN_ANSI[ch] ?? ch.charCodeAt(0);
    if (ch === '\\' || ch === '(' || ch === ')') out += `\\${ch}`;
    else if (code < 32 || code > 126) out += `\\${(code & 0xff).toString(8).padStart(3, '0')}`;
    else out += ch;
  }
  return `(${out})`;
}

/** Build a small, valid PDF. Text uses the standard Helvetica fonts (WinAnsi). */
export function makePdf(pages: PdfPage[], info: { title?: string } = {}): Uint8Array {
  const objects: (Uint8Array | string)[] = [];
  // 1: catalog, 2: pages, 3: Helvetica, 4: Helvetica-Bold, then per page: page, content, [image]
  const add = (body: Uint8Array | string) => {
    objects.push(body);
    return objects.length;
  };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(''); // placeholder for pages
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids: number[] = [];
  for (const page of pages) {
    const w = page.width ?? 612;
    const h = page.height ?? 792;
    let content = '';
    let imageRef = '';
    if (page.jpeg) {
      const { bytes, width, height, gray } = page.jpeg;
      const head = enc.encode(
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${gray ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode /Length ${bytes.length} >>\nstream\n`,
      );
      const tail = enc.encode('\nendstream');
      const body = new Uint8Array(head.length + bytes.length + tail.length);
      body.set(head, 0);
      body.set(bytes, head.length);
      body.set(tail, head.length + bytes.length);
      const id = add(body);
      imageRef = `/XObject << /Im1 ${id} 0 R >>`;
      content += `q ${w} 0 0 ${h} 0 0 cm /Im1 Do Q\n`;
    }
    for (const t of page.texts ?? []) {
      content += `BT /${t.bold ? 'F2' : 'F1'} ${t.size} Tf ${t.x} ${h - t.top} Td ${pdfString(t.text)} Tj ET\n`;
    }
    const contentId = add(`<< /Length ${enc.encode(content).length} >>\nstream\n${content}endstream`);
    const pageId = add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> ${imageRef} >> >>`,
    );
    kids.push(pageId);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  const infoId = info.title ? add(`<< /Title ${pdfString(info.title)} >>`) : 0;

  const chunks: Uint8Array[] = [enc.encode('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')];
  let offset = chunks[0].length;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(offset);
    const head = enc.encode(`${i + 1} 0 obj\n`);
    const data = typeof body === 'string' ? enc.encode(body) : body;
    const tail = enc.encode('\nendobj\n');
    chunks.push(head, data, tail);
    offset += head.length + data.length + tail.length;
  });
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${infoId ? ` /Info ${infoId} 0 R` : ''} >>\nstartxref\n${offset}\n%%EOF\n`;
  chunks.push(enc.encode(xref));
  return concat(chunks);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** A born-digital report: a title and a section heading per page, then body paragraphs. */
export function makeReportPdf(pageCount: number, opts: { paragraphsPerPage?: number } = {}): Uint8Array {
  const per = opts.paragraphsPerPage ?? 6;
  const pages: PdfPage[] = [];
  for (let p = 1; p <= pageCount; p++) {
    const texts: PdfText[] = [];
    let top = 72;
    if (p === 1) {
      texts.push({ text: 'Annual Report 2025', x: 72, top, size: 24, bold: true });
      top += 40;
    }
    texts.push({ text: `Section ${p}: Operations review`, x: 72, top, size: 16, bold: true });
    top += 28;
    for (let i = 0; i < per; i++) {
      // Two lines per paragraph, then a paragraph gap.
      texts.push({ text: `Paragraph ${i + 1} on page ${p} describes revenue of ${p * 100 + i} thousand`, x: 72, top, size: 11 });
      top += 14;
      texts.push({ text: `dollars and the supply chain results for region ${String.fromCharCode(65 + (i % 26))}.`, x: 72, top, size: 11 });
      top += 26;
    }
    pages.push({ texts });
  }
  return makePdf(pages, { title: 'Annual Report 2025' });
}

// ---- OOXML ----------------------------------------------------------------

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function zip(files: Record<string, string>): Promise<Uint8Array> {
  const z = new JSZip();
  for (const [name, body] of Object.entries(files)) z.file(name, body);
  return z.generateAsync({ type: 'uint8array' });
}

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';

export type DocxPara =
  | { style: 'Heading1' | 'Heading2' | 'Heading3' | 'Title'; text: string }
  | { text: string; bold?: string }
  | { list: string[] }
  | { table: string[][] };

/** A Word document with headings, paragraphs, a bulleted list (numbering part) and tables. */
export async function makeDocx(paras: DocxPara[]): Promise<Uint8Array> {
  const run = (t: string, bold = false) => `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${xmlEscape(t)}</w:t></w:r>`;
  const body = paras
    .map((p) => {
      if ('style' in p) return `<w:p><w:pPr><w:pStyle w:val="${p.style}"/></w:pPr>${run(p.text)}</w:p>`;
      if ('list' in p)
        return p.list
          .map((item) => `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>${run(item)}</w:p>`)
          .join('');
      if ('table' in p)
        return `<w:tbl>${p.table.map((row) => `<w:tr>${row.map((c) => `<w:tc><w:p>${run(c)}</w:p></w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
      return `<w:p>${p.bold ? run(p.bold, true) : ''}${run(p.text)}</w:p>`;
    })
    .join('');
  const styles = ['Title', 'Heading1', 'Heading2', 'Heading3', 'ListParagraph']
    .map((id) => {
      const name = id === 'ListParagraph' ? 'List Paragraph' : id.replace(/(\d)/, ' $1');
      return `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name.toLowerCase().startsWith('heading') ? name.toLowerCase() : name}"/></w:style>`;
    })
    .join('');
  return zip({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>',
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL}/numbering" Target="numbering.xml"/></Relationships>`,
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${styles}</w:styles>`,
    'word/numbering.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${REL}"><w:body>${body}</w:body></w:document>`,
  });
}

export interface PptxSlide {
  title: string;
  /** Body text boxes; each string is one paragraph. */
  bodies?: string[][];
  table?: string[][];
  notes?: string;
  /** Vertical position of the title (EMU); lets tests check reading order. */
  titleY?: number;
}

/** A PowerPoint deck: title + body shapes, optional table (graphicFrame) and notes slides. */
export async function makePptx(slides: PptxSlide[]): Promise<Uint8Array> {
  const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  const para = (t: string) => `<a:p><a:r><a:rPr lang="en-US"/><a:t>${xmlEscape(t)}</a:t></a:r></a:p>`;
  const sp = (id: number, name: string, y: number, paras: string[], ph?: string) =>
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr>${ph ? `<p:ph type="${ph}"/>` : ''}</p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="${y}"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/>${paras.map(para).join('')}</p:txBody></p:sp>`;
  const files: Record<string, string> = {};
  const overrides: string[] = [];
  slides.forEach((s, i) => {
    const n = i + 1;
    // Bodies first in the XML but positioned below the title: the parser must sort by position.
    let shapes = '';
    (s.bodies ?? []).forEach((b, j) => {
      shapes += sp(10 + j, `Body ${j + 1}`, 2_000_000 + j * 1_500_000, b, 'body');
    });
    shapes += sp(2, 'Title 1', s.titleY ?? 300_000, [s.title], 'title');
    if (s.table) {
      const rows = s.table
        .map((r) => `<a:tr h="370840">${r.map((c) => `<a:tc><a:txBody><a:bodyPr/>${para(c)}</a:txBody></a:tc>`).join('')}</a:tr>`)
        .join('');
      shapes += `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="40" name="Table 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="457200" y="5500000"/><a:ext cx="8229600" cy="741680"/></p:xfrm><a:graphic><a:graphicData uri="${A}/table"><a:tbl>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    }
    files[`ppt/slides/slide${n}.xml`] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${REL}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes}</p:spTree></p:cSld></p:sld>`;
    overrides.push(`<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
    if (s.notes) {
      files[`ppt/notesSlides/notesSlide${n}.xml`] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${REL}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${sp(2, 'Slide Image', 0, [], 'sldImg')}${sp(3, 'Notes', 100, [s.notes], 'body')}<p:sp><p:nvSpPr><p:cNvPr id="4" name="Slide Number"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>${para(String(n))}</p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
      files[`ppt/slides/_rels/slide${n}.xml.rels`] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG_REL}"><Relationship Id="rId2" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${n}.xml"/></Relationships>`;
    }
  });
  // Slide order comes from presentation.xml (deliberately not file order: ids reversed in rels).
  const rels = slides.map((_, i) => `<Relationship Id="rId${100 + i}" Type="${REL}/slide" Target="slides/slide${i + 1}.xml"/>`).join('');
  const ids = slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${100 + i}"/>`).join('');
  files['ppt/presentation.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${REL}"><p:sldIdLst>${ids}</p:sldIdLst></p:presentation>`;
  files['ppt/_rels/presentation.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG_REL}">${rels}</Relationships>`;
  files['_rels/.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`;
  files['[Content_Types].xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>${overrides.join('')}</Types>`;
  return zip(files);
}

/** A workbook. Cells: strings go to sharedStrings, numbers inline; `null` leaves a gap. */
export async function makeXlsx(sheets: { name: string; rows: (string | number | null)[][] }[]): Promise<Uint8Array> {
  const shared: string[] = [];
  const sid = (s: string) => {
    let i = shared.indexOf(s);
    if (i < 0) i = shared.push(s) - 1;
    return i;
  };
  const col = (n: number) => {
    let s = '';
    for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
  };
  const files: Record<string, string> = {};
  sheets.forEach((sheet, i) => {
    const rows = sheet.rows
      .map((r, ri) => {
        const cells = r
          .map((v, ci) => {
            if (v == null) return '';
            const ref = `${col(ci)}${ri + 1}`;
            return typeof v === 'number' ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="s"><v>${sid(v)}</v></c>`;
          })
          .join('');
        return `<row r="${ri + 1}">${cells}</row>`;
      })
      .join('');
    files[`xl/worksheets/sheet${i + 1}.xml`] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
  });
  files['xl/sharedStrings.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared.map((s) => `<si><t xml:space="preserve">${xmlEscape(s)}</t></si>`).join('')}</sst>`;
  files['xl/workbook.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets>${sheets.map((s, i) => `<sheet name="${xmlEscape(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`;
  files['xl/_rels/workbook.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG_REL}">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId99" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`;
  files['_rels/.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  files['[Content_Types].xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`;
  return zip(files);
}
