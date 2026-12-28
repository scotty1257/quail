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

/**
 * The branch of the repository `folder` is in, and how many files in the folder are not as they were committed. What
 * changed elsewhere in the repository is not the folder's. Undefined when the folder is in no repository, or in one above
 * it that keeps none of its files, as a home folder's dotfiles do: that one's branch says nothing about it. Undefined
 * also when git fails, takes longer than `withinMs` or can't be kept from running what the repository names.
 *
 * It is for a page that lists folders, so looking at one must neither change it nor run anything from it. `git status`
 * alone would: it starts the fsmonitor, the filters and, once it has written the index, the hook that .git/config names,
 * and fetches what a partial clone left out. The owner's own git config still counts, as their ignored files and
 * git-lfs are set there; so a filter of theirs runs as in their own `git status`, and may keep files of its own in .git.
 *
 * One way is left: git reads the config again for the status, so a filter that is written to it in the milliseconds
 * after the listing does run.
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
    const settings = [NO_FSMONITOR, ...withoutFilters(await ownConfigKeys(folder, end.signal))];
    const ask = (...args: string[]) => git(folder, args, settings, end.signal);
    const status = (await ask(...STATUS)).toString().split('\0');
    return (await isKept(status, ask)) ? glanceOf(status) : undefined;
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
async function git(folder: string, args: string[], settings: Setting[], end: AbortSignal): Promise<Buffer> {
  // execFile would start git and then stop it. A look that ended before its turn gives its place on at once this way.
  end.throwIfAborted();
  // `-C`, not `cwd`: it is git, which can be stopped, that waits for a folder on a disk that doesn't answer.
  const { stdout } = await run('git', ['--no-optional-locks', '-C', folder, ...args], {
    env: gitEnv(settings),
    encoding: 'buffer',
    maxBuffer: MAX_OUTPUT,
    signal: end,
    // Nothing of git's can put it off, and a git that writes nothing leaves nothing half done.
    killSignal: 'SIGKILL',
  });
  return stdout;
}

/**
 * The settings go in the environment, as `-c` splits at the first `=` and a filter's name may hold one. Its children get
 * them from there too: git-lfs asks git for the config.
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

/** The scopes of the owner's own config. Any other is the repository's: its config, a worktree's, or one git adds. */
const OWNERS_SCOPES = new Set(['system', 'global']);

/**
 * The keys the repository's own config sets, with the files it includes. A name in one can be any bytes, and quail can
 * give git back only what is text: read as anything else, `[filter "\xff"]` would be emptied under another name and run.
 * So a listing that is not UTF-8 throws. git cuts a name at a NUL both here and for the status, and allows no newline.
 */
async function ownConfigKeys(folder: string, end: AbortSignal): Promise<string[]> {
  const listed = await git(folder, ['config', '--list', '--show-scope', '--name-only', '-z'], [], end);
  const fields = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(listed).split('\0');
  // Each setting is its scope and its key, and the last one ends in a NUL too.
  if (fields.pop() !== '' || fields.length % 2 !== 0) throw new Error('git listed its config in another form.');
  const settings = fields.flatMap((scope, i) => (i % 2 === 0 ? [{ scope, key: fields[i + 1] }] : []));
  return settings.filter(({ scope }) => !OWNERS_SCOPES.has(scope)).map(({ key }) => key);
}

/**
 * Settings that leave git with none of the filters `keys` name. For git an empty command is no filter (convert.c
 * apply_filter), and the file is taken as it is; a filter that is still `required` would then be a failure. One of the
 * repository's under the name of the owner's (`filter.lfs`) takes that one along.
 *
 * An extension is a program that git-lfs runs, so the owner's git-lfs would start one that the repository names. It
 * reads the config in its own way, so nothing is emptied for it: a repository that names one throws.
 */
function withoutFilters(keys: string[]): Setting[] {
  if (keys.some((key) => /^lfs\.extension\./i.test(key))) throw new Error('The repository names a git-lfs extension.');
  // The name between the dots can be empty or hold dots itself; git writes `filter` and the last word in small letters.
  const filters = new Set(keys.flatMap((key) => /^(filter\..*)\.[^.]+$/.exec(key)?.[1] ?? []));
  return [...filters].flatMap((filter): Setting[] => [
    [`${filter}.clean`, ''],
    [`${filter}.process`, ''],
    [`${filter}.required`, 'false'],
  ]);
}

/**
 * Whether the repository keeps anything of the folder: a file in it, or the folder is the repository's own top, however
 * new. The status doesn't say of one with no changes, which looks the same as an ignored one.
 */
async function isKept(status: string[], ask: (...args: string[]) => Promise<Buffer>): Promise<boolean> {
  if (status.some((line) => /^[12u] /.test(line))) return true;
  const isTop = (await ask('rev-parse', '--show-prefix')).toString().trim() === '';
  return isTop || (await ask('ls-files', '-z', '--', '.')).length > 0;
}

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
