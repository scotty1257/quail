import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDocument } from '../src/documents';
import { dateText, formatOfCode } from '../src/documents/exceldate';
import { tempDir } from './helpers';
import { type TestSheet, xlsx } from './office-files';

/** What quail makes of a workbook with these sheets, as lines. */
async function linesOf(sheets: TestSheet[], more?: Parameters<typeof xlsx>[1]): Promise<string[]> {
  const path = join(tempDir('excel'), 'file');
  const bytes = xlsx(sheets, more);
  writeFileSync(path, bytes);
  const signal = new AbortController().signal;
  const opened = await openDocument(path, { name: 'file', size: bytes.length, signal });
  if (!opened || 'picture' in opened) throw new Error('not read as a document');
  expect(opened.what).toBe(`an Excel workbook with ${sheets.length} sheet${sheets.length === 1 ? '' : 's'}`);
  return opened.lines;
}

/** The rows of one sheet, without the line that names it. */
const rowsOf = async (rows: string, more?: Parameters<typeof xlsx>[1]) =>
  (await linesOf([{ name: 'S', rows }], more)).slice(1);

const c = (at: string, value: string, more = '') => `<c r="${at}"${more}><v>${value}</v></c>`;
const row = (n: number, ...cells: string[]) => `<row r="${n}">${cells.join('')}</row>`;

/** Styles whose cell formats are these numbers, with the codes of the workbook's own ones. */
const stylesOf = (formats: number[], codes: Record<number, string> = {}) =>
  `<numFmts>${Object.entries(codes)
    .map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${code}"/>`)
    .join(
      '',
    )}</numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>${formats.map((id) => `<xf numFmtId="${id}"/>`).join('')}</cellXfs>`;

describe('a workbook as text', () => {
  it('names its sheets in their order, and says which are hidden, empty, charts or have more on them', async () => {
    const rows = row(1, c('A1', '1'));
    const lines = await linesOf([
      { name: 'Q&amp;A', rows, after: '<drawing r:id="rId1"/><legacyDrawing r:id="rId2"/>' },
      { name: 'Old', rows, state: 'hidden' },
      { name: 'Secret', rows: '', state: 'veryHidden' },
      { name: 'Graph', rows: '', type: 'chartsheet' },
    ]);
    expect(lines).toEqual([
      '── sheet 1 of 4: Q&A ──',
      '1: 1',
      "(This sheet also has charts or pictures and comments, which quail doesn't show.)",
      '── sheet 2 of 4: Old (hidden) ──',
      '1: 1',
      '── sheet 3 of 4: Secret (hidden) ──',
      '(This sheet has no values.)',
      '── sheet 4 of 4: Graph ──',
      "(This sheet is a chart, which quail doesn't show.)",
    ]);
  });

  it('shows shared and inline texts, booleans, errors, and formulas as their last value', async () => {
    const strings =
      '<si><t>Name</t></si><si><r><t>Two </t></r><r><rPr/><t xml:space="preserve">parts</t></r><rPh sb="0" eb="1"><t>spoken</t></rPh></si><si><t>a|b_x000D_\nc</t></si>';
    const rows =
      row(1, c('A1', '0', ' t="s"'), c('B1', '1', ' t="s"'), c('C1', '2', ' t="s"')) +
      row(
        2,
        '<c r="A2" t="inlineStr"><is><r><t>in</t></r><r><t>line</t></r></is></c>',
        c('B2', '1', ' t="b"'),
        c('C2', '0', ' t="b"'),
        c('D2', '#N/A', ' t="e"'),
      ) +
      row(
        3,
        '<c r="A3"><f>SUM(B1:B2)</f><v>0.30000000000000004</v></c>',
        '<c r="B3" t="str"><f>A1</f><v>Name</v></c>',
        '<c r="C3" t="str"><f>IF(1,"")</f><v></v></c>',
        '<c r="D3"><f>A1*2</f></c>',
        c('E3', '12345678901234567890'),
        c('F3', '1.5E3'),
        c('G3', '2026-12-27T10:00:00', ' t="d"'),
      );
    expect(await rowsOf(rows, { strings })).toEqual([
      '1: Name | Two parts | a\\|b<br>c',
      '2: inline | TRUE | FALSE | #N/A',
      '3: 0.3 | Name |  | =A1*2 | 12345678901234567890 | 1500 | 2026-12-27 10:00:00',
    ]);
  });

  it('keeps cells in their columns and says which row each is', async () => {
    const rows =
      row(2, c('B2', '5'), '<c r="C2" s="1"/>', c('E2', '6')) +
      row(40, c('A40', '7'), c('AA40', '8'), c('XFD40', '9')) +
      '<row><c><v>10</v></c><c/><c><v>11</v></c></row>';
    expect(await rowsOf(rows)).toEqual([
      '2:  | 5 |  |  | 6',
      '40: 7 | (25 empty cells) | 8 | (16356 empty cells) | 9',
      '41: 10 |  | 11',
    ]);
  });

  it('shows dates as dates, by the format of the cell', async () => {
    const styles = stylesOf([0, 14, 22, 164, 165, 166, 20, 46, 2], {
      164: 'dd/mm/yyyy;@',
      165: '[Red]#,##0.00&quot; days&quot;',
      166: '[$-409]mmm d, yyyy h:mm AM/PM',
    });
    const cells = ['46383', '46383', '46383.75', '46383', '46383', '46383.5', '0.25', '1.5', '46383'];
    const rows = row(1, ...cells.map((v, i) => c(`${'ABCDEFGHI'[i]}1`, v, ` s="${i}"`)));
    expect(await rowsOf(rows, { styles })).toEqual([
      '1: 46383 | 2026-12-27 | 2026-12-27 18:00 | 2026-12-27 | 46383 | 2026-12-27 12:00 | 06:00 | 36:00 | 46383',
    ]);
    const mac = await rowsOf(row(1, c('A1', '44921', ' s="1"')), { styles, is1904: true });
    expect(mac).toEqual(['1: 2026-12-27']);
  });

  it('stops at a size, and says so, when a small file holds far more text than it seems to', async () => {
    const strings = `<si><t>${'x'.repeat(30_000)}</t></si>`;
    const cells = Array.from({ length: 300 }, () => '<c t="s"><v>0</v></c>').join('');
    const lines = await rowsOf(`<row>${cells}</row>`.repeat(20), { strings });
    expect(lines.reduce((n, line) => n + line.length, 0)).toBeLessThan(5_100_000);
    expect(lines.at(-1)).toBe('(The rest is left out: quail reads the first 5,000,000 characters of a document.)');
  });
});

describe('dateText', () => {
  it('counts days as Excel does, with the 29 February 1900 that never was', () => {
    const day = (n: number, is1904 = false) => dateText(n, 'date', is1904);
    expect([1, 59, 60, 61, 2_958_465].map((n) => day(n))).toEqual([
      '1900-01-01',
      '1900-02-28',
      '1900-02-29',
      '1900-03-01',
      '9999-12-31',
    ]);
    expect([0, 59, 60].map((n) => day(n, true))).toEqual(['1904-01-01', '1904-02-29', '1904-03-01']);
  });

  it('rounds to the second, into the next day when it has to', () => {
    expect(dateText(46383.999999, 'datetime', false)).toBe('2026-12-28 00:00');
    expect(dateText(46383.500012, 'datetime', false)).toBe('2026-12-27 12:00:01');
    expect(dateText(0.5, 'datetime', false)).toBe('12:00');
  });

  it('leaves a number that can be no date alone', () => {
    for (const n of [-1, 0, 3_000_000, Number.NaN, Number.POSITIVE_INFINITY])
      expect(dateText(n, 'date', false), String(n)).toBeUndefined();
  });
});

it('formatOfCode tells dates from numbers that have the letters of one', () => {
  expect(formatOfCode('General')).toBeUndefined();
  expect(formatOfCode('0.00E+00')).toBeUndefined();
  expect(formatOfCode('#,##0 "days"')).toBeUndefined();
  expect(formatOfCode('0\\d')).toBeUndefined();
  expect(formatOfCode('[Yellow]0;[Red]-0')).toBeUndefined();
  expect(formatOfCode('_-* #,##0_h')).toBeUndefined();
  expect(formatOfCode('mmm')).toBe('date');
  expect(formatOfCode('yyyy"年"m"月"')).toBe('date');
  expect(formatOfCode('mm:ss.0')).toBe('time');
  expect(formatOfCode('[hh]:mm')).toBe('elapsed');
  expect(formatOfCode('d.m.yy h:mm')).toBe('datetime');
});
