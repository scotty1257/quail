import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { realRoot, within } from '../pathutil';
import { isOpenToAll } from '../sandbox';
import { smallFileText } from '../util/smallfile';
import { askGitSync } from './ask';

/**
 * Which repository a folder belongs to, for what quail keeps by repository: saved rules and trust (src/settings.ts), and
 * what a worktree's filters may write in it (src/git/worktree.ts). The `.git` of a checkout can't say it alone. A command
 * in the sandbox can write that, and put a file, a link or a folder there that leads to any repository of the owner's.
 * So the repository has to say it as well, from its own folder, where a command in another project can't write, nor mount
 * anything (MOUNT_RULES in src/sandbox.ts).
 *
 * For that to hold, quail itself has git write there only for a checkout that the repository has already (createWorktree).
 * It says too much still where a command could write on both sides: one in a folder above both, or one in each of them.
 *
 * A folder inside a checkout needs no such word, and there git goes by what is missing: it takes a project whose `.git`
 * is gone, or can't be read, for a part of the repository above it. So one with any `.git` of its own stands for itself
 * (isSetApart), and the sandbox lets no command take away the one of its project (ownGit in src/sandbox.ts). Nothing
 * tells such a project from a new folder once its `.git` is gone some other way: by a command in a folder above it or,
 * in a temp folder, by any command. Nor does anything tell a bare repository there whose files are gone.
 */

/** A checkout as its `.git` has it, by real paths. */
export interface Checkout {
  /** The folder of its files. */
  root: string;
  /** The repository's own folder, which the main checkout and all its worktrees share. */
  common: string;
  /** Git's folder for this checkout: for a linked worktree one in `common`, else `common` itself. */
  gitDir: string;
}

/** Where quail makes the worktrees of a session that was started in the checkout at `root`. */
export const worktreesIn = (root: string): string => join(root, '.quail', 'worktrees');

/**
 * Whether a path that was written down is this real one, by its name alone. A Mac's disk finds a folder by its name in
 * other letters too, and a command can give it such a name. What git writes in a repository are real paths. A link on the
 * way there now was put there since, as any command can in a temp folder where a worktree is or was, and would have the
 * repository know whatever folder it leads to.
 */
const isWritten = (written: string, path: string): boolean => {
  const [a, b] = [written, path].map((name) => name.normalize('NFC').toLowerCase());
  return a === b;
};

/**
 * Where the worktree is that git keeps in `gitDir`, as it was written down there. Undefined when nothing is that can be
 * read: a command may have made the repository, with a pipe in there that would hold quail up for good.
 */
export function writtenPlace(gitDir: string): string | undefined {
  const written = smallFileText(join(gitDir, 'gitdir'));
  return written && dirname(resolve(gitDir, written));
}

/**
 * The folder in the repository's own where git keeps the worktree at the real path `path`, or undefined when it has none
 * there. It is looked up from that side, as the `.git` in a worktree is a file that any command in it can write.
 */
export function gitDirOf(common: string, path: string): string | undefined {
  const all = join(common, 'worktrees');
  if (!existsSync(all)) return undefined;
  const dirs = readdirSync(all).map((name) => join(all, name));
  return dirs.find((dir) => {
    const place = writtenPlace(dir);
    return place !== undefined && isWritten(place, path);
  });
}

/** How git lists the setting, with a newline before its value. */
const WORKTREE_SETTING = 'core.worktree\n';

/** Where the config in a repository's own folder says that its files are, as in a submodule's: undefined when it doesn't. */
function filesOf(common: string, timeoutMs: number): string | undefined {
  const listed = askGitSync(common, ['config', '--list', '-z'], { timeoutMs, repository: { GIT_DIR: common } });
  const setting = listed.split('\0').findLast((line) => line.startsWith(WORKTREE_SETTING));
  return setting && resolve(common, setting.slice(WORKTREE_SETTING.length));
}

/**
 * Whether the repository knows the checkout, by what is in its own folder: as its worktree, or as the submodule whose
 * files its config says are there. Of a main checkout that has its repository elsewhere (`git init --separate-git-dir`, a
 * `.git` that is a link) nothing in there says so, and it is not known.
 */
export function knowsCheckout({ root, common, gitDir }: Checkout, timeoutMs: number): boolean {
  if (gitDir !== common) return gitDir === gitDirOf(common, root);
  const files = filesOf(common, timeoutMs);
  return files !== undefined && isWritten(files, root);
}

/**
 * Whether `folder` or one between it and the checkout at `root` above it has a `.git` of any kind, all by real paths. It
 * is, or was, a project of its own then: git looks further up only past one that it can't read.
 */
export function isSetApart(folder: string, root: string): boolean {
  for (let at = folder; at !== root && within(root, at); at = dirname(at))
    if (lstatSync(join(at, '.git'), { throwIfNoEntry: false })) return true;
  return false;
}

const TIMEOUT_MS = 2000;

/** What git says of the checkout that `folder` is in. Throws where there is none, as in a bare repository. */
function claimedCheckout(folder: string): Checkout {
  const words = ['--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir'];
  const said = askGitSync(folder, ['rev-parse', ...words], { timeoutMs: TIMEOUT_MS });
  const [root = '', common = '', gitDir = ''] = said.split('\n').map((path) => realRoot(path));
  return { root, common, gitDir };
}

/**
 * The checkout that `folder` is in, when its repository is the `.git` in it or knows it (knowsCheckout). Undefined for
 * any other, outside a checkout and when git fails: such a folder stands for itself.
 *
 * What git says is no more than a claim. A command writes the `.git` that it goes by, `core.worktree` in there can name
 * any folder, a newline in a folder's name makes two paths of one, and a link can take a folder's place right after.
 */
export function knownCheckout(folder: string): Checkout | undefined {
  try {
    const checkout = claimedCheckout(folder);
    const { root, common } = checkout;
    const real = realRoot(folder);
    if (!within(root, real) || isSetApart(real, root)) return undefined;
    // The root is the folder itself or one above it, where a command here can't make a `.git` (but in a temp folder).
    if (common === join(root, '.git')) return existsSync(common) ? checkout : undefined;
    // Any other repository in the checkout is a project of its own, and a command here can write in it what it likes.
    if (within(root, common) || !knowsCheckout(checkout, TIMEOUT_MS)) return undefined;
    const maker = madeIn(root);
    // A quail that asked less of a checkout had git write a worktree down wherever the `.git` led to at that moment.
    if (maker) return knownCheckout(maker)?.common === common ? checkout : undefined;
    // What is written there can be from a command in any project.
    return isOpenToAll(common) ? undefined : checkout;
  } catch {
    return undefined;
  }
}

/** The checkout in which quail made the worktree at the real path `root`, by its place: undefined for any other folder. */
function madeIn(root: string): string | undefined {
  const maker = resolve(root, '..', '..', '..');
  return isWritten(worktreesIn(maker), dirname(root)) ? maker : undefined;
}
