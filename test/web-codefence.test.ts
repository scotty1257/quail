import { describe, expect, it } from 'vitest';
import {
  codeSegments,
  editBetween,
  fencedPaste,
  hasFence,
  indentAt,
  insideFence,
  looksLikeCode,
  outdentAt,
} from '../web/src/codefence';

const joined = (text: string) =>
  codeSegments(text)
    .map((s) => s.text)
    .join('');

describe('codeSegments', () => {
  it('cuts the text into runs whose texts are exactly the text', () => {
    for (const text of [
      'just words\nover two lines',
      'see\n```ts\nconst a = 1\n```\nafter',
      'open\n```\nstill going\n',
      '```a\none\n```\nmid\n```b\ntwo\n```',
      '',
    ]) {
      expect(joined(text)).toBe(text);
    }
  });

  it('gives prose alone one prose run', () => {
    expect(codeSegments('just words\nmore')).toEqual([{ text: 'just words\nmore', code: false }]);
  });

  it('makes fence lines code marked as fences, with no language, and the body code in the opener’s language', () => {
    expect(codeSegments('see\n```ts\nconst a = 1\n```\nafter')).toEqual([
      { text: 'see\n', code: false },
      { text: '```ts\n', code: true, fence: true },
      { text: 'const a = 1\n', code: true, lang: 'ts' },
      { text: '```\n', code: true, fence: true },
      { text: 'after', code: false },
    ]);
  });

  it('runs an unclosed fence to the end', () => {
    expect(codeSegments('a\n```\nb\nc')).toEqual([
      { text: 'a\n', code: false },
      { text: '```\n', code: true, fence: true },
      { text: 'b\nc', code: true },
    ]);
  });

  it('reads two blocks, each in its own language', () => {
    const segments = codeSegments('```a\none\n```\nmid\n```b\ntwo\n```');
    expect(segments.filter((s) => s.lang).map((s) => [s.lang, s.text])).toEqual([
      ['a', 'one\n'],
      ['b', 'two\n'],
    ]);
    expect(segments.filter((s) => !s.code).map((s) => s.text)).toEqual(['mid\n']);
  });

  it('takes ``` in the middle of a line for prose, and allows up to three spaces before a fence', () => {
    expect(codeSegments('use ``` here')).toEqual([{ text: 'use ``` here', code: false }]);
    expect(codeSegments('   ```\nx')[0]).toEqual({ text: '   ```\n', code: true, fence: true });
    expect(codeSegments('    ```\nx')).toEqual([{ text: '    ```\nx', code: false }]);
  });

  it('does not close a block on a fence line with a language, as markdown does not', () => {
    expect(codeSegments('```\na\n```ts\nb')).toEqual([
      { text: '```\n', code: true, fence: true },
      { text: 'a\n```ts\nb', code: true },
    ]);
  });
});

describe('hasFence', () => {
  it('is true for text with a fence line, and not for ``` inside a line', () => {
    expect(hasFence('see\n```ts')).toBe(true);
    expect(hasFence('```')).toBe(true);
    expect(hasFence('use ``` here')).toBe(false);
    expect(hasFence('plain')).toBe(false);
  });
});

describe('insideFence', () => {
  it('is true in the body of an open block', () => {
    expect(insideFence('```ts\nx', 8)).toBe(true);
    expect(insideFence('```ts\nx', 6)).toBe(true);
  });

  it('is true at the end of an opening fence line, so Enter starts the body', () => {
    expect(insideFence('```ts', 5)).toBe(true);
    expect(insideFence('see\n```', 7)).toBe(true);
  });

  it('is false at the start of an opening fence line and before it', () => {
    expect(insideFence('```ts', 0)).toBe(false);
    expect(insideFence('see\n```ts', 2)).toBe(false);
  });

  it('is false once the block is closed: at the end of the closing line and after it', () => {
    const text = '```ts\nx\n```\nmore';
    expect(insideFence(text, 11)).toBe(false);
    expect(insideFence(text, text.length)).toBe(false);
  });

  it('is true elsewhere on the closing line, where Enter would push the fence down a line', () => {
    const text = '```ts\nx\n```\nmore';
    expect(insideFence(text, 8)).toBe(true);
    expect(insideFence(text, 10)).toBe(true);
  });

  it('is false with no fence', () => {
    expect(insideFence('hello\nthere', 8)).toBe(false);
  });
});

describe('looksLikeCode', () => {
  it('is true for an indented function of three lines or more', () => {
    expect(looksLikeCode('function f() {\n  return 1;\n}')).toBe(true);
    expect(looksLikeCode('def f():\n    x = 1\n    return x\n')).toBe(true);
  });

  it('is false for a paragraph, a bulleted list and two lines', () => {
    expect(looksLikeCode('The first line of prose\nruns on to a second\nand ends on a third.')).toBe(false);
    expect(looksLikeCode('- milk\n- eggs\n- bread')).toBe(false);
    expect(looksLikeCode('if (a) {\n}')).toBe(false);
  });

  it('does not count blank lines against the half', () => {
    expect(looksLikeCode('const a = 1;\n\n\nconst b = 2;\nwords')).toBe(true);
  });
});

describe('fencedPaste', () => {
  const code = 'function f() {\n  return 1;\n}';

  it('wraps code pasted on an empty line in a fence', () => {
    expect(fencedPaste('', 0, code)).toBe(`\`\`\`\n${code}\n\`\`\``);
    expect(fencedPaste('see\n', 4, code)).toBe(`\`\`\`\n${code}\n\`\`\``);
  });

  it('starts the fence on a new line when the caret is mid-line, and ends it before the words after', () => {
    expect(fencedPaste('see', 3, code)).toBe(`\n\`\`\`\n${code}\n\`\`\``);
    expect(fencedPaste('see after', 4, code, 4)).toBe(`\n\`\`\`\n${code}\n\`\`\`\n`);
    expect(fencedPaste('see\nold after', 4, code, 8)).toBe(`\`\`\`\n${code}\n\`\`\`\n`);
    expect(fencedPaste('see\nafter', 4, code)).toBe(`\`\`\`\n${code}\n\`\`\`\n`);
  });

  it('drops one trailing newline of the paste, so the block has no empty last line', () => {
    expect(fencedPaste('', 0, `${code}\n`)).toBe(`\`\`\`\n${code}\n\`\`\``);
  });

  it('leaves the paste alone inside a fence, when it holds a fence, or when it is not code', () => {
    expect(fencedPaste('```\n', 4, code)).toBeUndefined();
    expect(fencedPaste('', 0, `\`\`\`\n${code}\n\`\`\``)).toBeUndefined();
    expect(fencedPaste('', 0, 'one line of words')).toBeUndefined();
    expect(fencedPaste('', 0, 'a\nb\nc')).toBeUndefined();
  });
});

describe('indentAt and outdentAt', () => {
  it('indent puts two spaces at a caret', () => {
    expect(indentAt('ab', 1, 1)).toEqual({ value: 'a  b', start: 3, end: 3 });
  });

  it('indent with a selection in one line indents that line and keeps the selection on its words', () => {
    expect(indentAt('x\nabcd', 3, 5)).toEqual({ value: 'x\n  abcd', start: 5, end: 7 });
  });

  it('indent with a selection over lines indents every line it touches, and keeps them selected', () => {
    // From the start of the first line to the start of the third: the third is not touched.
    expect(indentAt('a\nb\nc', 0, 4)).toEqual({ value: '  a\n  b\nc', start: 0, end: 8 });
    expect(indentAt('a\nb\nc', 1, 5)).toEqual({ value: '  a\n  b\n  c', start: 3, end: 11 });
  });

  it('outdent takes up to two spaces from the start of the caret’s line, and the caret back with them', () => {
    expect(outdentAt('x\n    y', 7, 7)).toEqual({ value: 'x\n  y', start: 5, end: 5 });
    expect(outdentAt('x\n y', 4, 4)).toEqual({ value: 'x\ny', start: 3, end: 3 });
  });

  it('outdent never moves the caret before its line', () => {
    expect(outdentAt('x\n    y', 3, 3)).toEqual({ value: 'x\n  y', start: 2, end: 2 });
    expect(outdentAt('    y', 0, 0)).toEqual({ value: '  y', start: 0, end: 0 });
  });

  it('outdent with a selection over lines outdents every line it touches, each by what it has', () => {
    expect(outdentAt('    a\n b\nc', 2, 10)).toEqual({ value: '  a\nb\nc', start: 0, end: 7 });
  });

  it('outdent that takes nothing leaves the text and the selection as they were', () => {
    expect(outdentAt('a\nb', 0, 3)).toEqual({ value: 'a\nb', start: 0, end: 3 });
    expect(outdentAt('x\ny', 3, 3)).toEqual({ value: 'x\ny', start: 3, end: 3 });
  });
});

describe('editBetween', () => {
  const apply = (before: string, e: { start: number; end: number; insert: string }) =>
    before.slice(0, e.start) + e.insert + before.slice(e.end);

  it('is the one range to replace, and what with, that turns one text into the other', () => {
    for (const [before, after] of [
      ['ab', 'a  b'],
      ['x\n    y', 'x\n  y'],
      ['abcd', 'a  d'],
      ['', '```\ncode\n```'],
      ['same', 'same'],
    ]) {
      expect(apply(before, editBetween(before, after))).toBe(after);
    }
    expect(editBetween('x\n y', 'x\ny')).toEqual({ start: 2, end: 3, insert: '' });
    expect(editBetween('ab', 'a  b')).toEqual({ start: 1, end: 1, insert: '  ' });
  });
});
