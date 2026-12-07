import { describe, expect, it } from 'vitest';
import {
  backspace,
  cursorLeft,
  cursorRight,
  deleteForward,
  inputDisplay,
  lineStart,
  verticalMove,
  wordLeft,
  wordRight,
} from '../src/ui/textedit';

const family = '👨‍👩‍👧';
const thumb = '👍🏽';
const flag = '🇯🇵';
const accent = 'é';

describe('editing by grapheme', () => {
  it('backspace removes a whole emoji, flag or accented letter', () => {
    for (const g of [family, thumb, flag, accent]) {
      const s = `a${g}`;
      expect(backspace(s, s.length)).toEqual({ value: 'a', cursor: 1 });
    }
  });
  it('forward delete removes the grapheme after the cursor', () => {
    for (const g of [family, thumb, flag, accent]) {
      expect(deleteForward(`a${g}b`, 1)).toEqual({ value: 'ab', cursor: 1 });
    }
    expect(deleteForward('ab', 2)).toEqual({ value: 'ab', cursor: 2 });
  });
  it('arrows step over a whole cluster', () => {
    const s = `a${family}b`;
    expect(cursorRight(s, 1)).toBe(1 + family.length);
    expect(cursorLeft(s, 1 + family.length)).toBe(1);
    expect(cursorLeft(s, 0)).toBe(0);
    expect(cursorRight(s, s.length)).toBe(s.length);
  });
  it('word moves keep accents on their letters', () => {
    const s = `${accent}tude caf${accent} x`;
    expect(wordRight(s, 0)).toBe(`${accent}tude`.length);
    expect(wordLeft(s, `${accent}tude caf${accent}`.length)).toBe(`${accent}tude `.length);
  });
  it('backspace and delete take a paste chip whole', () => {
    const chip = '[pasted #1 · 9 lines]';
    expect(backspace(`x${chip}`, 1 + chip.length)).toEqual({ value: 'x', cursor: 1 });
    expect(deleteForward(`x${chip}y`, 1)).toEqual({ value: 'xy', cursor: 1 });
  });
  it('up and down keep the column in graphemes', () => {
    const s = `${family}${family}x\nabcd`;
    const c = verticalMove(s, `${family}${family}`.length, 1);
    expect(c).toBe(s.indexOf('\n') + 3);
    expect(verticalMove(s, s.indexOf('\n') + 1 + 1, -1)).toBe(family.length);
  });
});

describe('lines that start with a blank line', () => {
  it('lineStart of the first position is 0, not the newline at index 0', () => {
    expect(lineStart('\nabc', 0)).toBe(0);
    expect(lineStart('\nabc', 1)).toBe(1);
  });
  it('up from the second line goes to the blank first line', () => {
    expect(verticalMove('\nabc', 1, -1)).toBe(0);
    expect(verticalMove('\n\nxy', 2, -1)).toBe(1);
  });
});

describe('input display', () => {
  it('shows tabs as spaces to the next stop and keeps the cursor on the tab', () => {
    expect(inputDisplay('a\tb', 3)).toEqual({ before: 'a   b', at: ' ', after: '' });
    expect(inputDisplay('a\tb', 1)).toEqual({ before: 'a', at: ' ', after: '  b' });
  });
  it('puts the cursor on a whole grapheme', () => {
    expect(inputDisplay(`a${thumb}b`, 1)).toEqual({ before: 'a', at: thumb, after: 'b' });
  });
  it('shows a newline under the cursor as a space and keeps the line break', () => {
    expect(inputDisplay('ab\ncd', 2)).toEqual({ before: 'ab', at: ' ', after: '\ncd' });
  });
});
