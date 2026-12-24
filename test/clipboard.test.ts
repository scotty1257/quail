import { describe, expect, it } from 'vitest';
import { pickCopy } from '../src/ui/clipboard';

const answer = 'Here:\n```ts\nconst a = 1;\n```\nand\n```\nx\ny\n```';

describe('pickCopy', () => {
  it('copies the whole answer with no argument', () => {
    expect(pickCopy(answer, '')).toEqual({ kind: 'copy', text: answer, what: 'answer' });
  });
  it('copies the last code block for `code`, and block n for a number', () => {
    expect(pickCopy(answer, 'code')).toEqual({ kind: 'copy', text: 'x\ny', what: 'code block 2 of 2' });
    expect(pickCopy(answer, '1')).toEqual({ kind: 'copy', text: 'const a = 1;', what: 'code block 1 of 2' });
  });
  it('says how many blocks there are when n is out of range', () => {
    expect(pickCopy(answer, '3')).toEqual({
      kind: 'info',
      text: 'The last answer has 2 code blocks — /copy list shows them',
    });
    expect(pickCopy('plain', 'code')).toEqual({ kind: 'info', text: 'The last answer has no code block' });
  });
  it('refuses a word it does not know, instead of copying the whole answer over the clipboard', () => {
    for (const word of ['nope', 'code 2', '-1', '1.5'])
      expect(pickCopy(answer, word)).toEqual({ kind: 'usage', text: 'Usage: /copy [code|<n>|list|html]' });
  });
  it('lists the blocks with their language, length and first line', () => {
    const pick = pickCopy(answer, 'list');
    expect(pick).toEqual({
      kind: 'list',
      md: [
        '**Code blocks in the last answer** — `/copy <n>` copies one',
        '',
        '1. `ts` · 1 line — `const a = 1;`',
        '2. `text` · 2 lines — `x`',
      ].join('\n'),
    });
    expect(pickCopy('plain', 'list')).toEqual({ kind: 'info', text: 'The last answer has no code blocks' });
  });
  it('keeps a four-backtick block that shows a code fence as one block', () => {
    const md = '````markdown\n# Title\n\n```sh\nnpm test\n```\n\nThe end.\n````\n';
    expect(pickCopy(md, 'code')).toMatchObject({
      kind: 'copy',
      text: '# Title\n\n```sh\nnpm test\n```\n\nThe end.',
    });
    expect(pickCopy(md, 'list')).toMatchObject({ kind: 'list' });
    expect(pickCopy(`${md}\n\`\`\`ts\nlet x;\n\`\`\`\n`, '2')).toMatchObject({ text: 'let x;' });
  });
  it('closes a fence only on a fence at least as long, and ignores a block that never closes', () => {
    expect(pickCopy('```ts\na\n`` not a fence\n```\nafter', 'code')).toMatchObject({ text: 'a\n`` not a fence' });
    expect(pickCopy('```ts\nunfinished', 'code')).toEqual({ kind: 'info', text: 'The last answer has no code block' });
  });
});
