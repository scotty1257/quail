/**
 * The parts of a message that could name a file: quoted spans, words, and `@` mentions. They are found by a scan that
 * reads the text once. As regular expressions (`'([^']+)'|"([^"]+)"|((?:[^\s\\]|\\.)+)`) they kept a step to go back to
 * for every character of a word, and 10 MB without a space, such as base64 piped in, ended in "Maximum call stack size
 * exceeded".
 */

import { withoutQuotes } from './mdtext';

/**
 * ASCII whitespace, the only whitespace that ends a path, for a character class. Of all spaces a terminal escapes just
 * these when a file is dragged in, and macOS puts a narrow no-break space (U+202F) before AM/PM in a screenshot's name:
 * `\s` would split `Screenshot … 10.00.00 AM.png` there (as it would at U+00A0 or U+3000).
 */
export const PATH_SPACE = ' \\t\\n\\r\\f\\v';
const NOT_SPACE = new RegExp(`[^${PATH_SPACE}]`, 'g');
const SPACE_OR_BACKSLASH = new RegExp(`[${PATH_SPACE}\\\\]`, 'g');
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/** The index of the first match of `pattern` (a global one) from `from` on, or the text's end. */
function indexFrom(text: string, pattern: RegExp, from: number): number {
  pattern.lastIndex = from;
  return pattern.exec(text)?.index ?? text.length;
}

/**
 * Where the word that starts at `from` ends (`from` itself when none does). Any character after a backslash belongs to
 * it: a terminal puts one before everything a shell would read when a file is dragged in, `photo\ \(1\).png`.
 */
function wordEnd(text: string, from: number): number {
  let end = indexFrom(text, SPACE_OR_BACKSLASH, from);
  while (text[end] === '\\' && end + 1 < text.length && !LINE_BREAK.test(text[end + 1]))
    end = indexFrom(text, SPACE_OR_BACKSLASH, end + 2);
  return end;
}

/** The end of the quoted span that starts at `from`, its closing quote included; undefined when none does. */
function quoteEnd(text: string, from: number): number | undefined {
  const quote = text[from];
  if (quote !== "'" && quote !== '"') return undefined;
  const close = text.indexOf(quote, from + 1);
  return close > from + 1 ? close + 1 : undefined;
}

/**
 * What could be a path in the words of a message that aren't quoted (withoutQuotes): each span in quotation marks (`raw`
 * is what is inside it) and each word, in order. `quoted` has those on quote lines too: for a list of the paths not to
 * read, never for one of what to read.
 */
export function* pathsIn(
  message: string,
  { quoted = false } = {},
): Generator<{ start: number; end: number; raw: string }> {
  const text = quoted ? message : withoutQuotes(message);
  let at = indexFrom(text, NOT_SPACE, 0);
  while (at < text.length) {
    const close = quoteEnd(text, at);
    const end = close ?? wordEnd(text, at);
    if (close !== undefined) yield { start: at, end, raw: text.slice(at + 1, end - 1) };
    else if (end > at) yield { start: at, end, raw: text.slice(at, end) };
    at = indexFrom(text, NOT_SPACE, Math.max(end, at + 1));
  }
}

/**
 * Each `@path` that starts a word: where its `@` is, and the path as written after it. Those on quote lines are not
 * among them, unless `quoted` asks for them as in pathsIn.
 */
export function* mentionsIn(message: string, { quoted = false } = {}): Generator<{ start: number; raw: string }> {
  const text = quoted ? message : withoutQuotes(message);
  let at = text.indexOf('@');
  while (at >= 0) {
    const startsWord = at === 0 || indexFrom(text, NOT_SPACE, at - 1) === at;
    const end = startsWord ? wordEnd(text, at + 1) : at + 1;
    if (end > at + 1) yield { start: at, raw: text.slice(at + 1, end) };
    at = text.indexOf('@', end);
  }
}
