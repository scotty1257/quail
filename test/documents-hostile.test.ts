import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDocument, whyNotAttached } from '../src/documents';
import { cellText } from '../src/documents/text';
import { tempDir } from './helpers';
import { docx, docxEntries, para, pptx, relations, xlsx, zip } from './office-files';

/** Small files that are made to take for ever, or all the memory there is. Reading one must never stop quail. */

async function open(bytes: Buffer) {
  const path = join(tempDir('hostile'), 'f');
  writeFileSync(path, bytes);
  const opened = await openDocument(path, { name: 'f', size: bytes.length, signal: new AbortController().signal });
  if (!opened || !('lines' in opened)) throw new Error('not opened as a document');
  return opened.lines;
}
/** How long `work` takes, in ms. Each case here took many seconds, or did not end, before it was fixed. */
function took(work: () => unknown): number {
  const from = performance.now();
  work();
  return performance.now() - from;
}
const cell = (inside: string, props = '') => `<w:tc><w:tcPr>${props}</w:tcPr>${inside}</w:tc>`;
const table = (...rows: string[]) => `<w:tbl>${rows.map((r) => `<w:tr>${r}</w:tr>`).join('')}</w:tbl>`;

describe('text that is made to be slow', () => {
  it('a cell of nothing but blanks, or of blanks between two words', () => {
    expect(took(() => cellText(`a${' '.repeat(100_000)}b`))).toBeLessThan(2000);
    expect(took(() => cellText(`a${' \n'.repeat(100_000)}b`))).toBeLessThan(2000);
    expect(cellText(' a \n\n  b|c ')).toBe('a<br>b\\|c');
  });

  it('a number format with thousands of brackets, which is no format Excel has', async () => {
    const styles = `<numFmts><numFmt numFmtId="164" formatCode="${'['.repeat(100_000)}yyyy"/></numFmts><cellXfs><xf numFmtId="164"/></cellXfs>`;
    const from = performance.now();
    const lines = await open(
      xlsx([{ name: 'S', rows: '<row r="1"><c r="A1" s="0"><v>45000</v></c></row>' }], { styles }),
    );
    expect(lines).toContain('1: 45000');
    expect(performance.now() - from).toBeLessThan(4000);
  });
});

/** A cell that shows the first of the texts that a workbook keeps in one place. */
const NAMES_FIRST = '<c t="s"><v>0</v></c>';

describe('a document that has far more in it than its size says', { timeout: 60_000 }, () => {
  it('a table row of cells that each go over 63 columns, a hundred million in all', async () => {
    const lines = await open(
      docx(`<tbl><tr>${'<tc><tcPr><gridSpan val="63"/></tcPr></tc>'.repeat(1_600_000)}</tr></tbl>`),
    );
    expect(lines.at(-1)).toContain('(The rest is left out');
  });

  it('tables inside tables, a thousand deep', async () => {
    let nested = para('a|b');
    for (let i = 0; i < 1000; i++) nested = table(cell(nested) + cell(para('x')));
    const text = (await open(docx(table(cell(nested) + cell(para('end')))))).join('\n');
    expect(text.length).toBeLessThan(50_000);
    expect(text).toContain('a\\|b'); // the bar is escaped once, however deep it is
    expect(text).not.toContain('\\\\');
    expect(text.match(/x/g)).toHaveLength(1000); // and nothing is lost
  });

  it('a row of cells that all name one long text, more in all than a string can hold', async () => {
    const rows = `<row r="1">${NAMES_FIRST.repeat(17_000)}</row>`;
    const long = await open(xlsx([{ name: 'S', rows }], { strings: `<si><t>${'long '.repeat(6500)}</t></si>` }));
    expect(long.at(-1)).toContain('(The rest is left out');
  });

  it('cells that all name one long text of blanks, which take no longer than ones that name a short one', async () => {
    const rows = `<row r="1">${NAMES_FIRST.repeat(600_000)}</row>`;
    const timeFor = async (blanks: number) => {
      const book = xlsx([{ name: 'S', rows }], { strings: `<si><t>${' '.repeat(blanks)}</t></si>` });
      const from = performance.now();
      expect(await open(book)).toContain('(This sheet has no values.)');
      return performance.now() - from;
    };
    const short = await timeFor(1);
    expect(await timeFor(32_000)).toBeLessThan(3 * short);
  });

  it('a slide whose table has two hundred thousand rows, or whose pictures have one long description', async () => {
    const row = '<a:tr><a:tc><a:p><a:r><a:t>x</a:t></a:r></a:p></a:tc></a:tr>';
    const rows = await open(pptx([{ boxes: `<a:tbl>${row.repeat(200_000)}</a:tbl>` }]));
    expect(rows.length).toBeGreaterThan(200_000);
    const picture = '<a:graphicData uri="x/picture"/>';
    const described = `<p:cNvPr id="1" descr="${'long '.repeat(20_000)}"/>${picture.repeat(20_000)}`;
    expect((await open(pptx([{ boxes: described }]))).join('').length).toBeLessThan(6_000_000);
  });
});

it('a document that a message names is told by the names in it, and nothing of it is unpacked', () => {
  const many = Array.from({ length: 300_000 }, (): [string, string, string] => ['r', 'x', 'y']);
  const entries = docxEntries(para('x'));
  const slow = zip(entries.map((e) => (e.name === '_rels/.rels' ? { ...e, data: relations(many) } : e)));
  let why: string | undefined;
  expect(took(() => (why = whyNotAttached(slow, true)))).toBeLessThan(100);
  expect(why).toBe('it is a Word document, which read_file opens');
});
