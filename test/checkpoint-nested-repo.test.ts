import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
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
