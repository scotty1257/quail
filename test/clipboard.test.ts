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
});
