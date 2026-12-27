import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { normalizeHost } from '../config';
import { holdsSignIn } from '../util/http';
import { inDesktopApp } from '../util/inapp';

/**
 * What launchd runs for a schedule, and where that program finds its tools. Both are written down once, when the
 * schedule is made, and have to hold for as long as it does.
 */

/** A schedule can't be made here; the message says why and what to do. */
export class NoProgram extends Error {}

/** Which folders of a Mac hold programs that stay what they are. */
export interface Ground {
  /** Whose contents come and go. */
  temporary: readonly string[];
  /** Homebrew's own. Its group may write there, which is how it is made, so that is no sign of anything. */
  homebrew: string;
  /** How far up from a folder is looked: whoever can write to one above it can put another in its place. */
  top: string;
}

const thisMac = (): Ground => ({
  temporary: [tmpdir(), '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders'],
  homebrew: '/opt/homebrew',
  top: '/',
});

/** What this quail runs as. */
export interface Runtime {
  /** The program that runs quail: node, or Electron in the desktop app. */
  execPath: string;
  /** quail's own script, by the path it was started with. */
  script: string | undefined;
  path: string;
  desktop: boolean;
  ground: Ground;
}

const thisRuntime = (): Runtime => ({
  execPath: process.execPath,
  script: process.argv[1],
  path: process.env.PATH ?? '',
  desktop: inDesktopApp(),
  ground: thisMac(),
});

/** Where programs are looked for, and which of those places count. */
type Places = Pick<Runtime, 'path' | 'ground'>;

/** The folders every Mac has its commands in; launchd's own PATH, for a shell whose PATH was cut short. */
const SYSTEM_FOLDERS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/** Part of one project, or put in front by npm for a script it runs. Neither may choose what a schedule starts. */
const PROJECT_BIN = /\/node_modules\/(?:\.bin|npm\/|@npmcli\/)|\/\.?venv\//;
/** What stands at the top of a project, or of a Python environment. */
const PROJECT_FILES = ['.git', 'package.json', 'pyproject.toml', 'pyvenv.cfg'];

/** The folders a PATH names that mean the same from anywhere: an empty or relative one is where a program runs. */
const foldersOf = (path: string) => [
  ...new Set(
    path
      .split(delimiter)
      .filter((folder) => isAbsolute(folder))
      .map((folder) => resolve(folder)),
  ),
];

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

const isWithin = (folder: string, path: string) => path === folder || path.startsWith(`${folder}/`);

/**
 * Whether what is in `folder` now is what the owner put there, and will be when the schedule runs: it is no temporary
 * folder and no project's, and nobody but them and the system can write to it or to one above it. What can't be looked
 * at is not.
 */
function isKept(folder: string, { temporary, homebrew, top }: Ground): boolean {
  const real = realPath(folder);
  if (!real) return false;
  const comesAndGoes = (path: string) => PROJECT_BIN.test(`${path}/`) || temporary.some((t) => isWithin(t, path));
  if (comesAndGoes(folder) || comesAndGoes(real)) return false;
  if (isWithin(homebrew, real)) return true;
  for (let at = real; ; at = dirname(at)) {
    // Files kept with git in the home folder itself make no project of everything in it.
    if (at !== homedir() && PROJECT_FILES.some((name) => existsSync(join(at, name)))) return false;
    if (!isOursAlone(at)) return false;
    if (at === top || at === dirname(at)) return true;
  }
}

/** Whether only the owner and the system can change what is in a folder. */
function isOursAlone(folder: string): boolean {
  try {
    const { mode, uid } = statSync(folder);
    return (mode & 0o022) === 0 && (uid === 0 || uid === process.getuid?.());
  } catch {
    return false;
  }
}

/** Whether `path` is a file that can be run. */
function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The programs called `name` in the folders of the PATH that count, in its order. */
const programsNamed = (name: string, { path, ground }: Places) =>
  foldersOf(path)
    .filter((folder) => SYSTEM_FOLDERS.includes(folder) || isKept(folder, ground))
    .map((folder) => join(folder, name))
    .filter(isProgram);

/**
 * The PATH a schedule runs with, in the order of the one it was made with: the system's folders, Homebrew's, and those
 * of its own `program` and of llama-server, which a run may have to start. Any other may have a program that a run
 * finds before the one that was meant, with nobody there to notice.
 */
export function schedulePath(program: readonly string[], places: Places = thisRuntime()): string {
  const { path, ground } = places;
  const started = [...program, ...programsNamed('llama-server', places).slice(0, 1)];
  const chosen = started.map((file) => dirname(file)).filter((folder) => isKept(folder, ground));
  const kept = new Set([...SYSTEM_FOLDERS, ...['bin', 'sbin'].map((name) => join(ground.homebrew, name)), ...chosen]);
  const folders = foldersOf(path).filter((folder) => kept.has(folder));
  return [...new Set([...folders, ...SYSTEM_FOLDERS])].join(delimiter);
}

/**
 * A path to `file` that outlives an upgrade: the link on the PATH that leads to it. Homebrew keeps node in a folder
 * named after its version (`Cellar/node/26.1.0`), which `brew upgrade node` deletes, and `/opt/homebrew/bin/node`
 * then leads to the new one. `file` itself when no link does, or only one in a folder that may be gone or hold
 * something else by then.
 */
function lastingPath(file: string, name: string, places: Places): string {
  const real = realPath(file);
  return programsNamed(name, places).find((link) => realPath(link) === real) ?? file;
}

const IN_CHECKOUT = "run `npm link` in quail's checkout";

/**
 * The words that start quail: node, then quail's script. In the desktop app neither is what is running, as the app is
 * Electron with quail inside, so it takes the `quail` and `node` a shell of the owner's would run. Throws NoProgram
 * when there is none.
 */
export function quailProgram(r: Runtime = thisRuntime()): string[] {
  if (r.desktop) {
    const [quail] = programsNamed('quail', r);
    if (!quail)
      throw new NoProgram(
        `A schedule runs the \`quail\` command, and your shell has none. In a terminal, ${IN_CHECKOUT}, then quit and reopen Quail.`,
      );
    const [node] = programsNamed('node', r);
    if (!node)
      throw new NoProgram(
        'A schedule runs with node, and your shell has none. Install it with `brew install node`, then quit and reopen Quail.',
      );
    return [node, quail];
  }
  if (!r.script || !isAbsolute(r.script) || !realPath(r.script))
    throw new NoProgram(
      `quail can't tell where its own program is. In a terminal, ${IN_CHECKOUT}, then make the schedule with the \`quail\` command.`,
    );
  return [lastingPath(r.execPath, 'node', r), lastingPath(r.script, 'quail', r)];
}

/** The variables that say where quail's folders and database are. A run has to find the one its schedule is in. */
const FOLDERS = [
  'QUAIL_CONFIG_DIR',
  'QUAIL_DATA_DIR',
  'QUAIL_DB',
  'QUAIL_PROFILES_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
];
/** Which language the Mac's owner reads, which decides between °C and °F. */
const LANGUAGE = ['LANG', 'LC_ALL'];

/**
 * What a schedule keeps of the variables it was made with. A folder is written in full, since launchd starts a run
 * somewhere else. Never a key, as the file they go in is no place for one, so no address with a password either.
 */
export function carriedVariables(env: NodeJS.ProcessEnv, from = process.cwd()): Record<string, string> {
  const carry = (names: string[], as: (value: string) => string | undefined) =>
    names.flatMap((name): [string, string][] => {
      const value = env[name] && as(env[name]);
      return value ? [[name, value]] : [];
    });
  return Object.fromEntries([
    ...carry(FOLDERS, (folder) => resolve(from, folder)),
    ...carry(['OLLAMA_HOST'], (host) => (holdsSignIn(normalizeHost(host)) ? undefined : host)),
    ...carry(LANGUAGE, (language) => language),
  ]);
}

/** The environment a schedule runs `program` with. */
export const scheduleEnv = (program: readonly string[]): Record<string, string> => ({
  PATH: schedulePath(program),
  ...carriedVariables(process.env),
});
