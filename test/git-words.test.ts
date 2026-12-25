import { describe, expect, it } from 'vitest';
import { hasAllWords } from '../src/git/words';

describe('whether a text has all the words of another', () => {
  it.each([
    ['the same text', 'mine'],
    ['more after it', 'mine, edited'],
    ['another order', 'edited: mine'],
  ])('yes, with %s', (_what, now) => {
    expect(hasAllWords('mine\n', now)).toBe(true);
  });

  it('no, when one is missing', () => {
    expect(hasAllWords('OWNER one\n', 'H\nOWNER two\n')).toBe(false);
  });

  it('no, for a text without a word', () => {
    expect(hasAllWords('---\n', '--- a line')).toBe(false);
  });
});
