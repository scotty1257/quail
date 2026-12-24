import { describe, expect, it } from 'vitest';
import { extractImages, namedPaths, readImageMentions } from '../src/attachments';
import type { Rules } from '../src/settings';
import { mentionsIn, pathsIn } from '../src/util/pathwords';
import { tempDir } from './helpers';

const noRules: Rules = { allow: [], deny: [], ask: [] };

/** The patterns the scanner stands in for: right, but they fail on a very long word (V8 keeps a step per character). */
const SPACE = ' \\t\\n\\r\\f\\v';
const CHARS = `(?:[^${SPACE}\\\\]|\\\\.)`;
const PATHS = new RegExp(`'([^']+)'|"([^"]+)"|(${CHARS}+)`, 'g');
const MENTIONS = new RegExp(`(^|[${SPACE}])@(${CHARS}+)`, 'g');

/** Repeatable "random" numbers below `n`, so a failure names a text that fails again. */
function dice(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * n);
  };
}

describe('the words of a message that could be paths', () => {
  it('are the ones the patterns find, in any mix of quotes, spaces, backslashes and mentions', () => {
    const roll = dice(498);
    const pieces = [
      'a',
      'b.png',
      ' ',
      '\n',
      '\t',
      '\r',
      '\u2028',
      '\u202f',
      '\\',
      '\\ ',
      "'",
      '"',
      '@',
      '(',
      ')',
      '.',
      '🐦',
    ];
    for (let n = 0; n < 20_000; n++) {
      const text = Array.from({ length: 1 + roll(12) }, () => pieces[roll(pieces.length)]).join('');
      const paths = [...text.matchAll(PATHS)].map((m) => ({
        start: m.index,
        end: m.index + m[0].length,
        raw: m[1] ?? m[2] ?? m[3],
      }));
      expect([...pathsIn(text)], JSON.stringify(text)).toEqual(paths);
      const mentions = [...text.matchAll(MENTIONS)].map((m) => ({ start: m.index + m[1].length, raw: m[2] }));
      expect([...mentionsIn(text)], JSON.stringify(text)).toEqual(mentions);
    }
  });

  // `curl … | quail -p "what is this"` with 10 MB of base64: "Maximum call stack size exceeded".
  it.each([
    ['one unbroken word', 'a'.repeat(12e6)],
    ['a quote that never closes', `it 's ${'so '.repeat(4e6)}`],
    ['escaped characters', '\\ '.repeat(6e6)],
    ['a word full of quotes', `a${'"'.repeat(12e6)}b`],
    ['blank space', ' '.repeat(12e6)],
  ])('are found in a very long text: %s', (_what, filler) => {
    const long = `see @notes.md ${filler} x shot.png`;
    const cwd = tempDir('pathwords');
    expect([...namedPaths(long)]).toEqual(expect.arrayContaining(['notes.md', 'shot.png']));
    expect(() => extractImages(long, cwd, noRules)).not.toThrow();
    expect(() => readImageMentions(long, cwd, noRules)).not.toThrow();
  });
});
