import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * `quail code --worktree[=name]`: work in an isolated git worktree on its own branch
 * (<repo>/.quail/worktrees/<name>, branch quail/<name>), so the agent can't disturb your checkout.
 * On exit an untouched worktree is removed; one with changes or commits is kept for you to merge.
 */
export interface Worktree {
  /** Where the session runs (same subdirectory as where quail was started). */
  cwd: string;
  path: string;
  branch: string;
  base: string;
  root: string;
}

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).trim();

export function defaultWorktreeName(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function createWorktree(cwd: string, name = defaultWorktreeName()): Worktree {
  let root: string;
  try {
    root = git(cwd, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error('--worktree needs a git repository');
  }
  const safe = name.replace(/[^\w.-]/g, '-').replace(/^-+|-+$/g, '') || defaultWorktreeName();
  const branch = `quail/${safe}`;
  const path = join(root, '.quail', 'worktrees', safe);
  const sub = relative(root, cwd);

  // Keep the worktrees out of the main checkout's `git status`.
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const exclude = join(common, 'info', 'exclude');
  mkdirSync(join(common, 'info'), { recursive: true });
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!current.split('\n').includes('.quail/worktrees/'))
    appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}.quail/worktrees/\n`);

  let base: string;
  try {
    base = git(root, ['rev-parse', 'HEAD']);
  } catch {
    throw new Error('--worktree needs at least one commit');
  }
  if (existsSync(path)) {
    // Re-entering an existing worktree by name.
    return { cwd: join(path, sub), path, branch, base: git(path, ['merge-base', 'HEAD', base]) || base, root };
  }
  mkdirSync(join(root, '.quail', 'worktrees'), { recursive: true });
  const branchExists = (() => {
    try {
      git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  })();
  git(root, branchExists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, 'HEAD']);
  return { cwd: join(path, sub), path, branch, base, root };
}

/** Remove the worktree if nothing happened in it; otherwise keep it and say how to merge. */
export function finishWorktree(w: Worktree): { removed: boolean; message: string } {
  let dirty = '';
  let ahead = 0;
  try {
    dirty = git(w.path, ['status', '--porcelain']);
    ahead = Number(git(w.path, ['rev-list', '--count', `${w.base}..HEAD`])) || 0;
  } catch {
    return { removed: false, message: `worktree kept at ${w.path}` };
  }
  if (!dirty && !ahead) {
    try {
      git(w.root, ['worktree', 'remove', w.path]);
      git(w.root, ['branch', '-D', w.branch]);
    } catch {}
    return { removed: true, message: `no changes — removed worktree ${w.branch}` };
  }
  const what = [ahead ? `${ahead} commit${ahead === 1 ? '' : 's'}` : '', dirty ? 'uncommitted changes' : '']
    .filter(Boolean)
    .join(' and ');
  return {
    removed: false,
    message: `worktree kept (${what}): ${w.path}\n  ${dirty ? `commit there (git -C ${w.path} commit -am …), then ` : ''}merge with: git merge ${w.branch}\n  or discard: git worktree remove --force ${w.path} && git branch -D ${w.branch}`,
  };
}
