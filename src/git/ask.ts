import { execFile, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { realRoot } from '../pathutil';
import { type Confinement, confinement } from '../sandbox';
import { gitEnv, gitProgram } from './program';

const run = promisify(execFile);

/**
 * The one way quail asks git about a folder of the project. A command in the sandbox can write the project's .git/config,
 * its attributes and its hooks, make a repository of its own or put a file that leads to one in the place of .git, and
 * git starts the programs that are named there. quail asks outside the sandbox, so they would run with all that the
 * owner may do. Here git starts no program at all: no fsmonitor, no hook, no filter (switchedOff) and nothing that
 * fetches what a partial clone left out.
 *
 * git reads the config again for its answer, so a filter that something writes to it in the milliseconds after the
 * listing does run. A command in the background that changed the config all the time had that in 10 of 40 answers. So a
 * question that takes a look into files is asked in the sandbox of a command that is offline, and such a filter gets
 * nothing that it didn't have. Where there is no sandbox this is left.
 *
 * git also compares and prints by the programs of `diff.external` and of the diff drivers: who asks for a diff gives
 * `--no-ext-diff` and `--no-textconv`. Neither gets to the second git that `diff.submodule = diff` has it start in a
 * submodule, which goes by the config there: `--submodule=short` rules that out.
 */

/** The repository and index to ask, in place of those git finds from the folder. */
export type Repository = Partial<Record<'GIT_DIR' | 'GIT_WORK_TREE' | 'GIT_INDEX_FILE', string>>;

export interface Ask {
  /**
   * What git has to write in the repository to change it (`branch -D`), by its real path: the sandbox is open there as
   * well. macOS goes by where a write really ends, so git can't be led out of these by a link that takes the place of a
   * folder in the meantime: it writes logs and branches through one. The command must be one that only starts hooks,
   * which are off whatever their names (ALWAYS). A filter that comes after the listing could write the config too.
   */
  changes?: string[];
  /**
   * The index to ask by in place of the repository's own, a copy of quail's (src/git/indexcopy.ts). git may write in it,
   * and stores there which files it has compared, as `git status` does. Otherwise it reads all of those again for every
   * answer whose times have changed: 0.7 s for 20,000 small ones.
   */
  index?: string;
  /** What git gets to read as its input. */
  input?: string;
  /** Room for the answer in bytes; one that is longer is a failure. Node's own 1 MiB when left out. */
  maxBuffer?: number;
  repository?: Repository;
}

/** Room for the names of a config's settings, a few KB in all. Making something of 10 MB held quail up for seconds. */
const MAX_CONFIG = 1_000_000;
/** More filters or hooks than anyone sets up. Handing git some 50,000 of them back held quail up for half a second. */
const MAX_PROGRAMS = 200;

const LIST_CONFIG = ['config', '--list', '--name-only', '-z'];

/**
 * What git prints when it is asked `args`, a subcommand and its words, in `folder`. It rejects when git fails or says too
 * much, when `signal` stops it, and when git can't be kept from running what a config names.
 */
export async function askGit(
  folder: string,
  args: string[],
  o: Omit<Ask, 'index' | 'input'> & { signal: AbortSignal },
): Promise<string> {
  if (readsNoContents(args)) return (await answer(folder, args, OUTSIDE, o)).toString();
  const listed = await answer(folder, LIST_CONFIG, OUTSIDE, { ...o, maxBuffer: MAX_CONFIG });
  return (await answer(folder, args, startFor(listed, o), o)).toString();
}

/** askGit for a caller that can't wait. It throws, also when git takes longer than `timeoutMs`, all in all. */
export function askGitSync(folder: string, args: string[], o: Ask & { timeoutMs: number }): string {
  const until = performance.now() + o.timeoutMs;
  const repository = o.index ? { ...o.repository, GIT_INDEX_FILE: o.index } : o.repository;
  const ask = (words: string[], start: Start, { maxBuffer, input }: Pick<Ask, 'maxBuffer' | 'input'>): Buffer => {
    const { program, rest, env } = commandFor(folder, words, start, repository);
    return execFileSync(program, rest, {
      env,
      input,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      // 0 would be no limit.
      timeout: Math.max(1, Math.ceil(until - performance.now())),
      // git takes away its lock on the index when it is told to end, and leaves it behind when it is killed.
      killSignal: o.index ? 'SIGTERM' : 'SIGKILL',
      maxBuffer,
    });
  };
  if (readsNoContents(args)) return ask(args, OUTSIDE, o).toString();
  return ask(args, startFor(ask(LIST_CONFIG, OUTSIDE, { maxBuffer: MAX_CONFIG }), o), o).toString();
}

async function answer(
  folder: string,
  args: string[],
  start: Start,
  { signal, maxBuffer, repository }: Omit<Ask, 'index' | 'input'> & { signal: AbortSignal },
): Promise<Buffer> {
  // execFile would start git and then stop it.
  signal.throwIfAborted();
  const { program, rest, env } = commandFor(folder, args, start, repository);
  const running = run(program, rest, { env, encoding: 'buffer', maxBuffer, signal });
  // The signal alone sends SIGTERM (execFile leaves out `killSignal`), which a git can put off. This one can't be, and
  // a git that writes nothing and has started nothing leaves nothing half done.
  signal.addEventListener('abort', () => running.child.kill('SIGKILL'), { once: true });
  return (await running).stdout;
}

/** How git is started for one question: the settings it gets, the sandbox it is in, and whether it may store times. */
interface Start {
  settings: Setting[];
  sandbox: Confinement;
  storesTimes?: boolean;
}

/** For a question that starts nothing by itself. */
const OUTSIDE: Start = { settings: [], sandbox: { words: [], env: {} } };

/**
 * For any other question: with what the config `listed` switched off, and in a sandbox that only temp folders, what the
 * question `changes` and the index are open in, if git may write that. The index says nothing of what git runs.
 */
const startFor = (listed: Buffer, { changes = [], index }: Ask): Start => ({
  // A split index has its other half in the repository, which is closed.
  settings: [...switchedOff(listed), ...(index ? [['core.splitIndex', 'false'] satisfies Setting] : [])],
  sandbox: confinement(realRoot(tmpdir()), [...changes, ...(index ? [index, `${index}.lock`] : [])], {
    isOffline: true,
  }),
  storesTimes: !!index,
});

function commandFor(folder: string, args: string[], start: Start, repository?: Repository) {
  const { settings, sandbox, storesTimes } = start;
  // `-C`, not `cwd`: it is git, which can be stopped, that waits for a folder on a disk that doesn't answer.
  const own = [...(storesTimes ? [] : ['--no-optional-locks']), '-C', folder];
  const words = [...sandbox.words, gitProgram(folder), ...own, ...args];
  return { program: words[0]!, rest: words.slice(1), env: { ...askingEnv(settings, repository), ...sandbox.env } };
}

/**
 * The questions that git answers without a look into any file, by their first words: measured with git 2.56.1 in a
 * repository that names a program for everything. A subcommand alone doesn't say it: `branch -D` runs a hook.
 */
const NO_CONTENTS = [
  ...['rev-parse', 'rev-list', 'merge-base', 'for-each-ref', 'check-ref-format', 'check-ignore'].map((name) => [name]),
  ['branch', '--show-current'],
  ['config', '--list'],
  ['worktree', 'list'],
];

/** The words of `ls-files` for which that holds as well. With `--modified` it compares contents, through the filters. */
const LISTS_ONLY = /^(?:-z|--(?:cached|stage|debug|others|ignored|directory|exclude-standard|exclude=.*))$/s;

function readsNoContents(args: string[]): boolean {
  if (args[0] !== 'ls-files') return NO_CONTENTS.some((words) => words.every((word, i) => args[i] === word));
  const paths = args.indexOf('--');
  return args.slice(1, paths < 0 ? undefined : paths).every((word) => LISTS_ONLY.test(word));
}

/** A setting for one run of git, which wins over every config file. */
type Setting = [key: string, value: string];

/**
 * For every question. A hooks folder that can't be there has no hooks in it. The hooks that a config names are off by
 * their events, the two that git has for what quail asks, so one that comes after the listing is off as well. A git
 * that knows no switch for an event has one for each hook by its name (switchedOff).
 */
const ALWAYS: Setting[] = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['hook.reference-transaction.enabled', 'false'],
  ['hook.post-index-change.enabled', 'false'],
];

/**
 * The settings go in the environment, as `-c` splits at the first `=` and a filter's name may hold one.
 */
function askingEnv(settings: Setting[], repository: Repository = {}): NodeJS.ProcessEnv {
  const all = [...ALWAYS, ...settings];
  const pairs = all.flatMap(([key, value], i) => [
    [`GIT_CONFIG_KEY_${i}`, key],
    [`GIT_CONFIG_VALUE_${i}`, value],
  ]);
  return {
    ...gitEnv(),
    ...Object.fromEntries(pairs),
    ...repository,
    GIT_CONFIG_COUNT: String(all.length),
    // A partial clone's missing objects: getting one runs the remote's programs (ssh, a helper, `uploadpack`). An older
    // git, as the server's may be, doesn't know the first of these. The second allows no way to reach a remote at all.
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    // git's own words tell an asker one failure from another, and are in the owner's language otherwise.
    LC_ALL: 'C',
  };
}

/**
 * Settings that leave git with none of the filters and hooks that are set in the owner's config and the repository's,
 * with the files they include. `listed` is what LIST_CONFIG printed.
 *
 * A name in it can be any bytes, and quail can give git back only what is text: read as anything else, `[filter
 * "\xff"]` would be emptied under another name and run. So a listing that is not UTF-8 throws. git cuts a name at a NUL
 * both here and for the answer, and allows no newline.
 */
function switchedOff(listed: Buffer): Setting[] {
  const keys = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(listed).split('\0');
  // The last one ends in a NUL too.
  if (keys.pop() !== '') throw new Error('git listed its config in another form.');
  const [filters, hooks] = [namedIn(keys, 'filter.'), namedIn(keys, 'hook.')];
  if (filters.length + hooks.length > MAX_PROGRAMS)
    throw new Error('The config has more filters and hooks than quail hands back to git.');
  return [...filters.flatMap(withoutFilter), ...hooks.map((hook): Setting => [`${hook}.enabled`, 'false'])];
}

/**
 * The sections of the config that start with `kind`, each once. A name is all there is between the first dot and the
 * last, as git reads it. It can be empty and hold any character, so it is cut out by place: a pattern's `.` passes over
 * U+2028, and the filter of that name ran.
 */
const namedIn = (keys: string[], kind: 'filter.' | 'hook.'): string[] => [
  // git writes the kind in small letters.
  ...new Set(keys.filter((key) => key.startsWith(kind)).map((key) => key.slice(0, key.lastIndexOf('.')))),
];

/** The names of the filters that a listing of the config's names (`config --list --name-only -z`) has. */
export const filtersIn = (listed: string): string[] =>
  namedIn(listed.split('\0'), 'filter.').map((section) => section.slice('filter.'.length));

/**
 * For git an empty command is no filter (convert.c apply_filter), and the file is taken as it is; a filter that is still
 * `required` would then be a failure.
 */
const withoutFilter = (filter: string): Setting[] => [
  [`${filter}.clean`, ''],
  [`${filter}.smudge`, ''],
  [`${filter}.process`, ''],
  [`${filter}.required`, 'false'],
];
