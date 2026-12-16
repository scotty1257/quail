import { describe, expect, it } from 'vitest';
import { completeMention } from '../web/src/composer';

describe('completeMention', () => {
  it('replaces only the @ token and puts the caret after the path', () => {
    const text = 'compare @REA with the changelog';
    const r = completeMention(text, { start: 8 }, 12, 'README.md');
    expect(r.value).toBe('compare @README.md with the changelog');
    expect(r.caret).toBe('compare @README.md '.length);
  });

  it('keeps a tail that does not start with a space apart from the path', () => {
    const r = completeMention('see @RE,ok', { start: 4 }, 7, 'README.md');
    expect(r.value).toBe('see @README.md ,ok');
    expect(r.caret).toBe('see @README.md '.length);
  });

  it('leaves a folder open for the next part and keeps the tail', () => {
    const r = completeMention('open @sr and more', { start: 5 }, 8, 'src/');
    expect(r.value).toBe('open @src/ and more');
    expect(r.caret).toBe('open @src/'.length);
  });
});
