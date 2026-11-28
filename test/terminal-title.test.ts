import { describe, expect, it } from 'vitest';
import { terminalTitle } from '../src/ui/chrome';

describe('terminalTitle', () => {
  it('names the project folder and what quail is doing', () => {
    expect(terminalTitle('/code/shop', { busy: false, waiting: false })).toBe('quail · shop');
    expect(terminalTitle('/code/shop', { busy: true, waiting: false })).toBe('◐ quail · shop — working');
    expect(terminalTitle('/code/shop', { busy: true, waiting: true })).toBe('⏸ quail · shop — waiting for you');
  });
  it('strips control characters from the folder name, so a path cannot end the title escape', () => {
    expect(terminalTitle('/code/a\x07b\x1b]0;x', { busy: false, waiting: false })).toBe('quail · ab]0;x');
  });
});
