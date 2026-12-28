import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDocument } from '../src/documents';
import { tempDir } from './helpers';
import { docx, para, run } from './office-files';

/** What quail makes of a Word document with this body, as lines. */
async function linesOf(body: string, parts?: Record<string, string>): Promise<string[]> {
  const path = join(tempDir('word'), 'file');
  const bytes = docx(body, parts);
  writeFileSync(path, bytes);
  const signal = new AbortController().signal;
  const opened = await openDocument(path, { name: 'file', size: bytes.length, signal });
  if (!opened || 'picture' in opened) throw new Error('not read as a document');
  expect(opened.what).toBe('a Word document');
  return opened.lines;
}

const style = (id: string, name: string, inside = '') =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${inside}</w:style>`;
const styled = (id: string, text: string) => para(text, `<w:pStyle w:val="${id}"/>`);
const listed = (list: number, level: number, text: string) =>
  para(text, `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${list}"/></w:numPr>`);
const level = (at: number, format: string, text: string, start = 1) =>
  `<w:lvl w:ilvl="${at}"><w:start w:val="${start}"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/></w:lvl>`;
const template = (id: number, levels: string) => `<w:abstractNum w:abstractNumId="${id}">${levels}</w:abstractNum>`;
const list = (id: number, of: number, inside = '') =>
  `<w:num w:numId="${id}"><w:abstractNumId w:val="${of}"/>${inside}</w:num>`;
const cell = (inside: string, props = '') => `<w:tc>${props && `<w:tcPr>${props}</w:tcPr>`}${inside}</w:tc>`;
const row = (...cells: string[]) => `<w:tr>${cells.join('')}</w:tr>`;

describe('a Word document as text', () => {
  it('has a line for each paragraph, with its tabs and line breaks, and none for an empty one', async () => {
    const body =
      para('Dear <Ann> & co', '<w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs>').replace(
        '<Ann> & co',
        '&lt;Ann&gt; &amp; co&#8217;s',
      ) +
      para('') +
      para(`${run('Name')}<w:r><w:tab/></w:r>${run('Bob')}<w:r><w:br/></w:r>${run('Street 1')}`) +
      para(`${run('re')}<w:r><w:noBreakHyphen/></w:r>${run('sign')}`);
    expect(await linesOf(body)).toEqual(['Dear <Ann> & co’s', 'Name\tBob', 'Street 1', 're-sign']);
  });

  it('knows headings by their style in any language, by a style based on one, and by their outline level', async () => {
    const styles =
      style('Titel', 'Title') +
      style('berschrift1', 'heading 1') +
      style('Kapitel', 'Kapitel', '<w:basedOn w:val="berschrift1"/>') +
      style('Loop', 'Loop', '<w:basedOn w:val="Loop"/>') +
      style('Plain', 'TOC Heading', '<w:basedOn w:val="berschrift1"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr>');
    const body =
      styled('Titel', 'Report') +
      styled('berschrift1', 'One') +
      styled('Kapitel', 'Two') +
      para('Three', '<w:outlineLvl w:val="2"/>') +
      styled('Plain', 'Contents') +
      styled('Loop', 'Text') +
      styled('Gone', 'More');
    expect(await linesOf(body, { styles })).toEqual([
      '# Report',
      '# One',
      '# Two',
      '### Three',
      'Contents',
      'Text',
      'More',
    ]);
  });

  it('counts lists as Word does, and indents the ones inside others', async () => {
    const numbering =
      template(1, level(0, 'decimal', '%1.') + level(1, 'lowerLetter', '(%2)') + level(2, 'upperRoman', '%1.%3')) +
      template(2, level(0, 'bullet', '\uf0b7') + level(1, 'bullet', 'o')) +
      list(1, 1) +
      list(2, 2) +
      list(3, 1, '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/></w:lvlOverride>');
    const body =
      listed(1, 0, 'first') +
      listed(1, 1, 'a') +
      listed(1, 1, 'b') +
      listed(1, 2, 'deep') +
      listed(1, 0, 'second') +
      listed(1, 1, 'a again') +
      listed(2, 0, 'dot') +
      listed(2, 1, 'dot below') +
      listed(3, 0, 'fifth') +
      listed(3, 0, 'sixth') +
      listed(0, 0, 'not in a list') +
      listed(9, 0, 'in a list the file does not have');
    expect(await linesOf(body, { numbering })).toEqual([
      '1. first',
      '  (a) a',
      '  (b) b',
      '    1.I deep',
      '2. second',
      '  (a) a again',
      '- dot',
      '  - dot below',
      '5. fifth',
      '6. sixth',
      'not in a list',
      '- in a list the file does not have',
    ]);
  });

  it('puts the numbers of numbered headings before their text', async () => {
    const styles =
      style('H1', 'heading 1', '<w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>') +
      style('H2', 'heading 2', '<w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr>');
    const numbering = template(1, level(0, 'decimal', '%1') + level(1, 'decimal', '%1.%2')) + list(1, 1);
    const body = styled('H1', 'Scope') + styled('H1', 'Terms') + styled('H2', 'Payment') + styled('H2', 'Law');
    expect(await linesOf(body, { styles, numbering })).toEqual([
      '# 1 Scope',
      '# 2 Terms',
      '## 2.1 Payment',
      '## 2.2 Law',
    ]);
  });

  it('gives tables as Markdown, with wide cells keeping the others in their columns', async () => {
    const table = `<w:tbl>${row(cell(para('Item')), cell(para('Price')), cell(para('Note')))}${row(
      cell(para('A|B') + para('second line')),
      cell(para('10'), '<w:gridSpan w:val="2"/>'),
    )}${row(cell(para('')), cell(para('20')), cell(para('x')))}</w:tbl>`;
    expect(await linesOf(para('Before') + table + para('After'))).toEqual([
      'Before',
      '| Item | Price | Note |',
      '| --- | --- | --- |',
      '| A\\|B<br>second line | 10 |  |',
      '|  | 20 | x |',
      'After',
    ]);
  });

  it('reads a table that is only a frame as plain text, and one inside a cell', async () => {
    const frame = `<w:tbl>${row(cell(para('One') + para('Two')))}</w:tbl>`;
    const inner = `<w:tbl>${row(cell(para('x')), cell(para('y')))}</w:tbl>`;
    const outer = `<w:tbl>${row(cell(para('left')), cell(inner + para('')))}</w:tbl>`;
    const lines = await linesOf(frame + outer);
    expect(lines.slice(0, 2)).toEqual(['One', 'Two']);
    expect(lines[2]).toMatch(/^\| left \| .*x.*y.* \|$/);
  });

  it('leaves out what was deleted or moved away with changes tracked', async () => {
    const del = (inside: string) => `<w:del w:id="1" w:author="B">${inside}</w:del>`;
    const body =
      para(
        `${run('We pay ')}${del('<w:r><w:delText>100</w:delText></w:r>')}<w:ins w:id="2">${run('200')}</w:ins>${run(' now')}`,
        '<w:pPrChange w:id="3"><w:pPr><w:pStyle w:val="H1"/></w:pPr></w:pPrChange>',
      ) +
      para(`<w:moveFrom w:id="4">${run('Moved')}</w:moveFrom>`) +
      para(`<w:moveTo w:id="5">${run('Moved')}</w:moveTo>`) +
      `<w:tbl><w:tr><w:trPr><w:del w:id="6"/></w:trPr>${cell(para(del('<w:r><w:delText>gone</w:delText></w:r>')))}${cell(para(''))}</w:tr>${row(cell(para('kept')), cell(para('too')))}</w:tbl>`;
    expect(await linesOf(body, { styles: style('H1', 'heading 1') })).toEqual([
      'We pay 200 now',
      'Moved',
      '| kept | too |',
      '| --- | --- |',
    ]);
  });

  it('reads a text box once, and says where a picture or a chart is', async () => {
    const drawing = (type: string, inside = '', description = '') =>
      `<w:drawing><wp:inline><wp:docPr id="1" name="x"${description && ` descr="${description}"`}/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/${type}">${inside}</a:graphicData></a:graphic></wp:inline></w:drawing>`;
    const boxed = `<w:txbxContent>${para('In the box')}</w:txbxContent>`;
    const body =
      para(
        `${run('Around')}<mc:AlternateContent><mc:Choice>${drawing('wordprocessingShape', boxed)}</mc:Choice><mc:Fallback><w:pict>${boxed}</w:pict></mc:Fallback></mc:AlternateContent>`,
      ) +
      para(`<w:r>${drawing('picture', '', 'Our&#10;office')}</w:r>`) +
      para(`<w:r>${drawing('chart')}</w:r>`);
    expect(await linesOf(body)).toEqual(['In the box', 'Around', '[picture: Our office]', '[chart]']);
  });

  it('gives footnotes and endnotes after the text, and says that there are comments', async () => {
    const note = (kind: string, id: number, text: string, type = '') =>
      `<w:${kind}${type && ` w:type="${type}"`} w:id="${id}">${para(text)}</w:${kind}>`;
    const body = para(
      `${run('Sure')}<w:r><w:footnoteReference w:id="2"/></w:r>${run(' it is')}<w:r><w:endnoteReference w:id="1"/></w:r>`,
    );
    const lines = await linesOf(body, {
      footnotes: note('footnote', -1, 'line', 'separator') + note('footnote', 2, 'Not that sure.'),
      endnotes: note('endnote', 1, 'See page 4.'),
      comments: '',
    });
    expect(lines).toEqual([
      'Sure[^2] it is[^e1]',
      '[^2]: Not that sure.',
      '[^e1]: See page 4.',
      "(This document also has comments, which quail doesn't show.)",
    ]);
  });

  it('goes on in the next line where a paragraph is very long, so that all of it can be read', async () => {
    const words = Array.from({ length: 1000 }, (_, i) => `word${i}`).join(' ');
    const lines = await linesOf(para(words));
    expect(lines.length).toBeGreaterThan(3);
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(2000);
    expect(lines.join(' ')).toBe(words);
  });
});

it('goes on after a long table, whose text is counted once', async () => {
  const cell = `<w:tc>${para('some words that fill a cell of a long table '.repeat(2).trim())}</w:tc>`;
  const table = `<w:tbl>${`<w:tr>${cell.repeat(6)}</w:tr>`.repeat(5500)}</w:tbl>`;
  const lines = await linesOf(table + para('After the table'));
  expect(lines.join('\n').length).toBeGreaterThan(2_800_000);
  expect(lines.at(-1)).toBe('After the table');
});

describe('numbers that a Word document writes above or below the line', () => {
  const raised = (text: string, props: string) =>
    `<w:r><w:rPr>${props}</w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
  const up = (text: string) => raised(text, '<w:vertAlign w:val="superscript"/>');
  const down = (text: string) => raised(text, '<w:vertAlign w:val="subscript"/>');

  it('are marked, so that 10 to the 6th is not 106', async () => {
    const body =
      para(run('10') + up('6') + run(' cells')) +
      para(run('10') + up('-') + up('3') + run('m')) +
      para(run('x') + up('n+1') + run(' and H') + down('2') + run('O')) +
      para(run('2') + up('3') + run('5')) +
      para(run('the 1') + up('st') + run(' of May'));
    expect(await linesOf(body)).toEqual(['10^6 cells', '10^-3 m', 'x^(n+1) and H2O', '2^3 5', 'the 1st of May']);
  });

  it('are left as they are where that can be read in one way only', async () => {
    const plain = {
      CO2: run('CO') + down('2'),
      C6H12O6: run('C') + down('6') + run('H') + down('12') + run('O') + down('6'),
      'x1 + x2 = 8': run('x') + down('1') + run(' + x') + down('2') + run(' = 8'),
      'PM2.5': run('PM') + down('2.5'),
      'SO4^(2-)': run('SO') + down('4') + up('2-'),
      'le 1er mai': run('le 1') + up('er') + run(' mai'),
      'le 2e jour': run('le 2') + up('e') + run(' jour'),
      'the 22nd': run('the 22') + up('nd'),
    };
    const marked = {
      'log_2 8': run('log') + down('2') + run('8'),
      '101_2': run('101') + down('2'),
      v_max: run('v') + down('max'),
      '20 m^2': run('20 m') + up('2'),
      'x^12': run('x') + up('12'),
      'T2^eff': run('T') + down('2') + up('eff'),
      '2^n': run('2') + up('n'), // 2n is another number
    };
    const wanted = { ...plain, ...marked };
    expect(
      await linesOf(
        Object.values(wanted)
          .map((runs) => para(runs))
          .join(''),
      ),
    ).toEqual(Object.keys(wanted));
  });

  it('are known by their style too, and a mark of a note there stays a mark of a note', async () => {
    const styles =
      '<w:style w:type="character" w:styleId="Up"><w:name w:val="Up"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>';
    const body = para(
      `${run('10')}${raised('9', '<w:rStyle w:val="Up"/>')}${run('.')}<w:r><w:rPr><w:rStyle w:val="Up"/></w:rPr><w:footnoteReference w:id="2"/></w:r>`,
    );
    const footnotes = `<w:footnote w:id="2">${para('Source')}</w:footnote>`;
    expect(await linesOf(body, { styles, footnotes })).toEqual(['10^9.[^2]', '[^2]: Source']);
    // Until its change is accepted, this 6 stood on the line before.
    const changed = raised('6', '<w:rPrChange><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:rPrChange>');
    expect(await linesOf(para(run('10') + changed))).toEqual(['106']);
  });
});

describe('an equation in a Word document', () => {
  const t = (text: string) => `<m:r><w:rPr><w:i/></w:rPr><m:t>${text}</m:t></m:r>`;
  const math = (inside: string) => `<m:oMath>${inside}</m:oMath>`;
  const part = (name: string, inside: string) => `<m:${name}>${inside}</m:${name}>`;
  const e = (inside: string) => part('e', inside);
  const equation = async (inside: string) => (await linesOf(para(run('y = ') + math(inside))))[0];

  it('keeps its fractions, powers, indices and roots apart', async () => {
    expect(await equation(part('f', part('num', t('1')) + part('den', t('2'))))).toBe('y = (1)/(2)');
    expect(await equation(part('sSup', e(t('x')) + part('sup', t('2'))) + t('3'))).toBe('y = x^2 3');
    expect(await equation(part('sSup', e(t('a+b')) + part('sup', t('n+1'))))).toBe('y = (a+b)^(n+1)');
    expect(await equation(part('sSub', e(t('v')) + part('sub', t('10'))))).toBe('y = v_10');
    expect(await equation(part('sSubSup', e(t('v')) + part('sub', t('1')) + part('sup', t('2'))))).toBe('y = v_1^2');
    expect(await equation(part('rad', `<m:radPr><m:degHide m:val="1"/></m:radPr>${part('deg', '')}${e(t('2'))}`))).toBe(
      'y = sqrt(2)',
    );
    expect(await equation(part('rad', part('deg', t('3')) + e(t('8'))))).toBe('y = root(3, 8)');
  });

  it('keeps its sums, brackets, functions, limits and matrices apart', async () => {
    const sum = `<m:naryPr><m:chr m:val="∑"/></m:naryPr>${part('sub', t('i=1'))}${part('sup', t('10'))}${e(t('i'))}`;
    expect(await equation(part('nary', sum))).toBe('y = ∑_(i=1)^10 (i)');
    expect(await equation(part('nary', part('sub', t('0')) + part('sup', t('1')) + e(t('x'))))).toBe('y = ∫_0^1 (x)');
    expect(await equation(part('d', e(t('1')) + e(t('2'))))).toBe('y = (1|2)');
    const braces = '<m:dPr><m:begChr m:val="{"/><m:endChr m:val=""/></m:dPr>';
    expect(await equation(part('d', braces + e(part('eqArr', e(t('1')) + e(t('2'))))))).toBe('y = {1; 2');
    expect(await equation(part('func', part('fName', t('sin')) + e(t('30'))))).toBe('y = sin(30)');
    const lim = part('limLow', e(t('lim')) + part('lim', t('x→0')));
    expect(await equation(part('func', part('fName', lim) + e(t('x'))))).toBe('y = lim_(x→0)(x)');
    const row = (...cells: string[]) => part('mr', cells.map((c) => e(t(c))).join(''));
    expect(await equation(part('m', row('1', '2') + row('3', '4')))).toBe('y = [1, 2; 3, 4]');
  });

  it('says where it has something quail does not know, and never runs its digits together', async () => {
    const UNKNOWN = "[a part of an equation that quail can't show]";
    expect(await equation(t('4') + part('new', e(t('1')) + e(t('2'))) + t('5'))).toBe(`y = 4 ${UNKNOWN} 5`);
    const binomial = `<m:fPr><m:type m:val="noBar"/></m:fPr>${part('num', t('5'))}${part('den', t('2'))}`;
    expect(await equation(part('f', binomial))).toBe('y = (5 over 2)');
    let deep = t('1');
    for (let i = 0; i < 300; i++) deep = part('f', part('num', deep) + part('den', t('2')));
    expect(await equation(deep)).toContain(UNKNOWN);
  });
});

it('a row of a Word table that starts or ends further in keeps its cells in their columns', async () => {
  const short = `<w:tr><w:trPr><w:gridBefore w:val="1"/><w:gridAfter w:val="1"/></w:trPr>${cell(para('2025'))}</w:tr>`;
  const table = `<w:tbl>${row(cell(para('Item')), cell(para('2024')), cell(para('2025')))}${short}</w:tbl>`;
  expect(await linesOf(table)).toEqual(['| Item | 2024 | 2025 |', '| --- | --- | --- |', '|  | 2025 |  |']);
});

it('a list that changes a level of its template goes by its own', async () => {
  const numbering =
    template(1, level(0, 'decimal', '%1.') + level(1, 'decimal', '%1.%2')) +
    list(1, 1) +
    list(
      2,
      1,
      `<w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/>${level(0, 'upperLetter', '%1)', 1)}</w:lvlOverride>`,
    );
  const body = listed(1, 0, 'one') + listed(2, 0, 'five') + listed(2, 1, 'below') + listed(2, 0, 'six');
  expect(await linesOf(body, { numbering })).toEqual(['1. one', 'E) five', '  E.1 below', 'F) six']);
});

describe('what stands around the text of a Word document', () => {
  it('its headers and footers are given once each, and said to be that', async () => {
    const parts = { styles: '', header: para('ACME, confidential'), footer: `${para('Page 1')}${para('Draft')}` };
    const same = '<w:sectPr><w:headerReference w:type="default" r:id="rId2"/></w:sectPr>';
    const lines = await linesOf(para('Text') + same + same, parts);
    expect(lines).toEqual(['Text', 'Header: ACME, confidential', 'Footer:', 'Page 1', 'Draft']);
    expect(await linesOf(para('Text'), { header: para('') })).toEqual(['Text']);
  });

  it('a part of another file in it is said to be there', async () => {
    expect(await linesOf(`${para('Before')}<w:altChunk r:id="rId9"/>${para('After')}`)).toEqual([
      'Before',
      "[content from another file, which quail doesn't show]",
      'After',
    ]);
  });
});
