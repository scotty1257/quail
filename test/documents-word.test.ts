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
