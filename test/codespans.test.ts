import { describe, expect, it } from 'vitest';
import { codeSpans } from '../src/interaction/codespans';

describe('codeSpans', () => {
  it('cuts a line at its code, without the backticks', () => {
    expect(codeSpans('Add `clear(tasks)` to `src/store.js`')).toEqual([
      { text: 'Add ', code: false },
      { text: 'clear(tasks)', code: true },
      { text: ' to ', code: false },
      { text: 'src/store.js', code: true },
    ]);
  });

  it('keeps a backtick that opens nothing', () => {
    const plain = ['Fix the ` key', 'Empty `` here', 'Just words'];
    for (const text of plain)
      expect(
        codeSpans(text)
          .map((s) => s.text)
          .join(''),
      ).toBe(text);
    expect(plain.flatMap(codeSpans).some((s) => s.code)).toBe(false);
    expect(codeSpans('')).toEqual([]);
  });
});
