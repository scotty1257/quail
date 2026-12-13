import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Checkpoints, rewindReport, type Untouched } from '../src/checkpoints';
import { tempDir } from './helpers';

/**
 * A folder inside the project that is a git repository of its own is one gitlink entry in a checkpoint: a commit id,
 * none of its files. A rewind can't restore anything in it, and must neither claim it did nor delete what is there
 * (#191, #192).
 */

/** git in `cwd` with no user or system config, so the developer's settings (signing, hooks) can't change a result. */
function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: 'ignore',
  });
}

/** A committed repository at `project/name` with `src/f.txt` = v1. */
function nestedRepo(project: string, name: string): string {
  const repo = join(project, name);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'f.txt'), 'v1');
  git(repo, 'init', '--quiet');
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'init');
  return repo;
}

const read = (...parts: string[]) => (existsSync(join(...parts)) ? readFileSync(join(...parts), 'utf8') : 'MISSING');
const NONE: Untouched = { nested: [], former: [], lost: [] };

/** A project with `a.txt` = one and a nested repository `app`, snapshotted once. */
async function project(name: string) {
  const cwd = tempDir(name);
  writeFileSync(join(cwd, 'a.txt'), 'one');
  nestedRepo(cwd, 'app');
  const cps = new Checkpoints(cwd);
  const first = await cps.snapshot('t', 0);
  expect(first).toBeDefined();
  return { cwd, cps, first: first! };
}

/** One tool call of quail's, which stages the work tree before and after it. */
async function toolCall(cps: Checkpoints, run: () => void) {
  const before = await cps.beginTool();
  run();
  await cps.endTool(before);
}

describe('a rewind in a project with a nested repository (#191)', () => {
  it('restores the project, leaves the repository as it is, and says so', async () => {
    const { cwd, cps, first } = await project('rw-nested');
    await toolCall(cps, () => {
      writeFileSync(join(cwd, 'a.txt'), 'two');
      writeFileSync(join(cwd, 'app', 'src', 'f.txt'), 'v2');
    });
    await cps.settle();
    const plan = await cps.planRestore(first);
    expect(plan.untouched).toEqual({ ...NONE, nested: ['app'] });
    const done = await cps.restore(first);
    expect(done.changed).toEqual(['M\ta.txt']);
    expect(done.untouched).toEqual({ ...NONE, nested: ['app'] });
    expect(read(cwd, 'a.txt')).toBe('one');
    expect(read(cwd, 'app', 'src', 'f.txt')).toBe('v2');
  });

  it('does not count a new commit in the repository as a restored file', async () => {
    const { cwd, cps, first } = await project('rw-ahead');
    await toolCall(cps, () => {
      writeFileSync(join(cwd, 'app', 'src', 'g.txt'), 'g');
      git(join(cwd, 'app'), 'add', '-A');
      git(join(cwd, 'app'), 'commit', '--quiet', '-m', 'two');
    });
    await cps.settle();
    expect((await cps.planRestore(first)).conflicts).toEqual([]);
    const done = await cps.restore(first);
    expect(done.changed).toEqual([]);
    expect(done.untouched.nested).toEqual(['app']);
    expect(read(cwd, 'app', 'src', 'g.txt')).toBe('g');
  });

  it('leaves a repository made since the checkpoint in place, with or without files to keep', async () => {
    for (const keep of [[], ['b.txt']]) {
      const { cwd, cps, first } = await project('rw-new');
      await toolCall(cps, () => {
        writeFileSync(join(cwd, 'a.txt'), 'two');
        writeFileSync(join(cwd, 'b.txt'), 'made since');
        nestedRepo(cwd, 'lib');
      });
      await cps.settle();
      const done = await cps.restore(first, { keep });
      expect(done.untouched.nested).toEqual(['app', 'lib']);
      expect(done.changed).not.toContain('A\tlib');
      expect(read(cwd, 'a.txt')).toBe('one');
      expect(read(cwd, 'lib', 'src', 'f.txt')).toBe('v1');
      expect(existsSync(join(cwd, 'lib', '.git'))).toBe(true);
      expect(read(cwd, 'b.txt')).toBe(keep.length ? 'made since' : 'MISSING');
    }
  });

  it('says a repository deleted since the checkpoint could not be brought back', async () => {
    const { cwd, cps, first } = await project('rw-gone');
    await toolCall(cps, () => rmSync(join(cwd, 'app'), { recursive: true, force: true }));
    await cps.settle();
    const done = await cps.restore(first);
    expect(done.untouched).toEqual({ ...NONE, lost: ['app'] });
    expect(done.changed).toEqual([]);
  });

  it('a project without one reports nothing left alone', async () => {
    const cwd = tempDir('rw-plain');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    const first = await cps.snapshot('t', 0);
    writeFileSync(join(cwd, 'a.txt'), 'two');
    expect(await cps.restore(first!)).toEqual({ changed: ['M\ta.txt'], untouched: NONE });
  });
});

describe('what /rewind says about folders it left alone', () => {
  it('names a nested repository, in the summary and on a line of its own', () => {
    const r = rewindReport(['M\ta.txt'], { ...NONE, nested: ['app'] });
    expect(r.summary).toBe('restored 1 file, left 1 folder as it is');
    expect(r.lines).toContain('/rewind left `app/` as it is: it is a git repository of its own.');
  });

  it('is not a clean rewind when the only thing to say is what it left', () => {
    const r = rewindReport([], { ...NONE, nested: ['app', 'vendor/lib'] });
    expect(r.summary).toBe('no file changes, left 2 folders as they are');
    expect(r.lines).toEqual([
      '/rewind left `app/` and `vendor/lib/` as they are: each is a git repository of its own.',
    ]);
  });

  it('says why it kept the files of a folder that was a repository at the checkpoint, and what it could not bring back', () => {
    const r = rewindReport([], { nested: [], former: ['app'], lost: ['gone'] });
    expect(r.summary).toBe('no file changes, left 2 folders as they are');
    expect(r.lines).toEqual([
      '/rewind kept the files in `app/` as they are: it was a git repository of its own at that checkpoint, so the checkpoint holds none of its files.',
      '/rewind could not bring back `gone/`: it was a git repository of its own at that checkpoint, so the checkpoint holds none of its files.',
    ]);
  });

  it('makes names safe to print, and counts past three', () => {
    const r = rewindReport([], { ...NONE, nested: ['a\x1b]0;T\x07b\nc', 'd', 'e', 'f', 'g'] });
    expect(r.lines).toEqual([
      '/rewind left `ab c/`, `d/`, `e/` and 2 more as they are: each is a git repository of its own.',
    ]);
  });

  it('says what it always said when nothing was left alone', () => {
    expect(rewindReport(['M\ta.txt'], NONE)).toEqual(rewindReport(['M\ta.txt']));
    expect(rewindReport([])).toEqual({ summary: 'no file changes', lines: [] });
  });
});
