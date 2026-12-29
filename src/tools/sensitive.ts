import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { credentialsPath } from '../config/credentials';
import { browserDir, dbPath, historyPath, moneyBackupsDir, moneyDbPath, moneyScratchDir } from '../paths';
import { inTempFolder, oncePerLook, realRoot, realTarget, within } from '../pathutil';
import { TOOL_IMAGE_DIR } from './toolimages';

/**
 * The one list of paths that need a human however they are reached, shared by the file tools (fs.ts, edit.ts) and
 * run_command (shell.ts): secret locations, whose reads ask in every mode, and files that run later outside the
 * sandbox, whose writes ask even in auto mode. Paths are compared by real path and ignoring case, because macOS disks
 * usually ignore it. `SENSITIVE_MARKERS` is the same list as plain text, for the backstop that asks about any shell
 * line naming one, however the name was built.
 */

/**
 * A name as APFS compares it, near enough: upper-cased then lower-cased, so a letter whose case folds to an ASCII one
 * matches it too. Plain lower-casing leaves `ſ` (U+017F, long s) as it is, yet the disk opens `.huſky` as `.husky`.
 */
export const foldCase = (s: string) => s.toUpperCase().toLowerCase();

/**
 * A real path as the checks for secret locations compare it. macOS shows the folders of its data volume (/Users,
 * /private) under a second path as well, and realpath gives back the one it was asked with. That volume, and the
 * folders it is in, count as `/`: they hold everything too.
 */
const secretKey = (real: string) =>
  foldCase(real).replace(/^\/system\/volumes\/data(?=\/)|^\/system(\/volumes(\/data)?)?$/, '') || '/';

/** `abs` with the home folder shown as ~. */
const tildePath = (abs: string) => {
  const home = homedir();
  return abs === home || abs.startsWith(home + sep) ? `~${abs.slice(home.length)}` : abs;
};

export function displayPath(cwd: string, abs: string): string {
  const rel = relative(cwd, abs);
  if (!rel) return '.';
  if (!rel.startsWith('..')) return rel;
  return tildePath(abs);
}

/**
 * Shell startup files in the home folder. People export API keys in them, and a model once read ~/.zshrc for a key
 * while building an unrelated web page.
 */
const SHELL_STARTUP = [
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.config/fish/config.fish',
];

/** Places in the home folder that hold credentials, and what they hold. */
const HOME_SECRETS: [path: string, holds: string][] = [
  ['.ssh', 'your SSH keys'],
  ['.aws', 'your AWS credentials'],
  ['.gnupg', 'your GPG keys'],
  ['.kube', 'your Kubernetes credentials'],
  ['.docker/config.json', 'your Docker registry logins'],
  ['.netrc', 'your saved logins for remote hosts'],
  ['.npmrc', 'your npm tokens'],
  ['.pypirc', 'your PyPI tokens'],
  ['.git-credentials', 'your saved git passwords'],
  ['.pgpass', 'your PostgreSQL passwords'],
  ['.config/gh', 'your GitHub CLI token'],
  ['.config/gcloud', 'your Google Cloud credentials'],
  ['.azure', 'your Azure credentials'],
  ['Library/Keychains', 'your macOS keychains'],
  ...SHELL_STARTUP.map((p): [string, string] => [p, 'shell startup commands, where API keys are often exported']),
];

const ENV_FILE = /^\.env(\..+)?$/i;

/**
 * Text that marks a secret (or a file that runs later) in a shell line, compared ignoring case. The home locations
 * above, plus names that hold secrets wherever they are: credentials files, `/proc/…/environ`, shell histories.
 * Shell startup files are matched as whole names instead (SHELL_STARTUP_MARKER).
 */
const SECRET_MARKERS = [
  ...HOME_SECRETS.map(([path]) => path).filter((p) => p !== 'Library/Keychains' && !SHELL_STARTUP.includes(p)),
  ...['keychains', 'credentials', 'environ', 'gcloud', '_history'],
];

/** The same for quail's own files. Apart, since a memory may name one: that gives nothing away (nameSecretReason). */
const OWN_MARKERS = ['quail/browser', 'quail.db', 'money.db', 'money-backups', 'money-scratch'];

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The SECRET_MARKERS as patterns that stop at the end of a name: `environ` is `/proc/1/environ` but not `environment`,
 * and `.aws` is `~/.aws/config` but not `this.awsRegion`. Only what follows is checked, not what comes before: a
 * variable can end right before a marker (`$D.ssh`), and the backstop is there for what the reader can't follow.
 * Only a letter after the name ends the match: `_`, a digit or punctuation still counts (`credentials_prod`,
 * `.ssh_backup`, `environ2`, `.ssh/`, `.ssh*`, `.npmrc.bak`), since a backup or dump of a secret holds the same secret.
 */
const markerPatterns = (markers: string[]) =>
  markers.map((marker) => ({ marker, pattern: new RegExp(`${escapeRegex(marker)}(?![a-z])`, 'i') }));
const SECRET_MARKER_PATTERNS = markerPatterns(SECRET_MARKERS);
const OWN_MARKER_PATTERNS = markerPatterns(OWN_MARKERS);

/**
 * Whether a line names quail's own history of what was typed, by its whole path or below the usual data folder. The
 * name alone doesn't count: many a project has a history.jsonl.
 */
function namesHistory(text: string): boolean {
  const path = historyPath();
  const lower = text.toLowerCase();
  return ['share/quail/history.jsonl', path, realTarget(path) ?? path].some((p) => lower.includes(p.toLowerCase()));
}

/**
 * A shell startup file named in a shell line, as a whole file name only: `.profile` as a substring would catch
 * `go tool pprof cpu.profile`, `webpack.profile.js` and `~/.profile.d/`. The name must follow the start, `/`, `~`,
 * a space, a quote or `=`, and end the word (space, quote, `;`, `&`, `|`, `)`, a redirect or the end).
 */
const SHELL_STARTUP_MARKER = new RegExp(
  `(?:^|[\\s/~'"=])(${SHELL_STARTUP.map((p) => escapeRegex(basename(p))).join('|')})(?=$|[\\s'";&|)<>])`,
  'i',
);

/**
 * Text that marks a file that runs later outside the sandbox (see runsLaterReason), lower case. `.git/` covers the
 * hooks folder; `hookspath` (git's `core.hooksPath`) and `--git-path` (which prints where a hook lives) cover the
 * ways to reach a hook without naming `.git/`. A bare `hooks` would catch every React `src/hooks/` folder.
 */
const RUNS_LATER_MARKERS = ['.git/', 'hookspath', '--git-path', '.husky', '.quail', '.envrc'];

/** The longest name a file can have, in characters: 255 on the Mac's disk, and no more on Linux, which counts bytes. */
const LONGEST_NAME = 255;

/**
 * Whether a path quail can't follow has a name in it that no file can have, so nothing is there to read: a line of
 * prose or code taken for a path. The Mac's disk finds a name however its accents are written, so they are counted in
 * their short form.
 */
const isTooLongToExist = (abs: string) =>
  abs.split(sep).some((name) => [...name.normalize('NFC')].length > LONGEST_NAME);

export interface SecretLocation {
  path: string;
  /** The real path, as secretKey compares it. */
  real: string;
  /** As the user would write it (`~/.ssh`). */
  shown: string;
  holds: string;
  /** A database that is set aside as `<its name>.corrupt-<time>` when it is damaged (getDb in src/store/db.ts). */
  setAside?: true;
}

/** Whether the real path `key` is the location, inside it, or a damaged copy of it. By name, so no folder is listed. */
const isIn = ({ real, setAside }: SecretLocation, key: string): boolean =>
  key === real || key.startsWith(real + sep) || (setAside === true && key.startsWith(`${real}.corrupt-`));

/** The secret locations, worked out when called so they follow HOME and QUAIL_CONFIG_DIR as they are now. */
export const secretLocations = (): SecretLocation[] => oncePerLook('secret locations', findSecretLocations);

function findSecretLocations(): SecretLocation[] {
  const home = homedir();
  const creds = credentialsPath();
  const browser = browserDir();
  const history = historyPath();
  const db = dbPath();
  // One in memory is no file.
  const conversations = db && db !== ':memory:' ? databaseFiles(db) : [];
  const moneyFiles = [...databaseFiles(moneyDbPath()), moneyBackupsDir(), moneyScratchDir()];
  return [
    ...HOME_SECRETS.map(([p, holds]) => ({ path: join(home, p), shown: `~/${p}`, holds })),
    { path: creds, shown: tildePath(creds), holds: "quail's saved API keys" },
    { path: browser, shown: tildePath(browser), holds: "the sign-ins of quail's browser" },
    ...conversations.map((path) => ({
      path,
      shown: tildePath(path),
      holds: 'your saved conversations',
      ...(path === db && { setAside: true as const }),
    })),
    { path: history, shown: tildePath(history), holds: 'what you typed to quail' },
    ...moneyFiles.map((path) => ({ path, shown: tildePath(path), holds: 'your money records' })),
  ].map((l) => ({ ...l, real: secretKey(realTarget(l.path) ?? l.path) }));
}

/** A database and the files SQLite keeps beside it, which hold the same rows. */
const databaseFiles = (path: string): string[] => ['', '-wal', '-shm', '-journal'].map((end) => path + end);

/**
 * Why reading `abs` needs a human in every mode, or undefined for an ordinary path: it is (or is inside) a well-known
 * secret location (~/.ssh, ~/.aws, quail's credentials.json, saved conversations and money records, …), or a `.env`
 * file outside the project. Compared by real path and ignoring case, so a symlink or `~/.SSH` doesn't get around it.
 * Reads HOME when called.
 */
export function secretPathReason(abs: string, cwd = process.cwd()): string | undefined {
  return oncePerLook(`secret ${JSON.stringify([abs, cwd])}`, () => whySecret(abs, cwd));
}

function whySecret(abs: string, cwd: string): string | undefined {
  const shown = displayPath(cwd, abs);
  const real = realTarget(abs);
  if (real === undefined && isTooLongToExist(abs)) return;
  if (real === undefined) return `quail can't tell where ${shown} leads (a symlink loop or a folder it can't read)`;
  const key = secretKey(real);
  for (const loc of secretLocations()) {
    if (!isIn(loc, key)) continue;
    return shown === loc.shown
      ? `${shown} holds ${loc.holds}`
      : `${shown} is in ${loc.shown}, which holds ${loc.holds}`;
  }
  if ((ENV_FILE.test(basename(real)) || ENV_FILE.test(basename(abs))) && !within(realRoot(cwd), real))
    return `${shown} is an environment file outside the project, and those usually hold secrets`;
}

/**
 * Tells for a real path whether secretPathReason would ask about it, for a listing of `root` that meets many paths: the
 * locations are worked out once and nothing is read from the disk. A location that `root` itself is in doesn't count:
 * its listing was asked about, or the owner opened quail there.
 */
export function secretsIn(root: string, cwd: string): (real: string) => boolean {
  const [base, project] = [secretKey(realRoot(root)), realRoot(cwd)];
  const locations = secretLocations().filter((l) => !within(l.real, base));
  return (real) => {
    const key = secretKey(real);
    if (locations.some((l) => isIn(l, key))) return true;
    return ENV_FILE.test(basename(real)) && !within(project, real);
  };
}

/** Whether a secret location is somewhere below this real folder, or the folder is in one: elsewhere no path is one. */
export const isNearSecret = (folder: string): boolean => {
  const key = secretKey(folder);
  const inside = key === '/' ? key : key + sep;
  return secretLocations().some((l) => l.real.startsWith(inside) || isIn(l, key));
};

/**
 * Whether the last path segment of a shell word (`.env*`, `.e[n]v`, `.en?`, or a plain `.env`) could name an
 * environment file once the shell has expanded it. `*` and `?` never match a leading dot, so `*` and `?*.ts` can't;
 * `.`, a `[` class or a longer literal start can. Fails toward asking: any name that starts `.env.` counts.
 */
export function couldBeEnvFileName(segment: string): boolean {
  const meta = segment.search(/[*?[]/);
  if (meta < 0) return ENV_FILE.test(segment);
  if (meta === 0 && segment[0] !== '[') return false;
  const literal = segment.slice(0, meta).toLowerCase();
  return '.env'.startsWith(literal) || literal.startsWith('.env.');
}

/** Environment files that are examples by convention (`.env.example`), which hold no real secrets. */
const ENV_EXAMPLE = /\.(example|sample|template|dist)$/i;

/** Whether `abs` is inside one of `roots` by name, under a `node_modules` folder there. */
export function dependencyByName(abs: string, roots: string[]): boolean {
  return roots.some((root) => within(root, abs) && relative(root, abs).split(sep).includes('node_modules'));
}

/**
 * What was read, as phrases for the egress guard (src/agent/egress.ts): a secret, or else an ordinary file outside the
 * project. The two are kept apart, since only a secret makes the calls after it ask.
 */
export interface Reads {
  secret?: string;
  outside?: string;
  /** A command took a picture of the screen (takesScreenPicture), which keeps later picture files here (isShareable). */
  screen?: boolean;
}

/**
 * What `judge` says was read. It is asked for the secrets alone first, so a line that reads an ordinary file before a
 * secret one (`cat ../notes.txt .env`) counts as reading the secret.
 */
export function readsOf(judge: (secretsOnly: boolean) => string | undefined): Reads {
  const secret = judge(true);
  return secret ? { secret } : { outside: judge(false) };
}

/** Options for readTaintReason. */
export interface ReadTaintOptions {
  /** Leave out an ordinary file outside the project (see readsOf). */
  secretsOnly?: boolean;
  /** A folder read (grep, list_dir): one that holds a secret location counts as secret. */
  search?: boolean;
  /** This session's scratch folder, where long tool output is saved for read_file to page through: never a taint. */
  scratch?: string;
  /**
   * Count a dependency path (one with a `node_modules` segment) that is inside the project by name as inside, wherever
   * a symlink on the way leads: a sibling package in a monorepo, or pnpm's node_modules/.pnpm store. Any other symlink
   * out of the project counts as outside. Off for a shell word with `..` in it: the shell follows `link/..`
   * physically, so the name says nothing about where it ends up.
   */
  lexical?: boolean;
  /**
   * A file this conversation wrote itself by emptying it (`cat > /tmp/debug.mjs <<EOF`, write_file), given its real
   * path: outside the project it holds only what the model's own command printed, so reading it isn't a taint. It
   * never excuses a secret or an environment file, and never a folder search.
   */
  owns?: (real: string) => boolean;
}

/**
 * What reading `abs` put in front of the model that is more than the project, as a phrase for the egress guard
 * (src/agent/egress.ts): `~/.zshrc (a secret file)`, `.env (an environment file)`, `/etc/hosts (a file outside the
 * project)`. Undefined for an ordinary project file, and for one in a system temp folder (inTempFolder). It uses the
 * read approvals' own classifiers (secretPathReason, searchSecretReason, both on the real path, so a symlink into
 * ~/.ssh counts) and adds two cases those leave alone because reading them needs no human: a `.env` file inside the
 * project (`.env.example` and the like excepted), and a path outside the project by its real path (a dependency under
 * node_modules excepted, see `lexical`). A path quail can't follow counts as secret (fails closed), unless it is too
 * long to be one (isTooLongToExist).
 */
export function readTaintReason(abs: string, cwd: string, o: ReadTaintOptions = {}): string | undefined {
  const real = realTarget(abs);
  const secret = secretReason(abs, real, cwd, o.search);
  if (secret || real === undefined || o.secretsOnly) return secret;
  const shown = displayPath(cwd, abs);
  const root = realRoot(cwd);
  const inProject = within(root, real) || (o.lexical !== false && dependencyByName(abs, [resolve(cwd), root]));
  const inScratch = o.scratch !== undefined && within(realTarget(o.scratch) ?? o.scratch, real);
  if (inProject || inScratch || inTempFolder(real) || (!o.search && o.owns?.(real))) return;
  return `${shown} (${o.search ? 'a folder' : 'a file'} outside the project)`;
}

/**
 * The part of readTaintReason that holds wherever the path is, inside the project or not: a path quail can't follow,
 * a secret location (by its real path), or an environment file. The skill tool uses it alone, since reading a skill's
 * files outside the project is allowed but reading a secret through it is not.
 */
export function secretReadReason(abs: string, cwd: string, search = false): string | undefined {
  return secretReason(abs, realTarget(abs), cwd, search);
}

/** secretReadReason for a path already resolved to `real` once, so a path that changes can't be judged twice. */
function secretReason(abs: string, real: string | undefined, cwd: string, search = false): string | undefined {
  const shown = displayPath(cwd, abs);
  if (real === undefined && isTooLongToExist(abs)) return;
  if (real === undefined) return `${shown} (a path quail can't follow)`;
  if (search ? searchSecretReason(abs, cwd) : secretPathReason(abs, cwd))
    return `${shown} (${search ? 'a folder that holds secrets' : 'a secret file'})`;
  const name = basename(real);
  if (isEnvFile(name)) return `${shown} (an environment file)`;
}

/** Whether a file of this name is an environment file that may hold secrets (`.env.local`, not `.env.example`). */
export const isEnvFile = (name: string): boolean => ENV_FILE.test(name) && !ENV_EXAMPLE.test(name);

/** Names of files that programs keep logins in, wherever they are; `.npmrc` isn't one, since most hold only settings. */
const LOGIN_FILE =
  /^(?:\.netrc|\.pypirc|\.pgpass|\.git-credentials|\.?credentials(?:\.(?:json|ini|ya?ml|toml|txt|csv))?)$/i;

/** Whether a file is likely to hold secrets by its name alone, for a look through a folder (holdsFile). */
export const isSecretFileName = (name: string): boolean => isEnvFile(name) || LOGIN_FILE.test(name);

/** Whether a file of this name is an example of an environment file (`.env.example`). */
export const isEnvExample = (name: string): boolean => ENV_FILE.test(name) && ENV_EXAMPLE.test(name);

/**
 * Like secretPathReason, and also when a secret location is inside the folder being searched. It names every one that is
 * there, since a yes covers them all.
 */
export function searchSecretReason(root: string, cwd: string): string | undefined {
  const direct = secretPathReason(root, cwd);
  if (direct) return direct;
  const real = realTarget(root);
  const key = real === undefined ? undefined : secretKey(real);
  if (key === undefined) return;
  const [found, ...others] = secretLocations().filter((l) => within(key, l.real) && existsSync(l.path));
  if (!found) return;
  const also = others.length ? `, and also ${others.map((l) => l.shown).join(', ')}` : '';
  return `${displayPath(cwd, root)} contains ${found.shown}, which holds ${found.holds}${also}`;
}

/**
 * Why a write to `rel` (relative to the project's real path) needs a human: the file runs later, outside the sandbox.
 * Matched at any depth, since a nested clone (`vendor/lib/.git/hooks`), a workspace package's `.husky/` or a
 * sub-folder's `.envrc` runs just the same as the root's.
 */
export function runsLaterReason(rel: string): string | undefined {
  const shown = rel.split(sep).join('/');
  // Case folded: on a case-insensitive disk (macOS) `.GIT/hooks` is `.git/hooks`, and `.huſky` is `.husky`.
  const parts = foldCase(shown).split('/');
  const has = (a: string, b: string) => parts.some((p, i) => p === a && parts[i + 1] === b);
  const git = parts.indexOf('.git');
  if (git >= 0) {
    const [second, third] = parts.slice(git + 1);
    if (second === 'hooks')
      return `writes a git hook (${shown}), a program git runs outside the sandbox on your next commit, merge or checkout`;
    if (second === 'config' && third === undefined)
      return `changes git's config (${shown}), which can make git run programs (hooksPath, aliases, filters)`;
    return `changes git's own files (${shown}), which can make git run programs or break the repository`;
  }
  if (parts.includes('.quail'))
    return `changes quail's project settings (${shown}); permissions, hooks, commands and agents there apply to later sessions`;
  if (parts.includes('.husky')) return `changes a husky hook (${shown}), a program that runs on your next commit`;
  if (parts.at(-1) === '.envrc') return `changes ${shown}, a shell script direnv runs when you enter that folder`;
  if (has('library', 'launchagents') || has('library', 'launchdaemons'))
    return `changes a launch agent (${shown}), a program macOS starts at login or on a schedule`;
  if (parts.at(-1) === '.gitconfig' || has('.config', 'git'))
    return `changes git's config (${shown}), which can make git run programs (hooksPath, aliases, filters)`;
}

/** The names a tool picture has (toolimages.ts saves png, jpg, webp and gif). */
const PICTURE_NAME = /\.(png|jpe?g|webp|gif)$/i;

/**
 * Whether `abs` is the tool-picture folder of the project at `root`, or a picture directly in it: the one place
 * under `.quail` a shell command may read without asking, since generate_image and MCP tools save pictures there for
 * the model to use in later steps. Decided on real paths, like the engine's image.read: the folder must really be
 * `<real root>/.quail/images` (a symlinked `.quail` or `images` doesn't count), and a picture must be a regular file
 * there with a picture's name, so a name that links to `.quail/settings.toml` doesn't count either. A path that
 * doesn't exist or can't be read is not one (fails closed).
 */
export function isToolPicturePath(abs: string, root: string): boolean {
  const folder = join(realRoot(root), TOOL_IMAGE_DIR);
  if (realTarget(join(root, TOOL_IMAGE_DIR)) !== folder) return false;
  const real = realTarget(abs);
  if (real === undefined) return false;
  try {
    const info = lstatSync(real);
    if (real === folder) return info.isDirectory();
    return dirname(real) === folder && info.isFile() && PICTURE_NAME.test(basename(real));
  } catch {
    return false;
  }
}

/** The names runsLaterReason looks for inside a project, for matching a path that is only partly known (`.gi*`). */
export const RUNS_LATER_NAMES = ['.git', '.quail', '.husky', '.envrc'];

/**
 * Why a shell line needs a human because its text names a secret or a file that runs later, however the command is
 * built: the backstop for what the line reader can't follow (variables, `cd` then a relative path, generated names).
 */
export function sensitiveTextReason(text: string): string | undefined {
  return secretTextReason(text) ?? runsLaterTextReason(text);
}

/** The runs-later half of sensitiveTextReason: a shell line that names `.git/`, `.husky`, `.envrc` and the like. */
export function runsLaterTextReason(text: string): string | undefined {
  const lower = text.toLowerCase();
  const later = RUNS_LATER_MARKERS.find((m) => lower.includes(m));
  if (later) return `the command mentions ${later}, where files run later outside the sandbox`;
}

/** The secret half of sensitiveTextReason: a shell line that names a secret location or a shell startup file. */
export function secretTextReason(text: string): string | undefined {
  const own = OWN_MARKER_PATTERNS.find(({ pattern }) => pattern.test(text))?.marker;
  const found = own ?? (namesHistory(text) ? 'history.jsonl' : undefined);
  return nameSecretReason(text) ?? (found && `the command mentions ${found}, which can hold secrets`);
}

/** secretTextReason without quail's own files: for text that is kept, where their names are ordinary words. */
export function nameSecretReason(text: string): string | undefined {
  const secret = SECRET_MARKER_PATTERNS.find(({ pattern }) => pattern.test(text))?.marker;
  if (secret) return `the command mentions ${secret}, which can hold secrets`;
  const startup = SHELL_STARTUP_MARKER.exec(text)?.[1];
  if (startup) return `the command mentions ${startup}, a shell startup file where API keys are often exported`;
}
