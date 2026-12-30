import { isAbsolute } from 'node:path';
import { askGit } from './ask';

/** What git says of a folder in one look. */
export interface GitGlance {
  /** Left out when the head is detached. */
  branch?: string;
  /**
   * The files in the folder that are changed, staged or untracked, each once. A folder in it with nothing tracked is one,
   * as in `git status`.
   */
  changed: number;
}

/** How long git may take over one folder, all its commands together. */
const GLANCE_MS = 2000;
/** How long one answer about many folders waits for git: some of them may be stuck, and four are looked at at once. */
const ANSWER_MS = 4000;
/** Room for the status of a repository with some 100,000 changed files. */
const MAX_OUTPUT = 50_000_000;

/**
 * The branch of the repository `folder` is in, and how many files in the folder are not as they were committed. What
 * changed elsewhere in the repository is not the folder's. Undefined when the folder is in no repository, or in one above
 * it that keeps none of its files, as a home folder's dotfiles do: that one's branch says nothing about it. Undefined
 * also when git fails, takes longer than `withinMs` or can't be kept from running what a config names.
 *
 * It is for a page that lists folders, so looking at one must neither change it nor run anything from it. `git status`
 * alone would: it starts the fsmonitor, the filters and, once it has written the index, the hook that .git/config names,
 * and fetches what a partial clone left out. Here git starts no program at all. The owner's own config still says which
 * files are ignored, but their filters are off too: git-lfs goes by the repository's config for where it writes hooks
 * and objects. So a file of git-lfs's counts as changed when git compares it: when its date changed since git last did,
 * and when it was written in the same second as the index, as after a clone or a switch of branches.
 *
 * Three things are left. git reads the config again for the status, so a filter that something writes to it in the
 * milliseconds after the listing does run, on a Mac in a sandbox (src/git/ask.ts). For a split or a sparse index git
 * keeps house whatever it is asked: it sets the date of the first one's shared file, and may store the trees that the
 * second one leaves out, both not where that sandbox is. And a `.git` that leads to another repository, as a linked
 * worktree's does, has that one's branch.
 *
 * Who asks about a folder that is being looked at, or waits to be, shares that look.
 */
export function gitGlance(folder: string, withinMs = GLANCE_MS): Promise<GitGlance | undefined> {
  return askAbout(folder, withinMs);
}

/**
 * gitGlance of each folder, in their order, after `answerMs` at the latest: one that git has not answered for by then
 * is undefined, as is one that is left undefined here.
 */
export async function gitGlances(
  folders: (string | undefined)[],
  answerMs = ANSWER_MS,
): Promise<(GitGlance | undefined)[]> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, answerMs, undefined);
  });
  try {
    return await Promise.all(
      folders.map((folder) => (folder === undefined ? undefined : askAbout(folder, GLANCE_MS, late))),
    );
  } finally {
    clearTimeout(timer);
  }
}

/** One look at a folder, which waits for its turn or runs. `end` stops it, or keeps it from starting git at all. */
interface Look {
  answer: Promise<GitGlance | undefined>;
  end: AbortController;
  /** How many wait for the answer. */
  askers: number;
}

/** The looks somebody waits for, by folder. */
const looks = new Map<string, Look>();

/** What the look at a folder says, or undefined when `late` comes first. The last to leave a look ends it. */
async function askAbout(folder: string, withinMs: number, late?: Promise<undefined>): Promise<GitGlance | undefined> {
  // git would answer for quail's own folder.
  if (!isAbsolute(folder)) return undefined;
  const look = looks.get(folder) ?? startLook(folder, withinMs);
  look.askers += 1;
  try {
    return await (late ? Promise.race([look.answer, late]) : look.answer);
  } finally {
    look.askers -= 1;
    if (look.askers === 0) {
      // Forgotten first, so that nobody joins a look that was ended.
      looks.delete(folder);
      look.end.abort();
    }
  }
}

function startLook(folder: string, withinMs: number): Look {
  const end = new AbortController();
  const look = { answer: inTurn(() => lookAt(folder, withinMs, end)), end, askers: 0 };
  looks.set(folder, look);
  return look;
}

async function lookAt(folder: string, withinMs: number, end: AbortController): Promise<GitGlance | undefined> {
  const timer = setTimeout(() => end.abort(), withinMs);
  try {
    const ask = (...args: string[]) => askGit(folder, args, { signal: end.signal, maxBuffer: MAX_OUTPUT });
    const status = (await ask(...STATUS)).split('\0');
    const [inside, ...prefix] = (await ask('rev-parse', '--is-inside-work-tree', '--show-prefix')).split('\n');
    // core.worktree can put the repository's files anywhere, and the status is of those.
    if (inside !== 'true') return undefined;
    const isTop = prefix.join('') === '';
    return isTop || hasTracked(status) || (await ask('ls-files', '-z', '--', '.')) ? glanceOf(status) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Submodules are left out altogether: to say whether one has changes git starts another `git status` in it, which
 * follows the submodule's own config. Without renames git need not read the files' contents to pair them up. The `.` is
 * the folder, where git starts; its name would be read as a pattern.
 */
const STATUS = [
  ...['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z'],
  ...['--no-renames', '--ignore-submodules=all', '--', '.'],
];

/**
 * Whether the status names a file that the repository keeps. It names none of a folder that has no changes, which looks
 * the same as one that the repository ignores.
 */
const hasTracked = (status: string[]): boolean => status.some((line) => /^[12u] /.test(line));

/** What `git status --porcelain=v2 -z` says: headers (`# branch.head main`), then an entry for each file. */
function glanceOf(status: string[]): GitGlance {
  const head = status.find((line) => line.startsWith(BRANCH))?.slice(BRANCH.length);
  if (head === undefined) throw new Error('git left out the branch.');
  // Changed, renamed, unmerged and untracked.
  const changed = status.filter((line) => /^[12u?] /.test(line)).length;
  return { ...(head !== DETACHED && { branch: head }), changed };
}

const BRANCH = '# branch.head ';
/** What git says in place of a branch. */
const DETACHED = '(detached)';

/** How many folders git looks at at once, whoever asks: a page asks for all of its projects together. */
const AT_ONCE = 4;
let looking = 0;
const waiting: (() => void)[] = [];

/** `look`'s result, once fewer than AT_ONCE others are at it. */
async function inTurn<T>(look: () => Promise<T>): Promise<T> {
  // One that ends hands its place to the first that waits, so the count stays.
  if (looking >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  else looking += 1;
  try {
    return await look();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else looking -= 1;
  }
}
