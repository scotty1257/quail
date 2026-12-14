import { describe, expect, it } from 'vitest';
import { dictationKey, insertSpoken } from '../web/src/composer';

describe('dictated words in the composer', () => {
  it('land at the caret, spaced from the words around them, with the caret after them', () => {
    expect(insertSpoken('', { start: 0, end: 0 }, ' hello there ')).toEqual({ value: 'hello there', caret: 11 });
    expect(insertSpoken('Say:', { start: 4, end: 4 }, 'hi')).toEqual({ value: 'Say: hi', caret: 7 });
    expect(insertSpoken('ab', { start: 1, end: 1 }, 'x')).toEqual({ value: 'a x b', caret: 3 });
    expect(insertSpoken('a  b', { start: 2, end: 2 }, 'x')).toEqual({ value: 'a x b', caret: 3 });
  });

  it('replace a selection, and change nothing when nothing was heard', () => {
    expect(insertSpoken('one two three', { start: 4, end: 7 }, 'six')).toEqual({ value: 'one six three', caret: 7 });
    expect(insertSpoken('keep', { start: 2, end: 2 }, '  ')).toEqual({ value: 'keep', caret: 2 });
  });
});

describe('keys while the mic records', () => {
  const key = (k: string, o: Partial<{ shiftKey: boolean; composing: boolean }> = {}) => ({
    key: k,
    shiftKey: false,
    composing: false,
    ...o,
  });

  it('Enter stops and writes it down, Escape cancels', () => {
    expect(dictationKey(key('Enter'), 'recording')).toBe('stop');
    expect(dictationKey(key('Escape'), 'recording')).toBe('cancel');
    expect(dictationKey(key('Escape'), 'starting')).toBe('cancel');
  });

  it('leaves keys alone when not recording, with Shift+Enter, and while an input method composes', () => {
    expect(dictationKey(key('Enter'), 'idle')).toBeUndefined();
    expect(dictationKey(key('Escape'), 'transcribing')).toBeUndefined();
    expect(dictationKey(key('Enter', { shiftKey: true }), 'recording')).toBeUndefined();
    expect(dictationKey(key('Enter', { composing: true }), 'recording')).toBeUndefined();
    expect(dictationKey(key('a'), 'recording')).toBeUndefined();
  });
});
