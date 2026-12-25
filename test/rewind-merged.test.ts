import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Checkpoints } from '../src/git/checkpoints';
import { tempDir } from './helpers';

/**
 * No checkpoint holds an ignored file. When quail puts the owner's words from one into a file that was there before and
 * deletes the ignored one, a rewind that puts that file back takes away the only copy of them (#537).
 */

// Several turns a test, some ten git commands each: past vitest's 5 s limit on a busy Mac.
vi.setConfig({ testTimeout: 30_000 });

const README = '# Shop\n\nInstall it with npm.\n';
const LONGER = 'Paint the garden fence\nCall the plumber on Monday\nBuy two bags of soil\nOrder seeds for spring\n';
const NOTES = 'Call the plumber on Monday\nOrder seeds for spring\n';

/** A project that ignores notes and local settings, with these files, and what the tests do in it. */
function project(files: Record<string, string>) {
  const cwd = tempDir('rewind-merged');
  const at = (path: string) => join(cwd, path);
  const read = (path: string) => (existsSync(at(path)) ? readFileSync(at(path), 'utf8') : 'none');
  const put = (path: string, text: string) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), text);
  };
  const ignored = 'notes.txt\nnotes/\nold-notes/\n*.local.json\ncoverage.txt\n';
  for (const [path, text] of Object.entries({ '.gitignore': ignored, 'README.md': README, ...files })) put(path, text);
  const cps = new Checkpoints(cwd);
  /** A turn in which quail makes these changes, one tool call each. */
  const turn = async (...calls: (() => void)[]) => {
    const cp = await cps.snapshot(`turn ${cps.list.length + 1}`, cps.list.length);
    for (const call of calls) {
      const mark = await cps.beginTool();
      call();
      await cps.endTool(mark);
    }
    await cps.settle();
    return cp!;
  };
  const merge = (from: string, to: string) => appendFileSync(at(to), readFileSync(at(from)));
  return { cwd, at, read, put, cps, turn, merge };
}

describe('a rewind asks about a file into which quail put the words of an ignored file that it deleted', () => {
  it('in one command', async () => {
    const { at, read, cps, turn, merge } = project({ 'notes.txt': NOTES });
    const cp = await turn(() => {
      merge('notes.txt', 'README.md');
      rmSync(at('notes.txt'));
    });
    const { conflicts } = await cps.planRestore(cp);
    expect(conflicts).toEqual(['README.md']);
    await cps.restore(cp, { keep: conflicts });
    expect(read('README.md')).toBe(README + NOTES);
  });

  it('when it was moved over the other file and changed', async () => {
    const local = '{"apiKey":"k-1234","url":"https://a.example"}\n';
    const { at, put, cps, turn } = project({ 'config.json': '{}\n', 'config.local.json': local });
    const cp = await turn(() => {
      renameSync(at('config.local.json'), at('config.json'));
      rmSync(at('config.json')); // `sed -i` makes a new file
      put('config.json', local.replace('a.example', 'b.example'));
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual(['config.json']);
  });

  it('in two commands', async () => {
    const { at, cps, turn, merge } = project({ 'notes.txt': NOTES });
    const cp = await turn(
      () => merge('notes.txt', 'README.md'),
      () => rmSync(at('notes.txt')),
    );
    expect((await cps.planRestore(cp)).conflicts).toEqual(['README.md']);
  });

  it.each([
    ['emptied', ''],
    ['replaced with something else', 'moved to the README\n'],
  ])('when the ignored one was %s instead', async (_how, left) => {
    const { read, put, cps, turn, merge } = project({ 'notes.txt': NOTES });
    const cp = await turn(() => {
      merge('notes.txt', 'README.md');
      put('notes.txt', left);
    });
    const { conflicts } = await cps.planRestore(cp);
    expect(conflicts).toEqual(['README.md']);
    await cps.restore(cp, { keep: conflicts });
    expect(read('README.md')).toBe(README + NOTES);
  });

  it('and when quail had emptied it many times, and the owner filled it in again', async () => {
    const { put, cps, turn, merge } = project({ 'notes.txt': 'one two three\n' });
    for (const next of ['four five six\n', 'seven eight nine\n', 'ten eleven twelve\n', NOTES]) {
      await turn(() => put('notes.txt', ''));
      put('notes.txt', next);
    }
    const cp = await turn(() => {
      merge('notes.txt', 'README.md');
      put('notes.txt', '');
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual(['README.md']);
  });

  it('when only a line was moved out of the ignored one', async () => {
    const { put, cps, turn } = project({ 'notes.txt': LONGER });
    const cp = await turn(() => {
      put('README.md', `${README}- Order seeds for spring\n`);
      put('notes.txt', LONGER.replace('Order seeds for spring\n', ''));
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual(['README.md']);
  });

  it('and when the ignored one says so in a new line', async () => {
    const { put, cps, turn } = project({ 'notes.txt': LONGER });
    const cp = await turn(() => {
      put('README.md', `${README}- Order seeds for spring\n`);
      put('notes.txt', `${LONGER.replace('Order seeds for spring\n', '')}One item is in the README now\n`);
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual(['README.md']);
  });

  it('when its lines were moved out one by one, in many calls', async () => {
    const lines = ['one is red', 'two is blue', 'three is green', 'four is grey', 'five is pink', 'six is black'];
    const { put, cps, turn } = project({ 'notes.txt': [...lines, ...LONGER.split('\n'), 'a', 'b'].join('\n') });
    const rest = (n: number) => [...lines.slice(n), ...LONGER.split('\n'), 'a', 'b'].join('\n');
    await turn(...[1, 2, 3, 4].map((n) => () => put('notes.txt', rest(n))));
    const cp = await turn(() => {
      put('README.md', `${README}five is pink\n`);
      put('notes.txt', rest(5));
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual(['README.md']);
  });

  it('and emptied in a later turn', async () => {
    const { put, cps, turn, merge } = project({ 'notes.txt': NOTES });
    const cp = await turn(() => merge('notes.txt', 'README.md'));
    await turn(() => put('notes.txt', ''));
    expect((await cps.planRestore(cp)).conflicts).toEqual(['README.md']);
  });

  it('in two turns, going back to before the first', async () => {
    const { at, put, cps, turn, merge } = project({ 'notes.txt': NOTES });
    const cp = await turn(() => merge('notes.txt', 'README.md'));
    await turn(() => put('made.md', 'made by quail\n'));
    await turn(() => rmSync(at('notes.txt')));
    expect((await cps.planRestore(cp)).conflicts).toEqual(['README.md']);
  });

  it('with the words the file had when it was deleted', async () => {
    const { at, put, cps, turn, merge } = project({ 'notes.txt': 'nothing yet\n' });
    const cp = await turn(() => put('made.md', 'made by quail\n'));
    put('notes.txt', NOTES);
    await turn(() => {
      merge('notes.txt', 'README.md');
      rmSync(at('notes.txt'));
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual(['README.md']);
  });

  it('also a new one, when the folder of the ignored ones was made again', async () => {
    const { at, put, cps, turn } = project({ 'notes/a.md': NOTES, 'notes/b.md': 'Paint the garden fence\n' });
    const cp = await turn(() => {
      put('all-notes.md', `# All notes\n${NOTES}Paint the garden fence\n`);
      rmSync(at('notes'), { recursive: true });
      put('notes/index.md', 'moved to all-notes.md\n');
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual(['all-notes.md']);
  });
});

describe('a rewind does not ask about', () => {
  it('a file that has nothing of the ignored one that went', async () => {
    const { at, put, cps, turn } = project({ 'coverage.txt': 'lines 81 percent\nbranches 70 percent\n' });
    const cp = await turn(() => {
      put('README.md', `${README}Run the tests with npm test.\n`);
      rmSync(at('coverage.txt'));
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });

  it('a file that has the one letter of a scratch file that went', async () => {
    const { at, put, cps, turn } = project({ 'notes/scratch.md': 'x\n' });
    const cp = await turn(() => {
      put('x.ts', 'export const x = 1\n');
      rmSync(at('notes'), { recursive: true });
      put('notes/when.md', 'today\n');
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });

  it('a file that has the words, while the ignored one is there still', async () => {
    const { cps, turn, merge } = project({ 'notes.txt': NOTES });
    const cp = await turn(() => merge('notes.txt', 'README.md'));
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });

  it.each([
    ['added to', `${NOTES}Water the plants\n`],
    ['changed in one place', NOTES.replace('Monday', 'Friday')],
  ])('a file that has the words, when the ignored one was only %s', async (_how, left) => {
    const { put, cps, turn, merge } = project({ 'notes.txt': NOTES });
    const cp = await turn(() => {
      merge('notes.txt', 'README.md');
      put('notes.txt', left);
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });

  const log = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => `request ${from + i} took ${(from + i) * 3} ms`).join('\n');
  it.each([
    ['a log that was rotated', log(1, 40), log(3, 43), 'request 2 took 6 ms'],
    [
      'a lock file with a new version',
      'a 1.0.0 ok\nb 2.0.0 ok\nc 3.0.0 ok',
      'a 1.0.0 ok\nb 2.0.1 ok\nc 3.0.0 ok',
      'b 2.0.0 ok',
    ],
    ['a line that was changed in one word', LONGER, LONGER.replace('spring', 'autumn'), 'Order seeds for spring'],
    ['a line of one word', `${LONGER}milk`, LONGER, 'milk'],
  ])('a file that quotes %s', async (_what, before, after, quoted) => {
    const { put, cps, turn } = project({ 'notes.txt': before });
    const cp = await turn(() => {
      put('README.md', `${README}${quoted}\n`);
      put('notes.txt', after);
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });

  it('what a file that every command writes again said before, but for its first times', async () => {
    const status = (n: number) => `status of run${n} is fine\n`;
    const { put, cps, turn } = project({ 'coverage.txt': status(0) });
    const again = [1, 2, 3].map((n) => () => put('coverage.txt', status(n * 11)));
    await turn(...again);
    const cp = await turn(() => {
      put('README.md', README + status(33));
      put('coverage.txt', 'done\n');
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });

  it('what else changed when a report was written again', async () => {
    const report = (n: number) => `passed ${n} tests\nin ${n * 7} ms\n`;
    const { put, cps, turn } = project({ 'coverage.txt': report(120) });
    const cp = await turn(() => {
      put('coverage.txt', report(121));
      put('README.md', `${README}All 121 tests passed in 847 ms.\n`);
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });

  it('a file that had the words before', async () => {
    const { at, put, cps, turn } = project({ 'README.md': README + NOTES, 'notes.txt': NOTES });
    const cp = await turn(() => {
      put('README.md', `${README + NOTES}More to come.\n`);
      rmSync(at('notes.txt'));
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });

  it('what else changed when a folder of ignored files got another name', async () => {
    const { at, put, cps, turn } = project({ 'notes/a.md': NOTES });
    const cp = await turn(() => {
      renameSync(at('notes'), at('old-notes'));
      put('README.md', `${README}The old notes are in old-notes.\n`);
    });
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });

  it('a file that got the words of an ignored one quail had made', async () => {
    const { at, put, cps, turn, merge } = project({});
    const cp = await turn(
      () => put('notes.txt', NOTES),
      () => {
        merge('notes.txt', 'README.md');
        rmSync(at('notes.txt'));
      },
    );
    expect((await cps.planRestore(cp)).conflicts).toEqual([]);
  });
});

it('writes nothing of an ignored file into the checkpoints folder', async () => {
  const { at, cps, turn } = project({ 'notes.txt': NOTES });
  await turn(() => rmSync(at('notes.txt')));
  const gitDir = (cps as unknown as { gitDir: string }).gitDir;
  const objects = execFileSync('git', [
    `--git-dir=${gitDir}`,
    'cat-file',
    '--batch-all-objects',
    '--batch-check=%(objectname) %(objecttype)',
  ]);
  const blobs = objects
    .toString()
    .split('\n')
    .filter((l) => l.endsWith(' blob'))
    .map((l) => l.split(' ')[0]);
  const texts = blobs.map((id) => execFileSync('git', [`--git-dir=${gitDir}`, 'cat-file', 'blob', id]).toString());
  expect(texts.length).toBeGreaterThan(0);
  expect(texts.filter((text) => text.includes('plumber'))).toEqual([]);
});
