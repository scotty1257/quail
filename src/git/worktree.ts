import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { linkProblem, realRoot, realTarget, within } from '../pathutil';
import { confinement, isOpenToAll, stoppedByAnotherSandbox } from '../sandbox';
import { singleQuoted } from '../tools/registry';
import { childEnv } from '../util/childenv';
import { readSmallFile } from '../util/smallfile';
import { askGitSync, type Repository } from './ask';
import { type Checkout, gitDirOf, isSetApart, knowsCheckout, worktreesIn, writtenPlace } from './checkout';
import { gitProgram } from './program';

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
const GIT_TIMEOUT_MS = 30_000;

/** What git says of `folder`, with none of the programs started that its config names (src/git/ask.ts). */
const ask = (folder: string, args: string[], repository?: Repository): string =>
  askGitSync(folder, args, { timeoutMs: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, repository }).trim();

/** What git writes to make or delete a branch: the config is for `branch -D`, which takes out what it says of that one. */
const BRANCH_STORES = [
  ...['refs', 'logs', 'reftable', 'packed-refs', 'packed-refs.lock', 'packed-refs.new'],
  ...['config', 'config.lock'],
];

/**
 * The same for git's words that make or delete a branch. The hook that git has for it (reference-transaction) is off.
 * `common` is the repository's own folder as it was found to be the project's: a command that was left running can lead
 * `.git` to another repository at any moment, and git may write in none but this one.
 *
 * git is told that folder too, and doesn't look for it again: one without a switch for that event (ALWAYS in
 * src/git/ask.ts) starts a hook that comes after the look at the config, and what it may write here is the config of the
 * project's repository. In there only who can write that anyway can name one.
 */
function changeBranch(root: string, common: string, args: string[]): string {
  const changes = BRANCH_STORES.map((name) => join(common, name));
  const repository = { GIT_DIR: common };
  return askGitSync(root, ['branch', ...args], { timeoutMs: GIT_TIMEOUT_MS, changes, repository }).trim();
}

/**
 * Runs shell code of quail's own, with `args` as its $1 and so on, that may write in the folders and files `open` alone.
 * quail itself would write wherever a link leads that a command has put there, after a look at it too.
 */
function writeWithin(open: string[], code: string, args: string[]): void {
  const { words, env } = confinement(realRoot(tmpdir()), open, { isOffline: true });
  const [program, ...rest] = [...words, '/bin/sh', '-c', code, 'sh', ...args];
  execFileSync(program!, rest, { env: childEnv(env), stdio: ['ignore', 'ignore', 'pipe'], timeout: GIT_TIMEOUT_MS });
}

/** Makes folders, with those above them, that are all in `open`. */
const makeFolders = (open: string[], folders: string[]): void => writeWithin(open, '/bin/mkdir -p -- "$@"', folders);

/** The variables that name another repository, index or run, as `git rev-parse --local-env-vars` lists them. */
const ABOUT_ANOTHER_REPOSITORY = [
  ...['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX'],
  ...['GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE'],
  ...['GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE'],
];

/** Runs git with its words in a folder, and returns what it prints. */
type RunGit = (folder: string, args: string[], repository?: Repository) => string;

/**
 * Git with the programs that the owner's config and the project's name for the worktree at `path`: only with them are
 * its files right (git-lfs, git-crypt) and set up (a post-checkout hook). A command of a session can have planted others,
 * so they get the sandbox of a command in that worktree, which may write in the folders `also` as well. Those must not
 * have anything in them that says what git runs elsewhere: the config and hooks of the project stay closed.
 *
 * They have the network when the worktree `isNew`: git-lfs and a partial clone fetch files then. After a session it is
 * off, as they may be the session's, and that may have read a secret. Nor can they put a link in the place of a new one,
 * which the session's own sandbox would follow.
 *
 * The fsmonitor is off. Git's own is a daemon, which would stay behind in this sandbox and serve the owner's git.
 */
function gitWithPrograms(path: string, also: string[], { isNew }: { isNew: boolean }): RunGit {
  const { words, env } = confinement(path, also, { isOffline: !isNew, keepsProject: isNew });
  return (folder, args, repository) => {
    const own = ['-C', folder, '-c', 'core.fsmonitor=false'];
    const [program, ...rest] = [...words, gitProgram(path), ...own, ...args];
    const variables = childEnv(env);
    for (const name of ABOUT_ANOTHER_REPOSITORY) delete variables[name];
    return execFileSync(program!, rest, {
      env: { ...variables, ...repository },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    });
  };
}

/** A folder that git names for the checkout at `root`, by its real path. */
const gitFolder = (root: string, word: '--git-common-dir' | '--absolute-git-dir'): string =>
  realRoot(ask(root, ['rev-parse', '--path-format=absolute', word]));

/** The checkout at `root`, as its `.git` has it now. */
const checkoutAt = (root: string): Checkout => ({
  root,
  common: gitFolder(root, '--git-common-dir'),
  gitDir: gitFolder(root, '--absolute-git-dir'),
});

/** Where git will keep a new worktree of that name: as git does, the first that is free of x, x1, x2 and so on. */
function newGitDir(common: string, name: string): string {
  let dir = join(common, 'worktrees', name);
  for (let n = 1; existsSync(dir); n++) dir = join(common, 'worktrees', `${name}${n}`);
  return dir;
}

/**
 * What else git writes in the repository's own folder when it makes a worktree on `branch`: that branch, and the lock of
 * the file that has the others, which it leaves as it is.
 */
const branchFiles = (common: string, branch: string): string[] =>
  ['packed-refs.lock', `refs/heads/${branch}`, `refs/heads/${branch}.lock`, `logs/refs/heads/${branch}`].map((file) =>
    join(common, file),
  );

/**
 * Whether the repository's own folder is this checkout's: it is in it, or it knows the checkout (knowsCheckout). A
 * command can replace `.git` by a file that leads to any repository of the owner's.
 */
const isItsOwn = (checkout: Checkout): boolean =>
  within(checkout.root, checkout.common) || knowsCheckout(checkout, GIT_TIMEOUT_MS);

/**
 * What the owner can do about a repository that doesn't have the folder as a checkout, if it was them who put one of the
 * two where it is. Nothing where that would take the repository away from another checkout, its main one or the one it
 * has this worktree for, nor where any command can have made it. The command is for the owner's shell to run.
 */
function ownersRemedy({ root, common, gitDir }: Checkout): string {
  if (isOpenToAll(common)) return '';
  const [repository, folder] = [singleQuoted(common), singleQuoted(root)];
  if (gitDir === common) {
    if (basename(common) === '.git') return '';
    return `. Only if you keep this project's repository there yourself, tell it so: git --git-dir=${repository} config core.worktree ${folder}`;
  }
  const place = dirname(gitDir) === join(common, 'worktrees') ? writtenPlace(gitDir) : undefined;
  if (!place || (existsSync(join(place, '.git')) && realRoot(place) !== root)) return '';
  return `. Only if you moved this folder yourself, tell it so: git --git-dir=${repository} worktree repair ${folder}`;
}

/**
 * Where git-lfs keeps its files, for a new worktree: it puts there what it fetches. Nothing in there says what git runs.
 * A folder that the config names for them (`lfs.storage`) stays closed: a command can write the project's config, and one
 * store for all repositories has the files of the others too. git-lfs only reads there when it has what it needs.
 */
const filterStores = (checkout: Checkout): string[] => (isItsOwn(checkout) ? [join(checkout.common, 'lfs')] : []);

/** Where git puts what a partial clone left out and a checkout needs. Not open for other clones, whose checkout only reads. */
function fetchedObjects(checkout: Checkout): string[] {
  const packs = join(checkout.common, 'objects', 'pack');
  const isPartial = existsSync(packs) && readdirSync(packs).some((name) => name.endsWith('.promisor'));
  return isPartial && isItsOwn(checkout) ? [join(checkout.common, 'objects')] : [];
}

function defaultWorktreeName(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Where a session started in `sub` runs inside the worktree. A folder git has no committed file in (new, or all
 * ignored) isn't in the fresh checkout, so it is created there: the session then starts in the same relative place and
 * nothing of the owner's is touched. If it can't be made, the worktree root is used.
 *
 * So it is when a link leads out of the worktree on the way there, as an earlier session or a hook can leave one: the
 * session may write in all of the folder it runs in.
 */
function existingFolder(path: string, sub: string): string {
  // A cwd reached through a symlink can sit "outside" git's toplevel; joining that would make a folder in the
  // owner's repo, so the worktree root is used and nothing is created.
  if (sub === '..' || sub.startsWith('../') || isAbsolute(sub)) return path;
  const dir = join(path, sub);
  try {
    if (!existsSync(dir)) makeFolders([path], [dir]);
    const real = realTarget(dir);
    return real && within(path, real) && statSync(real).isDirectory() ? real : path;
  } catch {
    return path;
  }
}

/** Throws a sentence, with a name to use instead, when git wouldn't take the branch `safe` makes (`a..b`, `x.lock`). */
function checkBranchName(root: string, name: string, safe: string): void {
  try {
    ask(root, ['check-ref-format', `refs/heads/quail/${safe}`]);
  } catch {
    const other = safe.replace(/\.+/g, '-').replace(/^-+|-+$/g, '');
    const advice = other ? `Try --worktree=${other}.` : 'Use letters, digits and dashes.';
    throw new Error(
      `--worktree can't use the name “${name}”: it names a git branch, and git doesn't allow that. ${advice}`,
    );
  }
}

/**
 * Git's own reason for a failed command, or the last words of a program that it or quail started, without the command
 * line and hints Node's error message puts round it: that would be the whole sandbox.
 */
function gitReason(e: unknown): string {
  const { stderr, status, message, code } = e as Error & {
    stderr?: string | Buffer;
    status?: number | null;
    code?: string;
  };
  if (code === 'ETIMEDOUT') return `it took longer than ${GIT_TIMEOUT_MS / 1000} seconds`;
  const said = String(stderr ?? '');
  // A hook or filter that starts a sandbox of its own gets these words too, in quail's.
  const stopped =
    /sandbox_apply: Operation not permitted/.test(said) && stoppedByAnotherSandbox('start one of its own');
  if (stopped) return stopped;
  // Git ends the line with a semicolon when a hint follows on the next.
  const reason = said.match(/^fatal: (.*?);?$/m)?.[1] ?? said.split('\n').filter(Boolean).at(-1);
  return reason ?? (typeof status === 'number' ? `git ended with exit code ${status}` : message.split('\n')[0]!);
}

/**
 * The name of the worktree that `name` opens in `folder`, as the disk has it. The Mac's finds `Fix` under `fix` too, and
 * git's own records of it have the first one's letters.
 */
function nameOnDisk(folder: string, name: string): string {
  if (!existsSync(join(folder, name))) return name;
  const names = readdirSync(folder);
  return names.includes(name) ? name : (names.find((n) => n.toLowerCase() === name.toLowerCase()) ?? name);
}

/**
 * Takes away an empty folder in the place of a new worktree, as a quail that was killed can leave one. It throws for any
 * other folder there: a session in it would be without the project's files, and git in it would work on the checkout
 * around it, which is the owner's own.
 */
function makeRoom(path: string): void {
  if (!existsSync(path)) return;
  try {
    rmdirSync(path);
  } catch {
    throw new Error(
      `${path} is there already, but git doesn't list it as a worktree of this project. Move it away, or start with another name: --worktree=<name>`,
    );
  }
}

/** The commit that a worktree and `head` both come from; `head` when the branch in it shares none, or has no commit. */
const sharedCommit = (path: string, gitDir: string, head: string): string =>
  safely(() => ask(path, ['merge-base', 'HEAD', head], { GIT_DIR: gitDir, GIT_WORK_TREE: path })) || head;

export function createWorktree(cwd: string, name = defaultWorktreeName()): Worktree {
  let root: string;
  try {
    root = realRoot(ask(cwd, ['rev-parse', '--show-toplevel']));
  } catch {
    throw new Error('--worktree needs a git repository');
  }
  // A command can have written that in the project's config, and the session would start in whatever project it names.
  if (!within(root, realRoot(cwd)))
    throw new Error(
      `--worktree can't be used in ${cwd}: git is set up there as if its files are in ${root}. Take core.worktree out of its git config, or start quail in ${root}`,
    );
  // git goes past a `.git` that it can't read, which a command can have broken, and the worktree would be another
  // project's.
  if (isSetApart(realRoot(cwd), root))
    throw new Error(
      `--worktree can't be used in ${cwd}: git can't read this project's .git, and takes it for a folder of the repository in ${root}. A command may have changed .git, so look at it first`,
    );
  const all = worktreesIn(root);
  const safe = nameOnDisk(all, name.replace(/[^\w.-]/g, '-').replace(/^-+|-+$/g, '') || defaultWorktreeName());
  const branch = `quail/${safe}`;
  checkBranchName(root, name, safe);
  const path = join(all, safe);
  // A session may write all of the folder it runs in, so a link that a command left there would open the folder that it
  // leads to.
  const problem = linkProblem(path);
  if (problem) throw new Error(`--worktree can't be used in ${root}: ${problem}`);
  const sub = relative(root, cwd);

  const checkout = checkoutAt(root);
  const { common } = checkout;
  // A worktree is written down there, with programs at work that a command may have chosen. They could have any folder
  // written down in its place, and the project would get the rules and the trust of the other repository.
  if (!isItsOwn(checkout))
    throw new Error(
      `--worktree can't be used in ${root}: its .git leads to ${common}, and that repository doesn't have this folder as a checkout. A command may have changed .git, so look at it first${ownersRemedy(checkout)}`,
    );
  const gitDir = gitDirOf(common, path);
  const isThere = gitDir !== undefined && existsSync(path);
  // One that is there can be gone back into: git writes nothing for that.
  const stopped = isThere ? undefined : stoppedByAnotherSandbox('have git fill a worktree with files');
  if (stopped) throw new Error(`--worktree can't be used in ${root}: ${stopped}. Start quail outside of that sandbox`);
  excludeWorktrees(checkout);

  let base: string;
  try {
    base = ask(root, ['rev-parse', 'HEAD']);
  } catch {
    throw new Error('--worktree needs at least one commit');
  }
  if (isThere) {
    // Re-entering an existing worktree by name.
    return { cwd: existingFolder(path, sub), path, branch, base: sharedCommit(path, gitDir, base), root };
  }
  makeRoom(path);
  try {
    const also = [
      ...[newGitDir(common, safe), ...branchFiles(common, branch)],
      ...[...filterStores(checkout), ...fetchedObjects(checkout)],
    ];
    const git = gitWithPrograms(path, also, { isNew: true });
    // Both are git's to make, but in the sandbox it can't: they hold other worktrees too.
    const folders = [all, join(common, 'worktrees')];
    makeFolders([join(root, '.quail'), folders[1]!], folders);
    makeBranch(checkout, branch, base);
    git(root, ['worktree', 'add', path, branch]);
  } catch (e) {
    // git takes back a worktree that it couldn't fill with files, but for the folder itself, which its sandbox keeps in
    // its place. It leaves one whose hook failed.
    safely(() => String(rmdirSync(path)));
    const next = existsSync(path)
      ? `\nIts files are there, in ${path}, but the post-checkout hook failed. In quail's sandbox it may write in the worktree, but not in the project. Set up what is missing, then start quail with --worktree=${safe} again.`
      : closedStoreNote(root, common);
    throw new Error(`git couldn't make the worktree: ${gitReason(e)}${next}`);
  }
  return { cwd: existingFolder(path, sub), path, branch, base, root };
}

/**
 * Makes the session's branch at the commit `base`, unless it is there: `worktree add -b` would have git write the
 * project's config for it (branch.autoSetupMerge), which is closed in the sandbox.
 */
function makeBranch({ root, common }: Checkout, branch: string, base: string): void {
  try {
    ask(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { GIT_DIR: common });
  } catch {
    changeBranch(root, common, ['--no-track', branch, base]);
  }
}

/** More than anyone writes by hand in a list of names. */
const MAX_EXCLUDE = 1024 * 1024;

/** The line that keeps the worktrees out of the main checkout's `git status`. */
const EXCLUDED = '.quail/worktrees/';

/** Adds that line where it is missing. Throws a sentence when it can't. */
function excludeWorktrees({ root, common }: Checkout): void {
  const info = join(common, 'info');
  const exclude = join(info, 'exclude');
  const refusal = (why: string) =>
    new Error(`--worktree can't be used in ${root}: quail adds a line to ${exclude}, and ${why}`);
  // A command can have put a pipe there, and quail would wait for good, deaf to Ctrl-C.
  const found = readSmallFile(exclude, MAX_EXCLUDE) ?? { text: '' };
  if ('problem' in found) throw refusal(found.problem);
  const current = found.text;
  if (current.split('\n').includes(EXCLUDED)) return;
  const line = `${current && !current.endsWith('\n') ? '\n' : ''}${EXCLUDED}`;
  try {
    writeWithin([info, exclude], '/bin/mkdir -p -- "$1" && printf "%s\\n" "$3" >> "$2"', [info, exclude, line]);
  } catch (e) {
    throw refusal(`${gitReason(e)}. You can add it yourself: ${EXCLUDED}`);
  }
}

/** How many names `finishWorktree` lists before saying "and N more". */
const SHOWN_IGNORED = 5;

/** Git at work in a session's worktree. */
interface InWorktree {
  /** Asks without starting a program. */
  ask: (args: string[]) => string;
  /** Runs git with the project's programs, so that a filter gives the same answer as when it filled the files in. */
  git: RunGit;
  /** The worktree's own repository, whatever the session did to the `.git` in it. */
  repository: Repository;
  /** The folder of the repository that has the worktree, whatever the project's `.git` leads to by now. */
  common: string;
  /** Whether the owner told git to leave the worktree alone (`git worktree lock`). */
  isLocked: boolean;
}

/**
 * Throws when git doesn't know the worktree (any more), or when a link is in its place.
 *
 * git-lfs writes a file to its store to say whether it has changed. It gets one in the worktree's own git folder, which
 * goes with the worktree: the project's may be anywhere, and is closed to what a session may have planted.
 */
function gitIn(w: Worktree): InWorktree {
  const problem = linkProblem(w.path);
  if (problem) throw new Error(problem);
  const common = gitFolder(w.root, '--git-common-dir');
  const gitDir = gitDirOf(common, w.path);
  if (!gitDir) throw new Error("git doesn't list it as a worktree of the project");
  const repository = { GIT_DIR: gitDir, GIT_WORK_TREE: w.path };
  const inSandbox = gitWithPrograms(w.path, [gitDir], { isNew: false });
  const git: RunGit = (folder, args, repo) =>
    inSandbox(folder, ['-c', `lfs.storage=${join(gitDir, 'lfs')}`, ...args], repo);
  const isLocked = existsSync(join(gitDir, 'locked'));
  return { ask: (args) => ask(w.path, args, repository), git, repository, common, isLocked };
}

/** Whether something in the worktree isn't committed. Both options are the owner's to set otherwise, for their eyes. */
const isDirty = (w: Worktree, { git, repository }: InWorktree): boolean =>
  git(w.path, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'], repository) !== '';

/**
 * Files in the worktree that git ignores, one path per entry. `--directory` is left out so each file is named.
 * Removing the worktree deletes these for good, and `git status` never shows them, so `finishWorktree` checks
 * them too. Split on NUL, not newline, so a name with a newline or leading space comes through intact.
 */
const ignoredFiles = (w: Worktree, { git, repository }: InWorktree): string[] =>
  git(w.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], repository)
    .split('\0')
    .filter(Boolean);

/**
 * How many commits the session made that no other ref holds: those of the branch and of wherever HEAD is now, minus
 * the start and everything on another branch, remote or tag. Counting `base..HEAD` alone said 0 once the session
 * switched to another branch or detached HEAD, and the branch was then deleted with its commits (#254). Commits
 * already merged elsewhere don't count: deleting the branch loses nothing. A branch that can't be read throws, and
 * the worktree is kept.
 */
function ownCommits(w: Worktree, { ask }: InWorktree): number {
  const tips = ['HEAD'];
  if (ask(['for-each-ref', `refs/heads/${w.branch}`])) tips.push(`refs/heads/${w.branch}`);
  const args = ['rev-list', '--count', ...tips, '--not', w.base, `--exclude=${w.branch}`, '--branches'];
  const count = ask([...args, '--remotes', '--tags']);
  if (!/^\d+$/.test(count)) throw new Error('git gave no number of commits');
  return Number(count);
}

const safely = (f: () => string) => {
  try {
    return f();
  } catch {
    return '';
  }
};

/** Where HEAD is, said for a kept worktree whose HEAD isn't on the session's branch; empty when it is. */
function headNote(w: Worktree, { ask }: InWorktree): string {
  const onBranch = safely(() => ask(['symbolic-ref', '--quiet', '--short', 'HEAD']));
  if (onBranch === w.branch) return '';
  if (onBranch) return `\n  HEAD is on ${onBranch}, not ${w.branch}; what ${w.branch} holds is kept`;
  const sha = ask(['rev-parse', '--short=8', 'HEAD']);
  return `\n  HEAD is detached at ${sha}; keep what it holds with: git -C ${singleQuoted(w.path)} branch <name> ${sha}`;
}

/** Why a filter may have failed that keeps its files in a folder that the config names: that one is closed to it. */
function closedStoreNote(root: string, common: string): string {
  const store = safely(() => ask(root, ['config', '--get', 'lfs.storage']));
  // As git-lfs has it, which knows no `~`.
  return store
    ? `\n  git-lfs keeps its files in ${resolve(common, store)}, and quail lets no filter write there. If some are missing, get them with: git lfs fetch`
    : '';
}

/** Remove the worktree if nothing happened in it; otherwise keep it and say how to merge. */
export function finishWorktree(w: Worktree): { removed: boolean; message: string } {
  const kept = (message: string) => ({ removed: false, message });
  let inside: InWorktree | undefined;
  let dirty: boolean;
  let ahead: number;
  let ignored: string[];
  try {
    inside = gitIn(w);
    dirty = isDirty(w, inside);
    ahead = ownCommits(w, inside);
    ignored = ignoredFiles(w, inside);
  } catch (e) {
    const discard = discardCommand(w, inside);
    return kept(
      `worktree kept at ${w.path}: couldn't check it for changes (${gitReason(e)})\n  look at it yourself, then discard it if nothing's needed: ${discard}`,
    );
  }
  const discard = discardCommand(w, inside);
  if (!dirty && !ahead && ignored.length) {
    const shown = ignored.slice(0, SHOWN_IGNORED).join(', ');
    const more = ignored.length - SHOWN_IGNORED;
    return kept(
      `worktree kept at ${w.path}: it has files git ignores (${shown}${more > 0 ? ` and ${more} more` : ''})\n  they aren't committed, so copy what you need out, then discard: ${discard}`,
    );
  }
  if (!dirty && !ahead) return remove(w, inside, discard);
  const what = [ahead ? `${ahead} commit${ahead === 1 ? '' : 's'}` : '', dirty ? 'uncommitted changes' : '']
    .filter(Boolean)
    .join(' and ');
  return kept(
    `worktree kept (${what}): ${w.path}${safely(() => headNote(w, inside))}\n  ${dirty ? `commit there (git -C ${singleQuoted(w.path)} commit -am …), then ` : ''}merge with: git merge ${w.branch}\n  or discard: ${discard}`,
  );
}

/** What the owner types to throw a worktree away. One `--force` isn't enough for git to remove a locked one. */
function discardCommand(w: Worktree, inside: InWorktree | undefined): string {
  const path = singleQuoted(w.path);
  const unlock = inside?.isLocked ? `git worktree unlock ${path} && ` : '';
  return `${unlock}git worktree remove --force ${path} && git branch -D ${w.branch}`;
}

/** Removes a worktree in which nothing was done. Git looks once more, and refuses one that is locked or has submodules. */
function remove(w: Worktree, { git, common }: InWorktree, discard: string): { removed: boolean; message: string } {
  try {
    git(w.root, ['worktree', 'remove', w.path]);
  } catch (e) {
    const message = `worktree kept at ${w.path}: git wouldn't remove it (${gitReason(e)})\n  it has no changes, so discard it if it isn't needed: ${discard}`;
    return { removed: false, message };
  }
  safely(() => changeBranch(w.root, common, ['-D', w.branch]));
  return { removed: true, message: `no changes — removed worktree ${w.branch}${branchNote(w, common)}` };
}

/** What there is to say of the branch of a worktree that was removed: nothing when it is gone as well. */
function branchNote(w: Worktree, common: string): string {
  const isLeft = safely(() => ask(w.root, ['for-each-ref', `refs/heads/${w.branch}`]));
  // The owner would delete the branch of that name in the repository that .git leads to now.
  if (safely(() => gitFolder(w.root, '--git-common-dir')) !== common)
    return `, but the project's .git was changed meanwhile: look at it before you use git there. The branch may be left`;
  return isLeft ? `, but not its branch: git branch -D ${w.branch}` : '';
}
