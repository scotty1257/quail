import { describe, expect, it } from 'vitest';
import { lazyPlaceholder } from '../src/tools/edit';

/** The same numbers for the same seed. */
function dice(seed: number): (sides: number) => number {
  let state = seed;
  return (sides) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >>> 8) % sides;
  };
}

/** How a language writes a function, and a line that stands for code left out. */
const LANGUAGES = {
  'a.py': { open: (kind: string, name: string) => `${kind} ${name}${kind === 'def' ? '(x)' : ''}:`, close: [] },
  'a.js': { open: (_: string, name: string) => `function ${name}(x) {`, close: ['}'] },
};
type Path = keyof typeof LANGUAGES;

/**
 * A file of a few functions, some with a placeholder of their own, and an edit that removes, renames and adds some.
 * `loses` says that it also puts a placeholder where the code of a function was. The edit never renames a function
 * whose whole body is `...` in Python: that can't be told from a stub in place of another one, and is refused.
 */
function randomEdit(path: Path, seed: number) {
  const roll = dice(seed * 7919);
  const isPython = path === 'a.py';
  const note = `${isPython ? '#' : '//'} ... existing code ...`;
  const { open, close } = LANGUAGES[path];
  let made = 0;
  const newName = () => `n${++made}`;
  const code = () => Array.from({ length: 1 + roll(3) }, () => `v${++made} = g(${made})`);
  const write = (kind: string, name: string, body: string[]) =>
    [open(kind, name), ...body.map((l) => `    ${l}`), ...close, ''].join('\n');

  const [before, after]: string[][] = [[], []];
  let loses = false;
  for (let i = 0; i < 2 + roll(3); i++) {
    const [name, body] = [newName(), code()];
    const own = roll(4);
    if (own === 0) body.splice(roll(body.length + 1), 0, note);
    if (own === 1 && isPython) body.splice(0, body.length, '...');
    before.push(write('def', name, body));

    const change = roll(6);
    if (change === 0) continue;
    if (change === 1) after.push(write('def', newName(), code()));
    else if (change === 2 && own > 1) {
      loses = true;
      const kept = body.slice(0, roll(body.length));
      const dots = isPython && roll(2) ? '...' : note;
      const kind = !kept.length && isPython && roll(2) ? 'class' : 'def';
      after.push(write(kind, roll(2) ? name : newName(), [...kept, dots]));
    } else after.push(write('def', change === 3 && body[0] !== '...' ? newName() : name, body));
  }
  return { before: before.join('\n'), after: after.join('\n'), loses };
}

describe.each<Path>(['a.py', 'a.js'])('a random edit of the functions in %s', (path) => {
  it('is refused when a placeholder takes the place of code, and only then (#517)', () => {
    const edits = Array.from({ length: 1500 }, (_, k) => randomEdit(path, k + 1));
    expect(edits.filter((e) => e.loses).length).toBeGreaterThan(300);
    const wrong = edits.filter((e) => (lazyPlaceholder(e.after, e.before, path) !== undefined) !== e.loses);
    expect(wrong.slice(0, 1)).toEqual([]);
  });
});
