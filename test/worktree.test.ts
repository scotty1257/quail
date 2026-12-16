import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorktree, finishWorktree } from '../src/git/worktree';
import { realTempDir } from './helpers';

const setup = () => {
  const repo = realTempDir('repo');
  const git = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  return { repo, git };
};

describe('--worktree on exit', () => {
  it('removes an untouched worktree and its branch', () => {
    const { repo, git } = setup();
    const w = createWorktree(repo, 'idle');
    const done = finishWorktree(w);
    expect(done.removed).toBe(true);
    expect(existsSync(w.path)).toBe(false);
    expect(git(repo, 'branch', '--list', w.branch).trim()).toBe('');
  });

  it('keeps the branch and worktree when HEAD moved to another branch after commits (#254)', () => {
    const { repo, git } = setup();
    const w = createWorktree(repo, 'y');
    writeFileSync(join(w.path, 'work.txt'), 'the agent wrote this\n');
    git(w.path, 'add', '-A');
    git(w.path, 'commit', '-qm', 'work');
    const sha = git(w.path, 'rev-parse', 'HEAD').trim();
    git(w.path, 'switch', '-qc', 'other', w.base);
    const done = finishWorktree(w);
    expect(done.removed).toBe(false);
    expect(git(repo, 'for-each-ref', '--contains', sha, '--format=%(refname)').trim()).toContain(w.branch);
    expect(done.message).toContain(w.branch);
    expect(done.message).toContain('git merge');
  });

  it('keeps commits made on a detached HEAD, which no branch holds', () => {
    const { repo, git } = setup();
    const w = createWorktree(repo, 'd');
    git(w.path, 'switch', '-q', '--detach');
    writeFileSync(join(w.path, 'work.txt'), 'x\n');
    git(w.path, 'add', '-A');
    git(w.path, 'commit', '-qm', 'work');
    const sha = git(w.path, 'rev-parse', 'HEAD').trim();
    const done = finishWorktree(w);
    expect(done.removed).toBe(false);
    expect(existsSync(w.path)).toBe(true);
    expect(done.message).toContain(sha.slice(0, 8));
  });

  it('removes the branch when its commits are already on another branch', () => {
    const { repo, git } = setup();
    const w = createWorktree(repo, 'm');
    writeFileSync(join(w.path, 'work.txt'), 'x\n');
    git(w.path, 'add', '-A');
    git(w.path, 'commit', '-qm', 'work');
    git(repo, 'merge', '-q', '--ff-only', w.branch);
    git(w.path, 'switch', '-q', '--detach', w.base);
    const done = finishWorktree(w);
    expect(done.removed).toBe(true);
    expect(git(repo, 'for-each-ref', '--contains', 'HEAD', '--format=%(refname)')).toContain('master');
  });

  it('started in a folder git has nothing in yet, runs in that folder inside the worktree', () => {
    const { repo } = setup();
    mkdirSync(join(repo, 'newpkg'));
    const w = createWorktree(join(repo, 'newpkg'), 'x');
    expect(existsSync(w.cwd)).toBe(true);
    expect(w.cwd).toBe(join(w.path, 'newpkg'));
  });

  it('started through a symlink that git resolves elsewhere, uses the worktree root and creates nothing', () => {
    const { repo } = setup();
    const outside = realTempDir('outside');
    const link = join(outside, 'link');
    symlinkSync(repo, link);
    const w = createWorktree(link, 'sl');
    expect(w.cwd).toBe(w.path);
    expect(readdirSync(repo).sort()).toEqual(['.git', '.quail', 'a.txt']);
  });
});
