import { describe, expect, it } from 'vitest';
import { complete, rankCommands } from '../src/ui/complete';
import { listWindow } from '../src/ui/viewport';

const many: [string, string][] = Array.from({ length: 37 }, (_, i) => [
  `/cmd${String(i).padStart(2, '0')}`,
  `does ${i}`,
]);

const cmds: [string, string][] = [
  ['/help', 'list the commands'],
  ['/model', 'choose the model for this mode'],
  ['/mode', 'switch mode'],
  ['/connect', 'add an API key for a provider'],
  ['/automode', 'turn auto mode on or off'],
  ['/clear', 'start a new conversation'],
];

describe('slash-command completion', () => {
  it('returns every command for a bare slash, so the 30th is reachable', () => {
    const c = complete('/', 1, many, []);
    expect(c?.items).toHaveLength(37);
    expect(c?.items[29].label).toBe('/cmd29');
  });
});

describe('rankCommands', () => {
  const names = (q: string) => rankCommands(q, cmds).map(([c]) => c);

  it('puts name prefixes first, then names containing the text, then help text', () => {
    expect(names('/mode')).toEqual(['/model', '/mode', '/automode']);
  });

  it('finds commands by their help text', () => {
    expect(names('/key')).toEqual(['/connect']);
    expect(names('/switch')).toEqual(['/mode']);
    expect(names('/on')).toEqual(['/connect', '/automode', '/clear']);
  });

  it('keeps the given order within a group and lists each command once', () => {
    expect(names('/mod')).toEqual(['/model', '/mode', '/automode']);
  });

  it('matches only prefixes for a single letter, which would otherwise match almost everything', () => {
    expect(names('/c')).toEqual(['/connect', '/clear']);
    expect(names('/')).toEqual(cmds.map(([c]) => c));
  });

  it('ignores case', () => {
    expect(names('/KEY')).toEqual(['/connect']);
  });
});

describe('listWindow', () => {
  it('starts at the top', () => {
    expect(listWindow(0, 0, 37, 8)).toBe(0);
    expect(listWindow(0, 7, 37, 8)).toBe(0);
  });

  it('scrolls down just enough to show the selection', () => {
    expect(listWindow(0, 8, 37, 8)).toBe(1);
    expect(listWindow(1, 15, 37, 8)).toBe(8);
  });

  it('keeps the window still while the selection moves inside it', () => {
    expect(listWindow(10, 14, 37, 8)).toBe(10);
    expect(listWindow(10, 10, 37, 8)).toBe(10);
  });

  it('scrolls up just enough when the selection moves above the window', () => {
    expect(listWindow(10, 9, 37, 8)).toBe(9);
  });

  it('follows a wrap from the last row to the first and back', () => {
    expect(listWindow(29, 0, 37, 8)).toBe(0);
    expect(listWindow(0, 36, 37, 8)).toBe(29);
  });

  it('never leaves blank rows at the bottom and handles short lists', () => {
    expect(listWindow(35, 36, 37, 8)).toBe(29);
    expect(listWindow(5, 2, 4, 8)).toBe(0);
    expect(listWindow(0, 0, 0, 8)).toBe(0);
  });
});
