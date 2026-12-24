import { describe, expect, it } from 'vitest';
import { breaksBlocks } from '../src/tools/blocks';
import { applyEdit } from '../src/tools/edit';

/** A line of a made-up Python file: how many blocks it is in, and its text ('' is a blank line). */
type Line = { level: number; text: string };

/** The same numbers on every run, so a failure can be looked at again. */
function randomFrom(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1));
  return { int, chance: (p: number) => next() < p, pick: <T>(items: readonly T[]) => items[int(0, items.length - 1)] };
}
type Random = ReturnType<typeof randomFrom>;

/** Every statement gets its own number, so each line of a file is there once. */
function madeUpBlock(random: Random, named: () => number, level = 0): Line[] {
  const lines: Line[] = [];
  for (let left = random.int(1, 3); left > 0; left--) {
    if (level < 3 && random.chance(0.4)) {
      const opener = random.pick(['if c', 'while c', 'def f']);
      lines.push({ level, text: `${opener}${named()}${opener === 'def f' ? '(x)' : ''}:` });
      lines.push(...madeUpBlock(random, named, level + 1));
    } else {
      if (lines.length && random.chance(0.15)) lines.push({ level, text: '' });
      lines.push({ level, text: `v${named()} = 1` });
    }
  }
  return lines;
}

const opens = (line: Line) => line.text.endsWith(':');

/** `lines` with one change a model could ask for: a line changed, added after another, put in a new block, or removed. */
function changed(random: Random, named: () => number, lines: Line[]): Line[] {
  const at = random.pick([...lines.keys()].filter((k) => lines[k].text));
  const line = lines[at];
  const added = { level: line.level + (opens(line) ? 1 : 0), text: `new${named()} = 2` };
  const inPlace = random.pick([
    [{ ...line, text: opens(line) ? `if new${named()}:` : `new${named()} = 2` }],
    [line, added],
    opens(line)
      ? [line, added]
      : [
          { ...line, text: `if new${named()}:` },
          { ...line, level: line.level + 1 },
        ],
    opens(line) ? [line, added] : [],
  ]);
  return lines.toSpliced(at, 1, ...inPlace);
}

const written = (lines: Line[], unit: string) => lines.map((l) => (l.text ? unit.repeat(l.level) + l.text : ''));

/** What a model makes of the right lines. `isNew` is true for new_string; `odd` is one line of the block. */
type Mistake = (lines: Line[], unit: string, isNew: boolean, odd: number) => string[];

const dedented: Mistake = (lines, unit) => {
  const least = Math.min(...lines.filter((l) => l.text).map((l) => l.level));
  return written(
    lines.map((l) => ({ ...l, level: Math.max(0, l.level - least) })),
    unit,
  );
};
const flat: Mistake = (lines) => lines.map((l) => l.text);
const inOldOnly =
  (mistake: Mistake): Mistake =>
  (lines, unit, isNew, odd) =>
    isNew ? written(lines, unit) : mistake(lines, unit, isNew, odd);

const MISTAKES: Record<string, Mistake> = {
  'both dedented': dedented,
  'both without indents': flat,
  'first line without its indent in both': (lines, unit) =>
    written(lines, unit).map((l, k) => (k === 0 ? l.trimStart() : l)),
  'two spaces a level': (lines) => written(lines, '  '),
  'four spaces a level': (lines) => written(lines, '    '),
  'one space missing on one line': (lines, unit, _isNew, odd) =>
    written(lines, unit).map((l, k) => (k === odd ? l.replace(/^[ \t]/, '') : l)),
  'old_string dedented': inOldOnly(dedented),
  'old_string without indents': inOldOnly(flat),
  'old_string with only its first indent': inOldOnly((lines, unit) =>
    written(lines, unit).map((l, k) => (k === 0 ? l : l.trimStart())),
  ),
};

const indentOf = (line: string) => line.match(/^[ \t]*/)![0];

/** What Python reads in `text`: how many blocks each line is in, and the line without its spaces. */
function code(text: string): string {
  const levels = [''];
  const lines = text.split('\n').filter((l) => l.trim());
  const placed = lines.map((l) => {
    const indent = indentOf(l);
    while (levels.at(-1)!.length > indent.length) levels.pop();
    if (levels.at(-1) !== indent) levels.push(indent);
    return `${levels.length} ${l.trim()}`;
  });
  return placed.join('\n');
}

/**
 * What quail did before it looked at the other lines (#364): the first line's indent swapped for the file's on each
 * line, in tabs where the file has them. Whatever that got right must not be got wrong now.
 */
function firstLineRule(fileLine: string, oldLines: string[], newLines: string[]): string[] {
  const [real, sent] = [indentOf(fileLine), indentOf(oldLines[0])];
  const plain = (l: string) => (l.startsWith(sent) ? real + l.slice(sent.length) : l);
  const gaps = [...oldLines, ...newLines]
    .filter((l) => l.startsWith(' '))
    .map((l) => Math.abs(indentOf(l).length - sent.length))
    .filter(Boolean);
  const step = gaps.length ? Math.min(...gaps) : 4;
  const levels = newLines.map((l) => (indentOf(l).length - sent.length) / step);
  const inTabs = /^\t+$/.test(real) && /^ +$/.test(sent);
  const even = newLines.every((l, j) => !l || (/^ *$/.test(indentOf(l)) && Number.isInteger(levels[j])));
  if (!inTabs || !even) return newLines.map((l) => (l ? plain(l) : ''));
  return newLines.map((l, j) => (l ? '\t'.repeat(Math.max(0, real.length + levels[j])) + l.trimStart() : ''));
}

/** One edit of a made-up file, sent with a mistake: what the file should be, and what it was and is made into. */
function tryEdit(random: Random, mistake: Mistake) {
  let count = 0;
  const named = () => count++;
  const lines = madeUpBlock(random, named);
  const unit = random.pick(['    ', '  ', '\t']);
  const from = random.int(0, lines.length - 1);
  const old = lines.slice(from, from + random.int(1, 5));
  if (!old[0].text || !old.at(-1)!.text) return;
  const now = changed(random, named, old);
  if (!now.length || !now[0].text || !now.at(-1)!.text) return;
  const odd = random.int(0, old.length - 1);
  const [oldLines, newLines] = [mistake(old, unit, false, odd), mistake(now, unit, true, odd)];
  const file = written(lines, unit);
  file[from + odd] += '  '; // which the model can't see, so old_string is seldom in the file as it is
  const text = `${file.join('\n')}\n`;
  const m = applyEdit(text, oldLines.join('\n'), newLines.join('\n'), false, 'a.py');
  const inFile = (block: string[]) => [...file.slice(0, from), ...block, ...file.slice(from + old.length)].join('\n');
  const want = inFile(written(now, unit));
  if (breaksBlocks(text, want)) return; // a block left without its only line, say
  const isRight = (result: string) => !breaksBlocks(text, result) && code(result) === code(want);
  const isExact = text.includes(oldLines.join('\n'));
  const before = isExact
    ? text.replace(oldLines.join('\n'), () => newLines.join('\n'))
    : inFile(firstLineRule(file[from], oldLines, newLines));
  const is = !m.ok ? 'refused' : isRight(m.result) ? 'right' : 'wrong';
  return { is, wasRight: isRight(before), shown: { text, oldLines, newLines, result: m.ok ? m.result : m.error } };
}

describe('edit_file with random blocks and the indents models get wrong (#364)', () => {
  it.each(Object.entries(MISTAKES))('puts no line in the wrong place that was put right before: %s', (_, mistake) => {
    const random = randomFrom(364);
    const tries = Array.from({ length: 1500 }, () => tryEdit(random, mistake)).filter((t) => t !== undefined);
    expect(tries.length).toBeGreaterThan(200);
    expect(tries.filter((t) => t.wasRight && t.is === 'wrong').map((t) => t.shown)).toEqual([]);
  });

  it.each(Object.entries(MISTAKES).filter(([name]) => name.startsWith('old_string')))(
    'makes the change as new_string has it: %s',
    (_, mistake) => {
      const random = randomFrom(365);
      const tries = Array.from({ length: 1500 }, () => tryEdit(random, mistake)).filter((t) => t !== undefined);
      expect(tries.filter((t) => t.is === 'wrong').map((t) => t.shown)).toEqual([]);
      expect(tries.filter((t) => t.is === 'right').length / tries.length).toBeGreaterThan(0.8);
    },
  );
});
