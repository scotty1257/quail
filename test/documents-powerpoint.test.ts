import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDocument } from '../src/documents';
import { tempDir } from './helpers';
import { box, pptx, type TestSlide } from './office-files';

/** What quail makes of a presentation with these slides, as lines. */
async function linesOf(slides: TestSlide[]): Promise<string[]> {
  const path = join(tempDir('powerpoint'), 'file');
  const bytes = pptx(slides);
  writeFileSync(path, bytes);
  const signal = new AbortController().signal;
  const opened = await openDocument(path, { name: 'file', size: bytes.length, signal });
  if (!opened || 'picture' in opened) throw new Error('not read as a document');
  expect(opened.what).toBe(`a PowerPoint presentation with ${slides.length} slide${slides.length === 1 ? '' : 's'}`);
  return opened.lines;
}

it('gives the slides in the order they are shown, with their notes', async () => {
  const lines = await linesOf([
    {
      boxes: box('title', 'Plans') + box('body', 'First', 'Second') + box('sldNum', '1'),
      notes: box('sldImg') + box('body', 'Say hello.', 'Then start.') + box('sldNum', '1'),
    },
    { boxes: box('ctrTitle', 'Later'), isHidden: true },
    { boxes: '' },
  ]);
  expect(lines).toEqual([
    '── slide 1 of 3 ──',
    '# Plans',
    'First',
    'Second',
    'Notes:',
    'Say hello.',
    'Then start.',
    '── slide 2 of 3 (hidden) ──',
    '# Later',
    '── slide 3 of 3 ──',
    '(This slide has no text.)',
  ]);
});

it('indents bullets below others, reads tables, and says where a picture or a chart is', async () => {
  const text = (words: string, level = 0) =>
    `<a:p><a:pPr lvl="${level}"/><a:r><a:t>${words}</a:t></a:r><a:br/><a:r><a:t>more</a:t></a:r></a:p>`;
  const cell = (words: string) => `<a:tc><a:txBody><a:p><a:r><a:t>${words}</a:t></a:r></a:p></a:txBody></a:tc>`;
  const frame = (type: string, inside = '') =>
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="x"/></p:nvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/${type}">${inside}</a:graphicData></a:graphic></p:graphicFrame>`;
  const table = `<a:tbl><a:tr>${cell('Year')}${cell('Sum')}</a:tr><a:tr>${cell('2026')}${cell('5|6')}</a:tr></a:tbl>`;
  const picture = '<p:pic><p:nvPicPr><p:cNvPr id="5" name="x" descr="A quail"/></p:nvPicPr></p:pic>';
  const lines = await linesOf([
    { boxes: box(undefined, text('Top'), text('Below', 1)) + frame('table', table) + frame('chart') + picture },
  ]);
  expect(lines.slice(1)).toEqual([
    'Top',
    'more',
    '  - Below',
    'more',
    '| Year | Sum |',
    '| --- | --- |',
    '| 2026 | 5\\|6 |',
    '[chart]',
    '[picture: A quail]',
  ]);
});

it('marks what a slide writes above or below the line, and keeps the parts of an equation apart', async () => {
  const run = (text: string, props = '') => `<a:r><a:rPr${props}/><a:t>${text}</a:t></a:r>`;
  const up = ' baseline="30000"';
  const math =
    '<mc:AlternateContent><mc:Choice><a14:m><m:oMathPara><m:oMath><m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f></m:oMath></m:oMathPara></a14:m></mc:Choice><mc:Fallback><a:r><a:t>12</a:t></a:r></mc:Fallback></mc:AlternateContent>';
  const boxes = box(
    'body',
    `<a:p>${run('10')}${run('6', up)}${run(' of CO')}${run('2', ' baseline="-25000"')}<a:fld><a:t>, 2027</a:t></a:fld></a:p>`,
    `<a:p>${run('half is ')}${math}</a:p>`,
  );
  expect(await linesOf([{ boxes }])).toEqual(['── slide 1 of 1 ──', '10^6 of CO2, 2027', 'half is (1)/(2)']);
});

it('goes on after a slide with much text, which is counted once', async () => {
  const words = Array.from({ length: 28_000 }, () => 'some words that fill a line of a long slide '.repeat(2).trim());
  const lines = await linesOf([{ boxes: box('body', ...words) }, { boxes: box('body', 'After the long one') }]);
  expect(lines.join('\n').length).toBeGreaterThan(2_400_000);
  expect(lines.at(-1)).toBe('After the long one');
});
