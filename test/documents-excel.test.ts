import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDocument } from '../src/documents';
import { dateText } from '../src/documents/exceldate';
import { numberFormat, shownNumber } from '../src/documents/numberformat';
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

it('tells the formats of dates from those of numbers that have the letters of one', () => {
  const shown = (code: string) => shownNumber('45000.25', numberFormat(164, code), false);
  for (const code of ['General', '0.00E+00', '#,##0 "days"', '0\\d', '[Yellow]0;[Red]-0', '_-* #,##0_h'])
    expect(shown(code), code).toBe('45000.25');
  expect(shown('mmm')).toBe('2023-03-15');
  expect(shown('yyyy"年"m"月"')).toBe('2023-03-15');
  expect(shown('mm:ss.0')).toBe('06:00');
  expect(shown('[hh]:mm')).toBe('1080006:00');
  expect(shown('d.m.yy h:mm')).toBe('2023-03-15 06:00');
  expect(shown('h:mm AM/PM')).toBe('06:00');
});

describe('a format with something in it that quail does not know', () => {
  const shown = (code: string, value = '45292.75') => shownNumber(value, numberFormat(164, code), false);

  it('is still the format of a date', () => {
    for (const code of [
      'yyyy-mm-ddThh:mm:ss',
      'yyyy-MM-ddTHH:mm:ss.fffZ',
      'dd/MM/yyyy hh:mm tt',
      'dd/mm/yyyy hh:mm:ss.fff',
      'hh:mm:ss.000 dd/mm/yyyy',
      '[ENG]dd/mm/yyyy hAM/PM',
    ])
      expect(shown(code), code).toBe('2024-01-01 18:00');
    expect(shown('[NatNum1]yyyy-mm-dd')).toBe('2024-01-01');
    expect(shown('yyyy-mm-dd 00:00:00')).toBe('2024-01-01');
    expect(shown('[unknown]hh:mm Uhr')).toBe('18:00');
    expect(shown('[>=4.5E4]yyyy;0%')).toBe('2024-01-01');
  });

  it('is still that of an amount or a share, also with a name that has the letters of a date', () => {
    expect(shown('#,##0.00 USD', '12.5')).toBe('12.5 USD');
    expect(shown('CHF 0.00', '12.5')).toBe('CHF 12.5');
    expect(shown('[NatNum1]0% x', '0.255')).toBe('25.5%');
  });

  it('is not taken for one because a word in it has a letter of a date', () => {
    for (const code of ['0.0 h', '0 days', 'Standard', 'Normal', 'Page 0', '0.00 kg', '"no end'])
      expect(shown(code, '12.5'), code).toBe('12.5');
  });
});

describe('a number that its format shows as something else', () => {
  const shown = async (value: string, code: string) =>
    (await rowsOf(row(1, c('A1', value, ' s="0"')), { styles: stylesOf([164], { 164: code }) }))[0].replace('1: ', '');

  it('is a percentage where Excel shows one', async () => {
    expect(await shown('0.255', '0%')).toBe('25.5%');
    expect(await shown('-0.07', '0.0%;[Red]\\(0.0%\\)')).toBe('-7%');
    expect(await shown('0.285', '0.00%')).toBe('28.5%'); // and not 28.499999999999996%
    expect(await shown('5', '0&quot;%&quot;')).toBe('5'); // this sign is only text
    const builtin = stylesOf([9, 10]);
    expect(await rowsOf(row(1, c('A1', '0.5', ' s="0"'), c('B1', '0.125', ' s="1"')), { styles: builtin })).toEqual([
      '1: 50% | 12.5%',
    ]);
  });

  it('has its currency', async () => {
    expect(await shown('1234.5', '&quot;$&quot;#,##0.00')).toBe('$1234.5');
    expect(await shown('-1234.5', '$#,##0.00;[Red]\\-$#,##0.00')).toBe('-$1234.5');
    expect(await shown('1234.5', '#,##0.00\\ &quot;€&quot;')).toBe('1234.5 €');
    expect(await shown('12', '[$€-407]#,##0')).toBe('€12');
    expect(await shown('12', '#,##0\\ [$CHF-807]')).toBe('12 CHF');
    expect(await shown('12', '[$USD] #,##0')).toBe('USD 12');
    expect(
      await shown(
        '12',
        '_-* #,##0\\ &quot;zł&quot;_-;\\-* #,##0\\ &quot;zł&quot;_-;_-* &quot;-&quot;??\\ &quot;zł&quot;_-;_-@_-',
      ),
    ).toBe('12 zł');
    expect(await shown('12', '[$-409]0.0')).toBe('12'); // a language, and no currency
    expect(await shown('1500000', '$0.0,,&quot;M&quot;')).toBe('$1500000'); // the number as it is, not 1500000 M
  });

  it('is a date where the section that is used for it is one', async () => {
    expect(await shown('45000', '[=0]&quot;-&quot;;dd/mm/yyyy')).toBe('2023-03-15');
    expect(await shown('0', '[=0]&quot;-&quot;;dd/mm/yyyy')).toBe('0');
    expect(await shown('45000', '[&lt;1]h:mm;[&gt;=1]yyyy\\-mm\\-dd;General')).toBe('2023-03-15');
    expect(await shown('0.5', '[&lt;1]h:mm;[&gt;=1]yyyy\\-mm\\-dd;General')).toBe('12:00');
    expect(await shown('45000', '0;-0;dd/mm/yyyy')).toBe('45000');
  });

  it('is shown as it is stored where quail does not know the format', async () => {
    expect(await shown('0.25', '# ?/?')).toBe('0.25');
    expect(await shown('0.25', '[Blue')).toBe('0.25');
    expect(await shown('0.25', `0%${' '.repeat(300)}`)).toBe('0.25'); // longer than Excel lets one be
  });
});

it('a moment before midnight is still in its day', () => {
  const almost = 45_000 + (86_400 - 0.001) / 86_400;
  expect(dateText(almost, 'date', false)).toBe('2023-03-15');
  expect(dateText(almost, 'time', false)).toBe('23:59:59');
  expect(dateText(almost, 'datetime', false)).toBe('2023-03-16 00:00'); // both, so it is right to the second
  expect(dateText(45_000.99999999999, 'date', false)).toBe('2023-03-16'); // the noise of a sum, not a moment
});

it('marks what a cell writes above or below the line', async () => {
  const part = (text: string, align = '') =>
    `<r><rPr>${align && `<vertAlign val="${align}"/>`}</rPr><t>${text}</t></r>`;
  const strings = `<si>${part('10')}${part('6', 'superscript')}</si>`;
  const inline = `<c r="B1" t="inlineStr"><is>${part('CO')}${part('2', 'subscript')}</is></c>`;
  expect(await rowsOf(row(1, '<c r="A1" t="s"><v>0</v></c>', inline), { strings })).toEqual(['1: 10^6 | CO2']);
});
