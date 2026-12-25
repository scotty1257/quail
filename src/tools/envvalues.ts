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

/** A setting's name that says its value is a secret, whatever it looks like. */
const SECRET_SETTING = /KEY|TOKEN|SECRET|PASS|PWD|PW$|PIN$|CRED|AUTH|SALT|PRIVATE/i;

/** A value that gives nothing away: none, a switch, a small number, the usual words, this machine's address. */
const ORDINARY =
  /^(?:|true|false|yes|no|on|off|\d{1,5}|development|production|staging|testing|test|dev|prod|local|debug|info|warn|warning|error|(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?\/?)$/i;

/** The shortest line looked for: a shorter one is in too much other text. */
const MIN_LINE = 6;

/**
 * A value that shows by itself that the file was read, without its name: 16 characters in a row with a digit or a
 * capital among them, so no path, address or name (`my-wonderful-project`), or an address with a password in it.
 */
const TELLING = /(?=[^\s/:.,]*[\dA-Z])[^\s/:.,]{16}|:\/\/[^/\s]*:[^/\s]*@/;

/** The first and last line of a key or certificate, which every other one has too. */
const PEM_EDGE = /^-----.*-----["']?$/;

/** No secret under a name that doesn't say so: a word of a few letters (`UTC`), a version or a plain option. */
const HARMLESS = /^(?:[a-z]{1,4}|v?\d+(?:\.\d+)+|--[a-z-]+(?:=\d{1,6})?)$/i;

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
  const value = written.replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '');
  if (name === undefined) return TELLING.test(value) ? [alone(line), alone(value)] : [alone(line)];
  if (!value) return [];
  const isSecret = SECRET_SETTING.test(name);
  const isHarmless = ORDINARY.test(value) || HARMLESS.test(value);
  if (isHarmless && !isSecret) return [];
  // Also as other programs write it: `KEY="abc"`, `KEY: abc`, `"KEY": "abc"`.
  const pattern = new RegExp(`(?<!\\w)${escaped(name)}[^\\w\\n]{1,6}${escaped(value)}(?!\\w)`);
  const named = { pattern, words: [...wordsIn(name), ...wordsIn(value)] };
  // `AUTH_URL=http://localhost:3000`, or a certificate's first line: a secret's name, but any build may print the value.
  const isCommon = isHarmless || PEM_EDGE.test(value);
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
