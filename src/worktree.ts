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

/**
 * Room for git's output. execFileSync's default is 1 MiB, which a worktree with a node_modules passes when its ignored
 * files are listed (ENOBUFS), and the worktree was then kept with no reason given.
 */
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
    maxBuffer: GIT_MAX_BUFFER,
  }).trim();

function defaultWorktreeName(): string {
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

/** How many names `finishWorktree` lists before saying "and N more". */
const SHOWN_IGNORED = 5;

/**
 * Files in the worktree that git ignores, one path per entry. `--directory` is left out so each file is named.
 * Removing the worktree deletes these for good, and `git status` never shows them, so `finishWorktree` checks
 * them too. Split on NUL, not newline, so a name with a newline or leading space comes through intact.
 */
export function ignoredFiles(path: string): string[] {
  const out = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], {
    cwd: path,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return out.split('\0').filter(Boolean);
}

/** Remove the worktree if nothing happened in it; otherwise keep it and say how to merge. */
export function finishWorktree(w: Worktree): { removed: boolean; message: string } {
  let dirty = '';
  let ahead = 0;
  let ignored: string[];
  try {
    dirty = git(w.path, ['status', '--porcelain']);
    ahead = Number(git(w.path, ['rev-list', '--count', `${w.base}..HEAD`])) || 0;
    ignored = ignoredFiles(w.path);
  } catch (e) {
    const why = (e as Error).message.split('\n')[0];
    return {
      removed: false,
      message: `worktree kept at ${w.path}: couldn't check it for changes (${why})\n  look at it yourself, then discard it if nothing's needed: git worktree remove --force ${w.path} && git branch -D ${w.branch}`,
    };
  }
  if (!dirty && !ahead && ignored.length) {
    const shown = ignored.slice(0, SHOWN_IGNORED).join(', ');
    const more = ignored.length - SHOWN_IGNORED;
    return {
      removed: false,
      message: `worktree kept at ${w.path}: it has files git ignores (${shown}${more > 0 ? ` and ${more} more` : ''})\n  they aren't committed, so copy what you need out, then discard: git worktree remove --force ${w.path} && git branch -D ${w.branch}`,
    };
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
