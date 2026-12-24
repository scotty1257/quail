import { Lexer } from 'marked';
import { displayText } from './text';

/*
 * Someone's own words inside a text that quail writes as Markdown, such as a memory in the list of /memory.
 */

/**
 * A web or email address as people write one, with the punctuation after it (see withoutPunctuation). It ends at a
 * backslash or a backtick: inside `<…>` those upset how marked pairs the `_` and `*` around a link.
 */
const ADDRESS = /(?<![\w<])(?:https?:\/\/[^\s<>\\`]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)/gi;

/** `address` without the punctuation of the sentence it stands in. A bracket that it opened itself stays. */
function withoutPunctuation(address: string): string {
  for (let end = address; ; ) {
    const cut = end.replace(/[?!.,:;*_'"~\]]+$/, '');
    const closesNone = cut.endsWith(')') && cut.split(')').length > cut.split('(').length;
    if (!closesNone && cut === end) return end;
    end = closesNone ? cut.slice(0, -1) : cut;
  }
}

/**
 * `address` as a link whose words are the address, or undefined where Markdown wouldn't read it as one. One that holds
 * an entity (`&amp;`) is left as text: the terminal would show the character that it stands for.
 */
function linked(address: string): string | undefined {
  if (/&#?\w+;/.test(address)) return undefined;
  const link = `<${address}>`;
  const [token, ...more] = Lexer.lexInline(link);
  return token?.type === 'link' && token.raw === link && !more.length ? link : undefined;
}

/**
 * What Markdown reads anywhere in a line, and what it would make a link of by itself: `www.`, `ftp://`, `me@home`.
 * `[` and `(` are left alone, since quail's Markdown reads `\[` and `\(` as the start of a formula
 * (src/util/mathsyntax.ts); an escaped `]` is enough to stop a link.
 */
const MARKS = /[\\`*_\]<$~|]|&(?=#?\w+;)|(?<=www)\.|:(?=\/\/)|@/gi;

/** What Markdown reads only at the start of a line: a heading, a quote, a list, a rule, a table's second row. */
const LINE_START = /^(?:[#>+=:-]|\d+[.)])/;

const escaped = (text: string): string => text.replace(MARKS, '\\$&');

function literalLine(line: string): string {
  let out = '';
  let from = 0;
  for (const { 0: found, index } of line.matchAll(ADDRESS)) {
    const address = withoutPunctuation(found);
    const link = linked(address);
    if (!link) continue;
    out += escaped(line.slice(from, index)) + link;
    from = index + address.length;
  }
  // The backslash goes before the last character: `\#`, `1\.`.
  return (out + escaped(line.slice(from))).replace(LINE_START, (mark) => `${mark.slice(0, -1)}\\${mark.slice(-1)}`);
}

/**
 * `text` as Markdown that shows it as it was written, on every surface: no character in it is markup, a line break is
 * one, and only an address is a link. For an item of a `- ` list: later lines are indented to stay in it, since marked
 * can end an item at one that isn't.
 * Control characters are taken out first (displayText).
 */
export const literalMarkdown = (text: string): string =>
  text
    .trim()
    .split(/\r\n?|\n/)
    .map((line) => literalLine(displayText(line).trim()))
    .join('\\\n  ');
