import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown } from '../web/src/markdown';
import { Composer, ComposerMirror } from '../web/src/views/Composer';
import { declared } from './css';

/*
 * Arabic, Hebrew and the other right-to-left scripts: words read in the direction of their own first letter, wherever
 * they stand, and code reads left to right. The browser does the work; this holds what it needs to be told.
 */

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));
/** The tags of `markup` that say a direction, in order: `p auto`, `code ltr`. */
const directions = (markup: string) =>
  [...markup.matchAll(/<([a-z0-9]+)\b[^>]*?\bdir="(\w+)"/g)].map((m) => `${m[1]} ${m[2]}`);

describe('the direction of an answer', () => {
  it('comes from each block’s own words', () => {
    expect(directions(html('مرحبا بك.\n\n## عنوان\n\nEnglish.\n\nسطر'))).toEqual([
      'p auto',
      'h2 auto',
      'p auto',
      'p auto',
    ]);
  });

  it.each([
    ['a list', '- أول بند\n- ثان', 'ul auto'],
    ['a loose list', '1. أول بند\n\n2. ثان', 'ol auto'],
    ['a nested list', '- أول\n  - داخل', 'ul auto'],
    ['a quote', '> اقتباس\n>\n> - بند', 'blockquote auto'],
    ['a table', '| اسم | قيمة |\n|---|---|\n| أ | ب |', 'div auto'],
  ])('puts the numbers, the bar and the first column of %s on the side its words start from', (_, text, outer) => {
    // The browser looks for the first letter past anything that has a dir of its own, so only the outermost block of
    // a list, a quote or a table has one: with one on each paragraph inside, a list of them would find no letter.
    expect(directions(html(text))).toEqual([outer]);
  });

  it('goes by the words after inline code or math at the start, not by the code', () => {
    // What has a dir of its own is passed over, and is set apart, so the brackets of foo() stay on their side.
    expect(directions(html('`foo()` يشغل الاختبارات'))).toEqual(['p auto', 'code ltr']);
    expect(directions(html('$x^2$ معادلة'))).toEqual(['p auto', 'span ltr']);
  });

  it('leaves a code block and display math left to right, in a right-to-left list too', () => {
    expect(directions(html('```js\nconst x = 1;\n```'))).toEqual(['div ltr']);
    expect(directions(html('- أول\n\n  ```js\n  f();\n  ```'))).toEqual(['ul auto', 'div ltr']);
    expect(directions(html('$$\nx^2\n$$'))).toEqual(['div ltr']);
  });
});

describe('the message box', () => {
  it('takes its direction from what is typed in it', () => {
    const connection = { request: (() => new Promise(() => {})) as never };
    const box = renderToStaticMarkup(createElement(Composer, { connection, onError: () => {} }));
    expect(directions(box)).toEqual(['textarea auto']);
  });

  it('keeps the copy behind a message that holds code in the box’s own direction, line by line', () => {
    const copy = renderToStaticMarkup(createElement(ComposerMirror, { text: 'اشرح:\n```js\nf();\n```' }));
    expect(directions(copy)).toEqual(['div auto']);
    // A text box with dir="auto" takes each line's direction from that line; the copy has to be told to.
    for (const part of ['.composer-mirror', '.composer-code']) {
      expect(declared(part, 'unicode-bidi'), part).toBe('plaintext');
    }
  });
});

describe('words outside a block that finds its own direction', () => {
  it.each([
    // Inside an answer's list, quote or table, each piece still reads in its own direction.
    '.md p',
    '.md li',
    '.md th',
    '.md td',
    // Every other box the owner types in: a fact, a note on an approval, a search, a new name.
    'input',
    'textarea',
    // What the owner and the model wrote, and what is named after it.
    '.user-bubble',
    '.queued-edit',
    '.thinking-text',
    '.mark-line-text',
    '.approval-question',
    '.question-option span',
    '.question-tick label',
    '.answered-ask',
    '.answered-card > p',
    '.answered-note',
    '.chat-name',
    '.shell-title',
    '.shell-recent-title > *',
    '.row-title',
    '.session-description',
    '.session-snippet',
  ])('%s reads in the direction of its own first letter', (selector) => {
    expect(declared(selector, 'unicode-bidi')).toBe('plaintext');
  });

  it.each([
    '.md li',
    '.md blockquote > p',
    '.md th',
    '.md td',
    '.queued-edit',
    '.mark-line-text',
    '.question-tick label',
    '.shell-recent-title > *',
    '.row-title',
    '.session-description',
    '.session-snippet',
  ])('%s, one of a list, stands on the side the rest of the list does', (selector) => {
    // Beside its number, its bar or its tick box, whatever its own direction: an English item in an Arabic list.
    // Chromium knows this value by its prefixed name only.
    expect(declared(selector, 'text-align')).toBe('-webkit-match-parent');
  });

  it('keeps the code in a right-to-left list at the left', () => {
    expect(declared('.code-block', 'text-align')).toBe('start');
  });

  it('puts a right-to-left paragraph, held to the reading measure, at the right with the lists and tables', () => {
    expect(declared('.assistant .md > :dir(rtl)', 'margin-inline-end')).toBe('auto');
  });
});
