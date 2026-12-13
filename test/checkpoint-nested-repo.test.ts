import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Checkpoints } from '../src/checkpoints';
import { tempDir } from './helpers';

/** git in `cwd` with no user or system config, so the developer's settings (signing, hooks) can't change a result. */
function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: 'ignore',
  });
}

/** A folder inside `project` that is its own git repository, with one file in `src/`; committed unless `commit` is false. */
function nestedRepo(project: string, name: string, commit = true): string {
  const repo = join(project, name);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'f.txt'), 'v1');
  git(repo, 'init', '--quiet');
  if (commit) {
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'init');
  }
  return repo;
}

describe('checkpoints: a git repository inside the project (#181)', () => {
  it('answers false for a path inside a nested repository, for its folder, and for a folder that holds one', async () => {
    const cwd = tempDir('cp-nested');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    nestedRepo(cwd, 'app');
    mkdirSync(join(cwd, 'vendor'));
    nestedRepo(cwd, join('vendor', 'lib'));
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    // The snapshot holds each nested repository as one gitlink entry, not its files, so /rewind can't restore them.
    expect(cps.canRestore([join(cwd, 'app', 'src')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'app', 'src', 'f.txt')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'app')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'vendor')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'a.txt'), join(cwd, 'app', 'src')])).toBe(false);
  });

  it('still answers true for ordinary files beside a nested repository', async () => {
    const cwd = tempDir('cp-nested');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'a.ts'), 'a');
    nestedRepo(cwd, 'app');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    expect(cps.canRestore([join(cwd, 'src')])).toBe(true);
  });
});

describe('checkpoints: files git cannot stage are skipped, not fatal (#183)', () => {
  it('still snapshots the rest of a project that holds a repository with no commit yet', async () => {
    const cwd = tempDir('cp-nested');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    nestedRepo(cwd, 'app', false);
    mkdirSync(join(cwd, 'box'));
    nestedRepo(cwd, join('box', 'new'), false);
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('t', 0);
    expect(cps.takeWarning()).toBeUndefined();
    expect(cp).toBeDefined();
    writeFileSync(join(cwd, 'a.txt'), 'two');
    await cps.restore(cp!);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one');
    // What git skipped is in no snapshot, so deleting it is never called recoverable.
    expect(cps.canRestore([join(cwd, 'app')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'box')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
  });

  // root reads any file, so nothing is unreadable to it
  it.skipIf(process.getuid?.() === 0)(
    'still snapshots the rest of a project that holds an unreadable file',
    async () => {
      const cwd = tempDir('cp-locked');
      writeFileSync(join(cwd, 'a.txt'), 'one');
      writeFileSync(join(cwd, 'locked.txt'), 'x');
      chmodSync(join(cwd, 'locked.txt'), 0o000);
      try {
        const cps = new Checkpoints(cwd);
        const cp = await cps.snapshot('t', 0);
        expect(cps.takeWarning()).toBeUndefined();
        expect(cp).toBeDefined();
        writeFileSync(join(cwd, 'a.txt'), 'two');
        expect(await cps.changedSince(cp!)).toEqual(['M\ta.txt']);
        await cps.restore(cp!);
        expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one');
        expect(cps.canRestore([join(cwd, 'locked.txt')])).toBe(false);
      } finally {
        chmodSync(join(cwd, 'locked.txt'), 0o644);
      }
    },
  );

  it('still fails the snapshot, and warns, when git itself fails', async () => {
    const cwd = tempDir('cp-lock');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    // A stale lock makes `git add` die (exit 128), which is not a skipped file.
    writeFileSync(join((cps as unknown as { gitDir: string }).gitDir, 'index.lock'), '');
    writeFileSync(join(cwd, 'a.txt'), 'two');
    expect(await cps.snapshot('t2', 1)).toBeUndefined();
    expect(cps.takeWarning()).toMatch(/Couldn't save a checkpoint/);
  });
});
