import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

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

/**
 * Where a session started in `sub` runs inside the worktree. A folder git has no committed file in (new, or all
 * ignored) isn't in the fresh checkout, so it is created there: the session then starts in the same relative place and
 * nothing of the owner's is touched. If it can't be made, the worktree root is used.
 */
function existingFolder(path: string, sub: string): string {
  // A cwd reached through a symlink can sit "outside" git's toplevel; joining that would make a folder in the
  // owner's repo, so the worktree root is used and nothing is created.
  if (sub === '..' || sub.startsWith('../') || isAbsolute(sub)) return path;
  const dir = join(path, sub);
  try {
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return path;
  }
}

/** Throws a sentence, with a name to use instead, when git wouldn't take the branch `safe` makes (`a..b`, `x.lock`). */
function checkBranchName(root: string, name: string, safe: string): void {
  try {
    git(root, ['check-ref-format', `refs/heads/quail/${safe}`]);
  } catch {
    const other = safe.replace(/\.+/g, '-').replace(/^-+|-+$/g, '');
    const advice = other ? `Try --worktree=${other}.` : 'Use letters, digits and dashes.';
    throw new Error(
      `--worktree can't use the name “${name}”: it names a git branch, and git doesn't allow that. ${advice}`,
    );
  }
}

/** Git's own reason for a failed command, without the command line and hints Node's error message puts round it. */
function gitReason(e: unknown): string {
  const { stderr, message } = e as Error & { stderr?: string };
  return stderr?.match(/^fatal: (.*)$/m)?.[1] ?? message;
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
  checkBranchName(root, name, safe);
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
    return {
      cwd: existingFolder(path, sub),
      path,
      branch,
      base: git(path, ['merge-base', 'HEAD', base]) || base,
      root,
    };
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
  try {
    git(root, branchExists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, 'HEAD']);
  } catch (e) {
    throw new Error(`git couldn't make the worktree: ${gitReason(e)}`);
  }
  return { cwd: existingFolder(path, sub), path, branch, base, root };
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

/**
 * How many commits the session made that no other ref holds: those of the branch and of wherever HEAD is now, minus
 * the start and everything on another branch, remote or tag. Counting `base..HEAD` alone said 0 once the session
 * switched to another branch or detached HEAD, and the branch was then deleted with its commits (#254). Commits
 * already merged elsewhere don't count: deleting the branch loses nothing. A branch that can't be read throws, and
 * the worktree is kept.
 */
function ownCommits(w: Worktree): number {
  const tips = ['HEAD'];
  if (git(w.path, ['for-each-ref', `refs/heads/${w.branch}`])) tips.push(`refs/heads/${w.branch}`);
  const args = ['rev-list', '--count', ...tips, '--not', w.base, `--exclude=${w.branch}`, '--branches'];
  return Number(git(w.path, [...args, '--remotes', '--tags'])) || 0;
}

const safely = (f: () => string) => {
  try {
    return f();
  } catch {
    return '';
  }
};

/** Where HEAD is, said for a kept worktree whose HEAD isn't on the session's branch; empty when it is. */
function headNote(w: Worktree): string {
  let onBranch = '';
  try {
    onBranch = git(w.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  } catch {}
  if (onBranch === w.branch) return '';
  if (onBranch) return `\n  HEAD is on ${onBranch}, not ${w.branch}; what ${w.branch} holds is kept`;
  const sha = git(w.path, ['rev-parse', '--short=8', 'HEAD']);
  return `\n  HEAD is detached at ${sha}; keep what it holds with: git -C ${w.path} branch <name> ${sha}`;
}

/** Remove the worktree if nothing happened in it; otherwise keep it and say how to merge. */
export function finishWorktree(w: Worktree): { removed: boolean; message: string } {
  let dirty = '';
  let ahead = 0;
  let ignored: string[];
  try {
    dirty = git(w.path, ['status', '--porcelain']);
    ahead = ownCommits(w);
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
    message: `worktree kept (${what}): ${w.path}${safely(() => headNote(w))}\n  ${dirty ? `commit there (git -C ${w.path} commit -am …), then ` : ''}merge with: git merge ${w.branch}\n  or discard: git worktree remove --force ${w.path} && git branch -D ${w.branch}`,
  };
}
