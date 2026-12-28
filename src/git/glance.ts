import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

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
/** Room for the names of a config's settings, a few KB in all. Making something of 10 MB held quail up for seconds. */
const MAX_CONFIG = 1_000_000;
/** More filters than anyone sets up. Handing git some 50,000 of them back held quail up for half a second. */
const MAX_FILTERS = 200;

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
 * and objects. So a file of git-lfs's whose date changed since git last looked at it counts as changed.
 *
 * Three things are left. git reads the config again for the status, so a filter that something writes to it in the
 * milliseconds after the listing does run. For a split or a sparse index git keeps house whatever it is asked: it sets
 * the date of the first one's shared file, and may store the trees that the second one leaves out. And a `.git` that
 * leads to another repository, as a linked worktree's does, has that one's branch.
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
    const settings = [NO_FSMONITOR, ...withoutFilters(await configKeys(folder, end.signal))];
    const ask = async (...args: string[]) => (await git(folder, args, settings, end.signal)).toString();
    const [inside, ...prefix] = (await ask('rev-parse', '--is-inside-work-tree', '--show-prefix')).split('\n');
    // core.worktree can put the repository's files anywhere, and the status would be of those.
    if (inside !== 'true') return undefined;
    const status = (await ask(...STATUS)).split('\0');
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

/** A setting for one run of git, which wins over every config file. */
type Setting = [key: string, value: string];

const NO_FSMONITOR: Setting = ['core.fsmonitor', 'false'];

/**
 * The variables of quail's own environment that git gets: where the owner's config and git itself are, and how far up to
 * look for a repository. Any other GIT_ variable is about another repository or run (quail started from a git hook has
 * GIT_DIR and GIT_INDEX_FILE set, which would answer for that one whatever the folder).
 */
const KEPT_VARIABLES = new Set([
  ...['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_EXEC_PATH'],
  ...['GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM'],
]);

/** What a read-only git prints in `folder`. It rejects when git fails or says too much, and when `end` stops it. */
async function git(
  folder: string,
  args: string[],
  settings: Setting[],
  end: AbortSignal,
  maxBuffer = MAX_OUTPUT,
): Promise<Buffer> {
  // execFile would start git and then stop it. A look that ended before its turn gives its place on at once this way.
  end.throwIfAborted();
  // `-C`, not `cwd`: it is git, which can be stopped, that waits for a folder on a disk that doesn't answer.
  const running = run('git', ['--no-optional-locks', '-C', folder, ...args], {
    env: gitEnv(settings),
    encoding: 'buffer',
    maxBuffer,
    signal: end,
  });
  // The signal alone sends SIGTERM (execFile leaves out `killSignal`), which a git can put off. This one can't be, and
  // a git that writes nothing and has started nothing leaves nothing half done.
  end.addEventListener('abort', () => running.child.kill('SIGKILL'), { once: true });
  return (await running).stdout;
}

/**
 * The settings go in the environment, as `-c` splits at the first `=` and a filter's name may hold one.
 */
function gitEnv(settings: Setting[]): NodeJS.ProcessEnv {
  const own = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') || KEPT_VARIABLES.has(name));
  const pairs = settings.flatMap(([key, value], i) => [
    [`GIT_CONFIG_KEY_${i}`, key],
    [`GIT_CONFIG_VALUE_${i}`, value],
  ]);
  return {
    ...Object.fromEntries([...own, ...pairs]),
    GIT_CONFIG_COUNT: String(settings.length),
    // A partial clone's missing objects: getting one runs the remote's programs (ssh, a helper, `uploadpack`). An older
    // git, as the server's may be, doesn't know the first of these. The second allows no way to reach a remote at all.
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
  };
}

/**
 * The keys that are set in the owner's config and the repository's, with the files they include. A name in one can be any
 * bytes, and quail can give git back only what is text: read as anything else, `[filter "\xff"]` would be emptied under
 * another name and run. So a listing that is not UTF-8 throws. git cuts a name at a NUL both here and for the status, and
 * allows no newline.
 */
async function configKeys(folder: string, end: AbortSignal): Promise<string[]> {
  const listed = await git(folder, ['config', '--list', '--name-only', '-z'], [], end, MAX_CONFIG);
  const keys = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(listed).split('\0');
  // The last one ends in a NUL too.
  if (keys.pop() !== '') throw new Error('git listed its config in another form.');
  return keys;
}

/**
 * Settings that leave git with none of the filters `keys` name, whoever set them. For git an empty command is no filter
 * (convert.c apply_filter), and the file is taken as it is; a filter that is still `required` would then be a failure.
 *
 * A name is all there is between the first dot and the last, as git reads it. It can be empty and hold any character,
 * so it is cut out by place: a pattern's `.` passes over U+2028, and the filter of that name ran.
 */
function withoutFilters(keys: string[]): Setting[] {
  const filters = new Set(
    // git writes `filter` in small letters.
    keys.filter((key) => key.startsWith('filter.')).map((key) => key.slice(0, key.lastIndexOf('.'))),
  );
  if (filters.size > MAX_FILTERS) throw new Error('The config has more filters than quail hands back to git.');
  return [...filters].flatMap((filter): Setting[] => [
    [`${filter}.clean`, ''],
    [`${filter}.process`, ''],
    [`${filter}.required`, 'false'],
  ]);
}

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
