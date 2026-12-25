/**
 * Whether text a command printed shows what the project's environment files hold. A command can name a file in more ways
 * than quail can read off it (`cat ".$f"`, `ls -a | xargs cat`, `cat "$(basename "$1" .txt)"`), so what those read is
 * judged by what came out (#546, #550).
 */
import { type Dirent, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { oncePerLook } from '../pathutil';
import { smallFileText } from '../util/smallfile';
import { isEnvExample, isEnvFile } from './sensitive';

/** A text that shows that an environment file was read, and the words in it, by which most are ruled out at once. */
interface Shown {
  pattern: RegExp;
  words: string[];
}

/** What shows that an environment file was read, by the file's path in the project. */
export type EnvValues = Map<string, Shown[]>;

const wordsIn = (text: string): string[] => text.match(/\w+/g) ?? [];

/** The most folders of a project looked in for environment files, the nearest first. */
const MAX_FOLDERS = 200;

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

/** A port or a count, a round number (`300000`), a version, a plain option. */
const PLAIN_NUMBER = /^(?:\d{1,5}|[1-9]\d{0,2}0{3,}|v?\d+(?:\.\d+)+|--[a-z-]+(?:=\d{1,6})?)$/i;

/** A time zone; the short ones (`UTC`) are SHORT_WORD's. */
const TIME_ZONE = /^(?:Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)\/[\w+/-]+$/;

const SHORT_WORD = /^[a-z]{1,4}$/i;

/** One name of a path without a token in it: words, a version or a number of a few digits. */
const PATH_NAME = /^(?:[a-z._-]*|v?\d{1,4})$/i;

/** An address with no login, port aside, and what is after its host. */
const ADDRESS = /^(?:[a-z][a-z\d+.-]*:\/\/[a-z\d.-]+|localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(\/.*)?$/i;

/** Whether a value is a path (`./dist/main.js`) or a plain address, with no login and nothing in it like a token. */
function isPlainPlace(value: string): boolean {
  const address = ADDRESS.exec(value);
  const path = address ? (address[1] ?? '') : /^(?:~|\.{1,2})?\/.*/.exec(value)?.[0];
  const names = path?.replace(/^~/, '').split('/');
  return names?.every((name) => PATH_NAME.test(name)) ?? false;
}

/** Whether a value gives nothing away, unless the setting's name says that it is a secret. */
const isOrdinary = (value: string): boolean =>
  [USUAL_WORD, PLAIN_NUMBER, TIME_ZONE, SHORT_WORD].some((kind) => kind.test(value)) || isPlainPlace(value);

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

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `text` where it stands by itself: `KEY=abc` is not in `MY_KEY=abcd`. */
const alone = (text: string): Shown => ({
  pattern: new RegExp(`(?<!\\w)${escaped(text)}(?!\\w)`),
  words: wordsIn(text),
});

/** What shows that this line of an environment file was printed; nothing for an ordinary one (`NODE_ENV=test`). */
function showing(line: string): Shown[] {
  const [, name, written = line] = SETTING.exec(line) ?? [];
  if (line.length < MIN_LINE || PEM_EDGE.test(line) || (name === undefined && line.startsWith('#'))) return [];
  const value = QUOTED.exec(written)?.[2] ?? written.replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '');
  if (name === undefined) return TELLING.test(value) ? [alone(line), alone(value)] : [alone(line)];
  if (!value) return [];
  const isSecret = SECRET_SETTING.test(name);
  if (isOrdinary(value) && !isSecret) return [];
  // Also as other programs write it: `KEY="abc"`, `KEY: abc`, `"KEY": "abc"`.
  const pattern = new RegExp(`(?<!\\w)${escaped(name)}[^\\w\\n]{1,6}${escaped(value)}(?!\\w)`);
  const named = { pattern, words: [...wordsIn(name), ...wordsIn(value)] };
  // `AUTH_URL=http://localhost:3000`, or a certificate's first line: a secret's name, but any build may print the value.
  const isCommon = isOrdinary(value) || PEM_EDGE.test(value);
  const showsAlone = TELLING.test(value) || (isSecret && value.length >= LONG_SECRET);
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
 * Hidden folders and node_modules are left out, and so is a line that an example file beside it has too. A command may
 * delete or change the file it reads, so callers take this before it runs as well as after.
 */
export function envValues(project: string): EnvValues {
  return oncePerLook(`envValues ${project}`, () => {
    const found: EnvValues = new Map();
    const folders = [project];
    for (let i = 0; i < folders.length && i < MAX_FOLDERS; i++) {
      const inside = entries(folders[i]);
      const paths = (is: (name: string) => boolean) =>
        inside.filter((e) => is(e.name)).map((e) => join(folders[i], e.name));
      const files = paths(isEnvFile);
      const examples = new Set(files.length ? paths(isEnvExample).flatMap(linesOf) : []);
      for (const file of files) {
        const lines = linesOf(file).filter((line) => !examples.has(line));
        found.set(relative(project, file), lines.flatMap(showing));
      }
      for (const e of inside)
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
  const isIn = ({ pattern, words }: Shown) => words.every((word) => printed.has(word)) && pattern.test(output);
  for (const [path, shows] of values)
    if (shows.some(isIn)) return `ran a command that reads ${path} (an environment file)`;
}
