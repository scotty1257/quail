/**
 * Whether text a command printed shows what the project's environment files hold. A command can name a file in more ways
 * than quail can read off it (`cat ".$f"`, `ls -a | xargs cat`, `cat "$(basename "$1" .txt)"`), so what those read is
 * judged by what came out (#546, #550).
 */
import { type Dirent, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { oncePerLook, within } from '../pathutil';
import { smallFileText } from '../util/smallfile';
import { isEnvExample, isEnvFile } from './sensitive';

/** A text that shows that an environment file was read, and the words in it, by which most are ruled out at once. */
interface Shown {
  text: string;
  /** The setting's name, when the text counts only behind it: `KEY=abc`, `KEY: abc`, `"KEY": "abc"`. */
  name?: string;
  words: string[];
}

/** What shows that an environment file was read, by the file's path in the project. */
export type EnvValues = Map<string, Shown[]>;

const wordsIn = (text: string): string[] => text.match(/\w+/g) ?? [];

/** The most folders of a project looked in for environment files, the nearest first. */
const MAX_FOLDERS = 200;

/** How long the search goes on to further folders, in ms: the command waits for it, and a disk can be slow. */
const MAX_SEARCH_MS = 500;

/** `NAME=value`, also with `export` before it or commented out; what doesn't match is a comment or part of a long value. */
const SETTING = /^(?:#\s*)?(?:export\s+)?([A-Za-z_][\w.-]*)\s*=\s*(.*)$/;

/** The value and the comment after it: in quotes, a ` #` is part of the value. */
const QUOTED = /^(["'])(.*?)\1\s*(?:#.*)?$/;

/** A setting's name that says its value is a secret: `API_KEY`, `PIN_CODE`, not `AUTHOR` or `KEYBOARD`. */
const SECRET_SETTING =
  /KEY(?!BOARD|WORD)|TOKEN|SECRET|PASS(?!ENGER|IVE)|PWD|CRED(?!IT)|AUTH(?!ORS?(?:_|$))|SALT|PRIVATE|(?:PW|PIN|OTP)(?![A-Z])/i;

/** The usual words of settings: none, a switch, an environment, a log level. */
const USUAL_WORD =
  /^(?:|true|false|yes|no|on|off|auto|none|default|enabled|disabled|development|production|staging|testing|test|dev|prod|local|trace|verbose|debug|info|notice|warn|warning|error|fatal|silent|quiet)$/i;

/** A port or a count, a round number (`300000`), a version or a numeric address, a plain option. */
const PLAIN_NUMBER = /^(?:\d{1,5}|[1-9]\d{0,2}0{3,}|v?\d+(?:\.\d+)+(?::\d{1,5})?|--[a-z-]+(?:=\d{1,6})?)$/i;

/** A time zone; the short ones (`UTC`) are SHORT_WORD's. */
const TIME_ZONE =
  /^(?:Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)(?:\/[A-Za-z_-]{1,19}(?:[+-]\d{1,2})?){1,2}$/;

/** A cloud region (`eu-central-1`) or a language (`en_US.UTF-8`). */
const REGION = /^(?:[a-z]{2}-[a-z]{4,9}-\d|[a-z]{2}_[A-Z]{2}(?:\.UTF-8)?)$/;

/** A host by its name alone, with an ending in common use; other text with dots may be a secret. */
const HOST = /^(?:[a-z-]{1,19}\d{0,2}\.)+(?:com|net|org|io|dev|app|ai|co|eu|de|local|internal|test)(?::\d+)?$/;

const SHORT_WORD = /^[a-z]{1,4}$/i;

/** One name of a path without a token in it: words, a version or a number of a few digits. */
const PATH_NAME = /^(?:[a-z._-]*|v?\d{1,4})$/i;

/** Too long for a word: 20 letters in a row, or 16 letters and digits with a digit among them. */
const TOKEN_LIKE = /[a-z]{20}|(?=[a-z]*\d)[a-z\d]{16}/i;

/** An address with no login, port aside, and what is after its host. */
const ADDRESS = /^(?:[a-z][a-z\d+.-]*:\/\/[a-z\d.-]+|localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(\/.*)?$/i;

/** Whether a value is a path (`./dist/main.js`) or a plain address, with no login and nothing in it like a token. */
function isPlainPlace(value: string): boolean {
  const address = ADDRESS.exec(value);
  const path = address ? (address[1] ?? '') : /^(?:~|\.{1,2})?\/.*/.exec(value)?.[0];
  if (TOKEN_LIKE.test(value)) return false;
  const names = path?.replace(/^~/, '').split('/');
  return names?.every((name) => PATH_NAME.test(name)) ?? false;
}

/** Whether a value gives nothing away, unless the setting's name says that it is a secret. */
const isOrdinary = (value: string): boolean =>
  [USUAL_WORD, PLAIN_NUMBER, TIME_ZONE, REGION, HOST, SHORT_WORD].some((kind) => kind.test(value)) ||
  isPlainPlace(value);

/** The shortest line looked for: a shorter one is in too much other text. */
const MIN_LINE = 6;

/**
 * A value that shows by itself that the file was read, without its name: 16 characters in a row with a digit or a
 * capital among them, so no path, address or name (`my-wonderful-project`), or an address with a password in it.
 */
const TELLING = /(?=[^\s/:.,]*[\dA-Z])[^\s/:.,]{16}|:\/\/[^/\s]*:[^/\s]*@/;

/** The first and last line of a key or certificate, which every other one has too. */
const PEM_EDGE = /^-----.*-----["']?$/;

/** A secret by its setting's name counts without that name from this many characters on, whatever it looks like. */
const LONG_SECRET = 16;

/** A setting about a secret that holds none itself (`KEYCLOAK_REALM`, `AUTH_PROVIDER`): its value may be any word. */
const ABOUT_A_SECRET = /(?:NAME|REALM|PROVIDER|ISSUER|DOMAIN|HOST|PATH|FILE|DIR|FROM|EMAIL|AUDIENCE)$/i;

const isWordAt = (text: string, at: number) => /\w/.test(text.charAt(at));

/** Whether `name` and one to six signs (`=`, `": "`) are right before `at`. */
function isNamedBefore(output: string, at: number, name: string): boolean {
  for (let end = at - 1; end >= at - 6 && end > 0 && /[^\w\n]/.test(output.charAt(end)); end--) {
    const start = end - name.length;
    if (start >= 0 && output.startsWith(name, start) && !isWordAt(output, start - 1)) return true;
  }
  return false;
}

/**
 * Whether the text stands by itself in the output (`KEY=abc` is not in `MY_KEY=abcd`), behind its name if it has one.
 * No regular expression: one made from a long value, such as a certificate in one line, is too large to run.
 */
function isShownIn(output: string, { text, name }: Shown): boolean {
  for (let at = output.indexOf(text); at >= 0; at = output.indexOf(text, at + 1)) {
    if (isWordAt(output, at + text.length)) continue;
    if (name === undefined ? !isWordAt(output, at - 1) : isNamedBefore(output, at, name)) return true;
  }
  return false;
}

const alone = (text: string): Shown => ({ text, words: wordsIn(text) });

/** What shows that this line of an environment file was printed; nothing for an ordinary one (`NODE_ENV=test`). */
function showing(line: string): Shown[] {
  const [, name, written = line] = SETTING.exec(line) ?? [];
  if (line.length < MIN_LINE || PEM_EDGE.test(line) || (name === undefined && line.startsWith('#'))) return [];
  const value =
    QUOTED.exec(written)?.[2] ??
    written
      .replace(/\s#.*$/, '')
      .trimEnd()
      .replace(/^["']|["']$/g, '');
  if (name === undefined) return TELLING.test(value) ? [alone(line), alone(value)] : [alone(line)];
  if (!value) return [];
  const isSecret = SECRET_SETTING.test(name);
  if (isOrdinary(value) && !isSecret) return [];
  const named = { text: value, name, words: [...wordsIn(name), ...wordsIn(value)] };
  // `AUTH_URL=http://localhost:3000`, or a certificate's first line: a secret's name, but any build may print the value.
  const isCommon = isOrdinary(value) || PEM_EDGE.test(value);
  const showsAlone = TELLING.test(value) || (isSecret && !ABOUT_A_SECRET.test(name) && value.length >= LONG_SECRET);
  return showsAlone && !isCommon ? [named, alone(value)] : [named];
}

const linesOf = (path: string) => (smallFileText(path) ?? '').split('\n').map((line) => line.trim());

/** What is in a folder; nothing when it can't be opened. */
function entries(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * What would show that a command read one of the environment files in `project` (`.env`, `packages/api/.env.local`).
 * Hidden folders and node_modules are left out, and so is a line that an example file beside it has too. In the home
 * folder only its own files are read: macOS asks the user before a program opens Documents or Photos. A command may
 * delete or change the file it reads, so callers take this before it runs as well as after.
 */
export function envValues(project: string): EnvValues {
  return oncePerLook(`envValues ${project}`, () => {
    const found: EnvValues = new Map();
    const folders = [project];
    const until = performance.now() + MAX_SEARCH_MS;
    const holdsHome = within(project, homedir());
    for (let i = 0; i < folders.length && i < MAX_FOLDERS && (i === 0 || performance.now() < until); i++) {
      const inside = entries(folders[i]);
      const paths = (is: (name: string) => boolean) =>
        inside.filter((e) => is(e.name)).map((e) => join(folders[i], e.name));
      const files = paths(isEnvFile);
      const examples = new Set(files.length ? paths(isEnvExample).flatMap(linesOf) : []);
      for (const file of files) {
        const lines = linesOf(file).filter((line) => !examples.has(line));
        found.set(relative(project, file), lines.flatMap(showing));
      }
      for (const e of holdsHome ? [] : inside)
        if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
          folders.push(join(folders[i], e.name));
    }
    return found;
  });
}

/** Why `output` counts as reading an environment file, as the egress guard's phrase: a secret line or value is in it. */
export function envValueIn(output: string, values: EnvValues): string | undefined {
  if (![...values.values()].some((shows) => shows.length)) return;
  const printed = new Set(wordsIn(output));
  const isIn = (shown: Shown) => shown.words.every((word) => printed.has(word)) && isShownIn(output, shown);
  for (const [path, shows] of values)
    if (shows.some(isIn)) return `ran a command that reads ${path} (an environment file)`;
}
