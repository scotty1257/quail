import { existsSync, lstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { credentialsPath } from '../config/credentials';
import { browserDir, checkpointsDir, configPath, historyPath, ownPrivatePaths } from '../paths';
import { inTempFolder, oncePerLook, onTheWay, placeOf, realRoot, realTarget, within } from '../pathutil';
import { PRIVATE_LIBRARY } from '../privatepaths';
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
const OWN_MARKERS = ['quail/browser'];

/** The files with money records. A project may name them, so not every line that does asks (moneyTextReason). */
const MONEY_MARKERS = ['money.db', 'money-backups', 'money-scratch'];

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
const MONEY_MARKER_PATTERNS = markerPatterns(MONEY_MARKERS);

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
  /** `path` is only how the names of such files start (PrivatePath). */
  isStart?: true;
  /** It holds the owner's own life, not a key (privateLocations). */
  isPersonal?: true;
}

/**
 * `within` for two real paths, as secretKey compares them. A command with a wildcard has thousands of them to compare
 * with every location, and working out a relative path takes most of that time.
 */
const isIn = (folder: string, key: string) =>
  key === folder || key.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/** Whether a real path is one of the location's or in it. */
const isAt = ({ real, isStart }: Pick<SecretLocation, 'real' | 'isStart'>, key: string) =>
  isStart ? key.startsWith(real) : isIn(real, key);

/** The secret locations, worked out when called so they follow HOME and QUAIL_CONFIG_DIR as they are now. */
export const secretLocations = (): SecretLocation[] => oncePerLook('secret locations', findSecretLocations);

function findSecretLocations(): SecretLocation[] {
  const home = homedir();
  const creds = credentialsPath();
  const browser = browserDir();
  return [
    ...HOME_SECRETS.map(([p, holds]) => ({ path: join(home, p), shown: `~/${p}`, holds })),
    { path: creds, shown: tildePath(creds), holds: "quail's saved API keys" },
    ...privateLocations(),
    { path: browser, shown: tildePath(browser), holds: "the sign-ins of quail's browser" },
  ].map((l) => ({ ...l, real: secretKey(realTarget(l.path) ?? l.path) }));
}

/** The secret locations that hold the owner's own life rather than a key, and quail's records of it. */
function privateLocations(): Omit<SecretLocation, 'real'>[] {
  const library = PRIVATE_LIBRARY.map(({ path, holds }) => ({ path: join(homedir(), 'Library', path), holds }));
  return [...library, ...ownPrivatePaths()].map((l) => ({ ...l, shown: tildePath(l.path), isPersonal: true }));
}

/**
 * The private location that a path is or is in, or undefined for any other. The sandbox keeps these from every command,
 * so this is for telling the owner what one wanted before they let it out.
 */
export function privateAt(path: string): SecretLocation | undefined {
  const key = secretKey(realTarget(path) ?? path);
  return secretLocations().find((l) => l.isPersonal && isAt(l, key));
}

/** The private folders in a folder, which the sandbox leaves out for a command that goes through it. */
export function privateFoldersIn(folder: string): SecretLocation[] {
  const key = secretKey(realTarget(folder) ?? folder);
  const isFolder = ({ path }: SecretLocation) => statSync(path, { throwIfNoEntry: false })?.isDirectory();
  return secretLocations().filter((l) => l.isPersonal && isIn(key, l.real) && isFolder(l));
}

/**
 * The first of these locations and what it holds, and the others: there are many private ones in the home folder, so of
 * those it says only what they hold.
 */
export function whatTheyHold([first, ...others]: SecretLocation[]): string {
  const named = new Set(others.map((l) => (l.isPersonal ? l.holds : l.shown)));
  named.delete(first.holds);
  return `${first.shown}, which holds ${first.holds}${named.size ? `, and also ${[...named].join(', ')}` : ''}`;
}

/** The home folder as a command or code writes it, besides its path: `~`, `~me`, and any variable, which may hold it. */
const HOME_WORDS = [String.raw`~[\w.+-]*`, String.raw`\$\w+`, String.raw`\$\{\w[^{}\s]*\}`];

/** A pattern that matches any of these, each a pattern itself, and says which by its group. */
const oneOf = (patterns: string[]) => `(?:${patterns.map((pattern) => `(${pattern})`).join('|')})`;

/** A pattern that matches any of `paths` in text, and says which by its group. */
const eitherOf = (paths: string[]) => oneOf(paths.map(escapeRegex));

/** Which of `items` a match of a pattern with a group for each is. */
const itemOf = <T>(match: RegExpExecArray, items: T[]): T => items[match.slice(1).findIndex((group) => group)];

/**
 * The private locations as one pattern for text, and which of them each of its groups is. They aren't SECRET_MARKERS,
 * which match a bare piece of text anywhere: `Library/Mail` is in `src/Library/Mailer.ts`, and in many a project. So
 * these want the home folder in front.
 */
function privateText(): { pattern: RegExp; locations: Omit<SecretLocation, 'real'>[] } {
  const home = homedir();
  const [inHome, elsewhere] = [true, false].map((is) => privateLocations().filter((l) => within(home, l.path) === is));
  const homes = [...HOME_WORDS, ...[home, realTarget(home) ?? home].map(escapeRegex)].join('|');
  // `~+/../me/Library`: the home folder by way of the one it is in.
  const start = String.raw`(?:${homes})(?:\/\.\.)*(?:\/${escapeRegex(basename(home))})?\/`;
  const either = [start + eitherOf(inHome.map((l) => relative(home, l.path)))];
  if (elsewhere.length) either.push(eitherOf(elsewhere.map((l) => l.path)));
  return { pattern: new RegExp(`(?:${either.join('|')})(?![a-z])`, 'giu'), locations: [...inHome, ...elsewhere] };
}

/**
 * A text without the folders that its paths only pass through, as posix.normalize gives it, which takes seconds for a
 * long run of `../`: every line that a stopped command printed is read this way.
 */
function withoutDetours(text: string): string {
  const top = text.startsWith('/') ? '/' : '';
  const names: string[] = [];
  for (const name of text.split('/')) {
    if (name === '..' && names.at(-1) !== '..' && (top || names.length)) names.pop();
    else if (name && name !== '.') names.push(name);
  }
  return top + names.join('/');
}

/**
 * The ways to read the paths in a text: as a shell or an address means them (without quotes and escapes, `%20` as a
 * space), and without the folders they only pass through too (`~/src/../Library`). For that the whole text is taken for
 * one path, so that a name may have a space in it.
 */
function readings(text: string): string[] {
  const meant = text
    .replace(/%([2-7][\da-f])/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/["'\\]/g, '');
  return [...new Set([meant, withoutDetours(meant)])];
}

/** The private location a text names, or undefined. */
function privateLocationIn(text: string): Omit<SecretLocation, 'real'> | undefined {
  const { pattern, locations } = oncePerLook('private text', privateText);
  for (const reading of readings(text)) for (const match of reading.matchAll(pattern)) return itemOf(match, locations);
}

/** A pattern that matches nothing. */
const NEVER = '(?!)';

/** Places by the end of their path. */
interface PathEnds {
  paths: string[];
  /** Any of their names, wherever in a text: most lines have none, and this is told sooner than by the others. */
  anyName: RegExp;
  /** With at least the folder it is in: `Library/Mail`, `me/Library/Mail`. */
  withFolder: RegExp;
  /** By its name alone, as it is written: `messages/en.json` is in many a project. */
  alone: RegExp;
}

/**
 * The ends of these paths as patterns, for a path that starts from a folder quail doesn't know. The name alone matches
 * only for those that `isMeant` says it can mean.
 */
function endsOf(paths: string[], isMeant = (_path: string) => true): PathEnds {
  // Behind a space, an opening quote or bracket, or another sign that a program puts before a path. `../` can be from
  // any folder, so it says nothing.
  const start = String.raw`(?<![^\s“‘(<>[=:,])(?:\.{1,2}\/)*`;
  const parts = paths.map((path) => path.split(sep).filter(Boolean).map(escapeRegex));
  const names = parts.map((all) => all.at(-1) ?? '');
  const alone = names.map((name, i) => (isMeant(paths[i]) ? name : NEVER));
  const longer = parts.map((all) => {
    const above = all.slice(0, -2).reduce((before, name) => String.raw`(?:${before}${name}\/)?`, '');
    return above + all.slice(-2).join(String.raw`\/`);
  });
  return {
    paths,
    anyName: new RegExp(names.join('|'), 'iu'),
    withFolder: new RegExp(`${start}${oneOf(longer)}(?![a-z])`, 'giu'),
    alone: new RegExp(String.raw`${start}${oneOf(alone)}(?=[/:,)\]>”’]|$)`, 'gu'),
  };
}

/** Which of these places a text (one of the `readings` of a line) names by the end of their path. */
function endsIn(text: string, { paths, anyName, withFolder, alone }: PathEnds, byName: boolean): string[] {
  if (!anyName.test(text)) return [];
  const matches = [...text.matchAll(withFolder), ...(byName ? text.matchAll(alone) : [])];
  return matches.map((match) => itemOf(match, paths));
}

/** The ends of the private locations. `demos` and `kept` are ordinary words: quail's own have to be there to be meant. */
function privateEnds(): PathEnds {
  const own = new Set(ownPrivatePaths().map(({ path }) => path));
  const paths = privateLocations().map(({ path }) => path);
  return endsOf(paths, (path) => !own.has(path) || existsSync(path));
}

/**
 * The private locations that a line of what a program printed names, all of them. A program gives a path as it was
 * given one, and it can work in any folder (`npm -w`, `make -C`, a `cd` in a script), so the end of a path is enough.
 * `byName` takes the name alone too, for a line about a file that wasn't opened: `Mail` and `Cookies` are words like
 * any other.
 */
export function privatePathsIn(line: string, byName = false): string[] {
  const ends = oncePerLook('private ends', privateEnds);
  const texts = readings(line).filter((text) => ends.anyName.test(text));
  if (!texts.length) return [];
  const { pattern, locations } = oncePerLook('private text', privateText);
  const whole = texts.flatMap((text) => [...text.matchAll(pattern)].map((match) => itemOf(match, locations).path));
  return [...new Set([...whole, ...texts.flatMap((text) => endsIn(text, ends, byName))])];
}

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
    if (!isAt(loc, key)) continue;
    return shown === loc.shown || loc.isStart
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
  const locations = secretLocations().filter((l) => !isIn(l.real, base));
  return (real) => {
    const key = secretKey(real);
    if (locations.some((l) => isAt(l, key))) return true;
    return ENV_FILE.test(basename(real)) && !within(project, real);
  };
}

/** Whether a secret location is somewhere below this real folder, or the folder is in one: elsewhere no path is one. */
export const isNearSecret = (folder: string): boolean => {
  const key = secretKey(folder);
  const inside = key === '/' ? key : key + sep;
  return secretLocations().some((l) => l.real.startsWith(inside) || isAt(l, key));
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
  const found = secretLocations().filter((l) => isIn(key, l.real) && existsSync(l.path));
  if (found.length) return `${displayPath(cwd, root)} contains ${whatTheyHold(found)}`;
}

/** quail's database (with its -wal and -shm), and the file that says it is still the same one (epochPath), by name. */
const AUTHORITY_FILE = /(?<![\w.])(?:quail\.db(?![a-z])|assistant-[\da-f]{8}\.json)/i;
const HOLDS_AUTHORITY = 'it holds what you allowed quail to do by itself';

/**
 * Why a write to `rel` (relative to the project's real path) needs a human: the file runs later, outside the sandbox, or
 * says what quail may do without its owner.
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
  if (AUTHORITY_FILE.test(parts.at(-1) ?? '')) return `changes ${shown}; ${HOLDS_AUTHORITY}`;
  if (parts.includes('.husky')) return `changes a husky hook (${shown}), a program that runs on your next commit`;
  if (parts.at(-1) === '.envrc') return `changes ${shown}, a shell script direnv runs when you enter that folder`;
  if (has('library', 'launchagents') || has('library', 'launchdaemons'))
    return `changes a launch agent (${shown}), a program macOS starts at login or on a schedule`;
  if (parts.at(-1) === '.gitconfig' || has('.config', 'git'))
    return `changes git's config (${shown}), which can make git run programs (hooksPath, aliases, filters)`;
}

/**
 * Whether a path is quail's settings file: by the file and not by its name, which is another one where config.toml is a
 * link into a dotfiles folder.
 */
export function isSettings(path: string): boolean {
  const [real, settings] = [path, configPath()].map((p) => secretKey(realTarget(p) ?? p));
  return real === settings;
}

/** The links on the way to quail's settings file: another in the place of one leads to other settings. */
const linksToSettings = () => oncePerLook('links to settings', () => onTheWay(resolve(configPath())).links);

/** Whether a path is quail's settings file or a link on the way to it. */
export const leadsToSettings = (path: string): boolean =>
  isSettings(path) ||
  linksToSettings()
    .map(secretKey)
    .includes(secretKey(placeOf(path)));

/** The same for what a line about a refusal names by the end of its path, as privatePathsIn does. */
export function settingsNamedIn(line: string): string | undefined {
  const settings = resolve(configPath());
  const ends = oncePerLook('settings ends', () =>
    endsOf([...new Set([realTarget(settings) ?? settings, settings, ...linksToSettings()])]),
  );
  return readings(line).flatMap((text) => endsIn(text, ends, true))[0];
}

/**
 * Why a write to `real` needs a human when it changes what quail does by itself: its settings, which say what it may do
 * without its owner, and the stores of checkpoints, on which it runs git by the config in them (src/git/store.ts). The
 * project can hold those, as ~/.local or a dotfiles folder does.
 */
export function quailWriteReason(real: string, cwd: string): string | undefined {
  const shown = displayPath(cwd, real);
  if (isSettings(real)) return `changes quail's settings (${shown}), which say what it may do without you`;
  const stores = realTarget(checkpointsDir()) ?? checkpointsDir();
  if (within(secretKey(stores), secretKey(real)))
    return `changes quail's checkpoints (${shown}), which it rewinds from and which say what git runs then`;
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
  return secretTextReason(text) ?? moneyTextReason(text) ?? privateTextReason(text) ?? runsLaterTextReason(text);
}

/**
 * The runs-later half of sensitiveTextReason: a shell line that names `.git/`, `.husky`, `.envrc` and the like, or a
 * file that says what quail may do by itself.
 */
export function runsLaterTextReason(text: string): string | undefined {
  const lower = text.toLowerCase();
  const later = RUNS_LATER_MARKERS.find((m) => lower.includes(m));
  if (later) return `the command mentions ${later}, where files run later outside the sandbox`;
  const [authority] = AUTHORITY_FILE.exec(text) ?? [];
  if (authority) return `the command mentions ${authority}; ${HOLDS_AUTHORITY}`;
}

/** The secret half of sensitiveTextReason: a shell line that names a secret location or a shell startup file. */
export function secretTextReason(text: string): string | undefined {
  const own = OWN_MARKER_PATTERNS.find(({ pattern }) => pattern.test(text))?.marker;
  const found = own ?? (namesHistory(text) ? 'history.jsonl' : undefined);
  return nameSecretReason(text) ?? (found && `the command mentions ${found}, which can hold secrets`);
}

/**
 * The same for a shell line that names a file with the owner's money records. Apart from secretTextReason, since many a
 * line only looks for the name in a project: the caller tells those (onlyNamesMoney in classify.ts).
 */
export function moneyTextReason(text: string): string | undefined {
  const found = MONEY_MARKER_PATTERNS.find(({ pattern }) => pattern.test(text))?.marker;
  return found && `the command mentions ${found}, which can hold secrets`;
}

/** secretTextReason without quail's own files: for text that is kept, where their names are ordinary words. */
export function nameSecretReason(text: string): string | undefined {
  const secret = SECRET_MARKER_PATTERNS.find(({ pattern }) => pattern.test(text))?.marker;
  if (secret) return `the command mentions ${secret}, which can hold secrets`;
  const startup = SHELL_STARTUP_MARKER.exec(text)?.[1];
  if (startup) return `the command mentions ${startup}, a shell startup file where API keys are often exported`;
}

/**
 * The same for a shell line that names where the owner's messages, mail or browsing are, or quail's own records. Apart
 * from secretTextReason, by which src/memory/secret.ts leaves a fact out: where the mail is kept is no secret.
 */
export function privateTextReason(text: string): string | undefined {
  const location = privateLocationIn(text);
  if (location) return `the command mentions ${location.shown}, which holds ${location.holds}`;
}
