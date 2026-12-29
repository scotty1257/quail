/**
 * How a path is written after an `@`, and read back: the terminal's menu, the page's and a dropped file all write one
 * with mentionText, and the engine reads each with writtenPath (src/attachments.ts). Free of Node imports, so the page
 * can use it.
 */

/** Sentence punctuation after a path: `see shot.png.` and `look at shot.png,` name shot.png. */
const PUNCTUATION = ',.;:!?)';

/** Whether the character at `at` is escaped: in `\.` the full stop is, and in `\\.` only the second backslash is. */
function isEscaped(raw: string, at: number): boolean {
  let backslashes = 0;
  while (raw[at - 1 - backslashes] === '\\') backslashes++;
  return backslashes % 2 === 1;
}

/**
 * A path as written, without the sentence punctuation after it. An escaped character is part of the name, and so is a
 * `)` that closes a `(` in it: `@Notes\ (old).` names `Notes (old)`, `(see @notes.md)` names notes.md.
 */
export function withoutPunctuation(raw: string): string {
  let unopened = raw.split(')').length - raw.split('(').length;
  let end = raw.length;
  while (end > 0 && PUNCTUATION.includes(raw[end - 1]) && !isEscaped(raw, end - 1)) {
    if (raw[end - 1] === ')' && unopened-- <= 0) break;
    end--;
  }
  return raw.slice(0, end);
}

/** The text with its backslash escapes undone. */
export const unescaped = (raw: string): string => raw.replace(/\\(.)/g, '$1');

/** The path that text written like this names: its backslash escapes undone, without the punctuation after it. */
export const writtenPath = (raw: string): string => unescaped(withoutPunctuation(raw));

/** Whether a mention can name `path`: a line break ends one, with a backslash before it or not. */
export const canBeMentioned = (path: string): boolean => !/[\n\r]/.test(path);

/** A path from the conversation's folder, for mentionText. One that begins with ~ would be read as from the home folder. */
export const fromFolder = (path: string): string => (path.startsWith('~') ? `./${path}` : path);

/** What was typed of a path from the conversation's folder, as the folder's list has it: without the `./` before it. */
export const typedInFolder = (typed: string): string => typed.replace(/^\.\//, '');

/**
 * A completed path as the message gets it: escaped where writtenPath would read another path, and a space after a file
 * so typing goes on. A folder stays open for the next part.
 */
export function mentionText(path: string): string {
  const spaced = path.replace(/[ \t\f\v\\]/g, '\\$&');
  const isWhole = withoutPunctuation(spaced) === spaced;
  const written = isWhole ? spaced : `${spaced.slice(0, -1)}\\${spaced.slice(-1)}`;
  return `@${written}${path.endsWith('/') ? '' : ' '}`;
}
