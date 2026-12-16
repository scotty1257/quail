import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Checkpoints, type Untouched } from '../src/git/checkpoints';
import { tempDir } from './helpers';

/**
 * Checkpoints leave out files over 50 MB. The exclude file that kept one out also hid it from the listing that
 * rebuilds the exclude file, so the second staging of a turn took it after all (#206).
 */

const OVER = 51 * 1024 * 1024;
const NONE: Untouched = { nested: [], former: [], lost: [], leftOut: [], older: [], tooBig: [] };
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

/** A file of `bytes` zero bytes: sparse, so making it costs nothing. */
function fileOfSize(path: string, bytes: number) {
  writeFileSync(path, '');
  truncateSync(path, bytes);
}

/** The paths the shadow index holds. */
function staged(cps: Checkpoints, cwd: string): string[] {
  const gitDir = (cps as unknown as { gitDir: string }).gitDir;
  const out = execFileSync('git', [`--git-dir=${gitDir}`, `--work-tree=${cwd}`, 'ls-files', '-z'], {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
  });
  return out.split('\0').filter(Boolean);
}

/** One tool call of quail's, which stages the work tree before and after it. */
async function toolCall(cps: Checkpoints, run: () => void = () => {}) {
  const before = await cps.beginTool();
  run();
  await cps.endTool(before);
}

describe('checkpoints leave out files over 50 MB (#206)', () => {
  it('at every staging of a turn and in the next turn, and says so once', async () => {
    const cwd = tempDir('cap-twice');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    fileOfSize(join(cwd, 'big.bin'), OVER);
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    expect(cps.takeWarning()).toBe(
      "Checkpoints leave out big.bin because it is over 50 MB, so /rewind can't restore it.",
    );
    expect(staged(cps, cwd)).toEqual(['a.txt']);
    await toolCall(cps);
    expect(staged(cps, cwd)).toEqual(['a.txt']);
    await toolCall(cps, () => writeFileSync(join(cwd, 'a.txt'), 'two'));
    expect(staged(cps, cwd)).toEqual(['a.txt']);
    expect(cps.canRestore([join(cwd, 'big.bin')])).toBe(false);
    await cps.settle();
    expect(await cps.snapshot('t2', 1)).toBeDefined();
    expect(staged(cps, cwd)).toEqual(['a.txt']);
    expect(cps.takeWarning()).toBeUndefined();
  });

  it('takes a file once it shrinks under the limit', async () => {
    const cwd = tempDir('cap-shrink');
    fileOfSize(join(cwd, 'data.bin'), OVER);
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    await toolCall(cps, () => truncateSync(join(cwd, 'data.bin'), 1024));
    expect(staged(cps, cwd)).toEqual(['data.bin']);
    await toolCall(cps);
    expect(staged(cps, cwd)).toEqual(['data.bin']);
  });

  it('drops a file it holds once that grows over the limit, names it, and a rewind leaves it as it is', async () => {
    const cwd = tempDir('cap-grow');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    writeFileSync(join(cwd, 'data.bin'), 'small');
    const cps = new Checkpoints(cwd);
    const first = await cps.snapshot('t', 0);
    expect(cps.takeWarning()).toBeUndefined();
    await toolCall(cps, () => {
      truncateSync(join(cwd, 'data.bin'), OVER);
      writeFileSync(join(cwd, 'a.txt'), 'two');
    });
    expect(staged(cps, cwd)).toEqual(['a.txt']);
    await toolCall(cps);
    expect(staged(cps, cwd)).toEqual(['a.txt']);
    expect(cps.canRestore([join(cwd, 'data.bin')])).toBe(false);
    await cps.settle();
    // The file as it is now is in no snapshot, not even the one a rewind takes first: restoring over it would lose it.
    const plan = await cps.planRestore(first!);
    expect(plan.changed).toEqual(['M\ta.txt']);
    expect(plan.untouched).toEqual({ ...NONE, tooBig: ['data.bin'] });
    const done = await cps.restore(first!);
    expect(done.untouched).toEqual({ ...NONE, tooBig: ['data.bin'] });
    expect(statSync(join(cwd, 'data.bin')).size).toBe(OVER);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one');
    await cps.snapshot('t2', 1);
    expect(cps.takeWarning()).toBe(
      "Checkpoints leave out data.bin because it is over 50 MB, so /rewind can't restore it.",
    );
  });

  it('holds for a folder that stopped being a git repository', async () => {
    const cwd = tempDir('cap-former');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const repo = join(cwd, 'app');
    mkdirSync(repo);
    writeFileSync(join(repo, 'f.txt'), 'v1');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
        cwd: repo,
        env: gitEnv,
        stdio: 'ignore',
      });
    git('init', '--quiet');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'init');
    fileOfSize(join(repo, 'big.bin'), OVER);
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.takeWarning()).toMatch(/^Checkpoints don't cover app\/:/);
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    await cps.settle();
    await cps.snapshot('t2', 1);
    expect(staged(cps, cwd)).toEqual(['a.txt', 'app/f.txt']);
    expect(cps.takeWarning()).toMatch(/^Checkpoints leave out app\/big\.bin because it is over 50 MB/);
  });
});
