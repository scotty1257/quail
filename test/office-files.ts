import { crc32, deflateRawSync } from 'node:zlib';

/** Small real documents made by the tests: Office files with a zip writer of their own, and PDFs written by hand. */

/** One file for `zip`. `size` is what the archive says it unpacks to, when that should not be the truth. */
interface Entry {
  name: string;
  data: string | Buffer;
  size?: number;
}

/** A zip archive of `entries`, each deflated. */
export function zip(entries: Entry[]): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, data, size } of entries) {
    const bytes = Buffer.from(data);
    const packed = deflateRawSync(bytes);
    // The fields that a file's own header and its line in the directory share: from the flags to the name's length.
    const shared = Buffer.alloc(22);
    shared.writeUInt16LE(8, 2); // deflated
    shared.writeUInt32LE(crc32(bytes), 8);
    shared.writeUInt32LE(packed.length, 12);
    shared.writeUInt32LE(size ?? bytes.length, 16);
    shared.writeUInt16LE(Buffer.byteLength(name), 20);
    const file = Buffer.concat([Buffer.from('PK\x03\x04\x14\0', 'latin1'), shared, Buffer.alloc(2), Buffer.from(name)]);
    const rest = Buffer.alloc(16);
    rest.writeUInt32LE(offset, 12);
    directory.push(Buffer.from('PK\x01\x02\x14\0\x14\0', 'latin1'), shared, rest, Buffer.from(name));
    files.push(file, packed);
    offset += file.length + packed.length;
  }
  const listed = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(listed.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, listed, end]);
}

const RELATION = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** A relations part: `[id, type, target]` for each part named. */
export const relations = (list: [id: string, type: string, target: string][]) =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${RELATION}/${type}" Target="${target}"/>`)
    .join('')}</Relationships>`;

const contentTypes = (part: string, type: string) =>
  `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}.main+xml"/></Types>`;

/** The entries of an Office file whose document is the part `main`, with `parts` beside it. */
export const officeEntries = (main: string, type: string, parts: Record<string, string | Buffer>): Entry[] => [
  { name: '[Content_Types].xml', data: contentTypes(main, type) },
  { name: '_rels/.rels', data: relations([['rId1', 'officeDocument', main]]) },
  ...Object.entries(parts).map(([name, data]) => ({ name, data })),
];

const W =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="mc" xmlns:wp="wp" xmlns:a="a" xmlns:r="r" xmlns:v="v" xmlns:o="o"';

/** A run of text in a Word paragraph, and a paragraph with properties `props`. */
export const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
export const para = (inside: string, props = '') =>
  `<w:p>${props && `<w:pPr>${props}</w:pPr>`}${inside.startsWith('<') ? inside : run(inside)}</w:p>`;

export const WORD = 'wordprocessingml.document';

/** The entries of a .docx with `body`; `parts` are more of its parts by kind (`styles`, `numbering`, `footnotes`). */
export function docxEntries(body: string, parts: Record<string, string> = {}): Entry[] {
  const kinds = Object.keys(parts);
  return officeEntries('word/document.xml', WORD, {
    'word/document.xml': `<?xml version="1.0"?>\n<w:document ${W}><w:body>${body}</w:body></w:document>`,
    'word/_rels/document.xml.rels': relations(kinds.map((kind, i) => [`rId${i + 1}`, kind, `${kind}.xml`])),
    ...Object.fromEntries(kinds.map((kind) => [`word/${kind}.xml`, `<w:${kind} ${W}>${parts[kind]}</w:${kind}>`])),
  });
}
export const docx = (body: string, parts?: Record<string, string>) => zip(docxEntries(body, parts));

/** A sheet for `xlsx`: its rows as XML, and what the workbook says of it. */
export interface TestSheet {
  name: string;
  rows: string;
  state?: string;
  /** XML after the rows: a drawing. */
  after?: string;
  type?: string;
}

/** A .xlsx. The sheets' files are numbered backwards, so that only the workbook tells their order. */
export function xlsx(
  sheets: TestSheet[],
  { strings, styles, is1904 = false }: { strings?: string; styles?: string; is1904?: boolean } = {},
): Buffer {
  const file = (i: number) => `worksheets/sheet${sheets.length - i}.xml`;
  const listed = sheets.map(
    ({ name, state }, i) =>
      `<sheet name="${name}" sheetId="${i + 7}"${state ? ` state="${state}"` : ''} r:id="rId${i + 1}"/>`,
  );
  return zip(
    officeEntries('xl/workbook.xml', 'spreadsheetml.sheet', {
      'xl/workbook.xml': `<workbook xmlns:r="r"><workbookPr${is1904 ? ' date1904="1"' : ''}/><sheets>${listed.join('')}</sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': relations([
        ...sheets.map(({ type }, i): [string, string, string] => [`rId${i + 1}`, type ?? 'worksheet', file(i)]),
        ['rId90', 'sharedStrings', '/xl/sharedStrings.xml'],
        ['rId91', 'styles', 'styles.xml'],
      ]),
      'xl/sharedStrings.xml': `<sst>${strings ?? ''}</sst>`,
      'xl/styles.xml': `<styleSheet>${styles ?? ''}</styleSheet>`,
      ...Object.fromEntries(
        sheets.map(({ rows, after }, i) => [
          `xl/${file(i)}`,
          `<worksheet><sheetData>${rows}</sheetData>${after ?? ''}</worksheet>`,
        ]),
      ),
    }),
  );
}

/** A slide for `pptx`: the XML of its boxes, and of the boxes on its page of notes. */
export interface TestSlide {
  boxes: string;
  notes?: string;
  isHidden?: boolean;
}

/** A box on a slide: `kind` is the placeholder it fills. */
export const box = (kind: string | undefined, ...paragraphs: string[]) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Box"/><p:nvPr>${kind ? `<p:ph type="${kind}"/>` : ''}</p:nvPr></p:nvSpPr><p:txBody>${paragraphs
    .map((p) => (p.startsWith('<') ? p : `<a:p><a:r><a:t>${p}</a:t></a:r></a:p>`))
    .join('')}</p:txBody></p:sp>`;

/** A .pptx. The slides' files are numbered backwards, so that only the presentation tells their order. */
export function pptx(slides: TestSlide[]): Buffer {
  const file = (i: number) => `slide${slides.length - i}.xml`;
  const parts: Record<string, string> = {
    'ppt/presentation.xml': `<p:presentation><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': relations(slides.map((_, i) => [`rId${i + 1}`, 'slide', `slides/${file(i)}`])),
  };
  for (const [i, { boxes, notes, isHidden }] of slides.entries()) {
    parts[`ppt/slides/${file(i)}`] =
      `<p:sld${isHidden ? ' show="0"' : ''}><p:cSld><p:spTree>${boxes}</p:spTree></p:cSld></p:sld>`;
    if (notes === undefined) continue;
    parts[`ppt/slides/_rels/${file(i)}.rels`] = relations([['rId1', 'notesSlide', `../notesSlides/${file(i)}`]]);
    parts[`ppt/notesSlides/${file(i)}`] = `<p:notes><p:cSld><p:spTree>${notes}</p:spTree></p:cSld></p:notes>`;
  }
  return zip(officeEntries('ppt/presentation.xml', 'presentationml.presentation', parts));
}

/**
 * An Office file from before 2007, or a new one with a password: only as much of the old container as tells which. The
 * entry of a stream in its directory has the name, the name's length and a 2 for "a stream".
 */
export function compound(stream: string): Buffer {
  const entry = Buffer.alloc(128);
  const name = Buffer.from(`${stream}\0`, 'utf16le');
  name.copy(entry);
  entry[64] = name.length;
  entry[66] = 2;
  return Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(1016), entry, Buffer.alloc(896)]);
}

/** A PDF with a page for each text; '' is a page with only a black square, as a scan has only a picture. */
export function pdf(pages: string[]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const [i, text] of pages.entries()) {
    const shown = text ? `BT /F1 12 Tf 72 720 Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET` : '0 0 100 100 re f';
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${shown.length} >>\nstream\n${shown}\nendstream`,
    );
  }
  let out = '%PDF-1.4\n';
  const at = objects.map((object, i) => {
    const start = out.length;
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(start).padStart(10, '0')} 00000 n \n`;
  });
  const table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.join('')}`;
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`;
  return Buffer.from(out + table + trailer);
}
