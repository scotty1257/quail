import type { Token, TokenizerExtension } from 'marked';

/**
 * LaTeX math in model output, as marked tokens: the terminal draws them as Unicode (src/ui/latex.ts) and the web and
 * desktop client typesets them with KaTeX (web/src/math.tsx). One syntax for every surface, so an answer reads as the
 * same math everywhere. Dependency-free apart from marked's types, so the browser client can import it.
 */

/**
 * One piece of math. `text` is the TeX between the delimiters, trimmed; `raw` is the source with its delimiters.
 * `math` is inline (inside a paragraph, heading or cell), `mathBlock` a display block on lines of its own. Inline
 * math written with `$$…$$` or `\[…\]` is `display` too.
 */
export interface MathToken {
  type: 'math' | 'mathBlock';
  raw: string;
  text: string;
  display: boolean;
}

/** Whether a marked token is math from MATH_EXTENSIONS. */
export function isMathToken(token: Token | MathToken): token is MathToken {
  return (token.type === 'math' || token.type === 'mathBlock') && typeof token.text === 'string';
}

/**
 * A display block: `$$` or `\[` at the start of a line (up to three spaces in, as Markdown allows) and its closer at
 * the end of one, with no blank line between (a blank line ends a paragraph, and an unclosed `$$` must not swallow
 * the rest of the answer). The closer can't appear inside, so two `$$…$$` on one line stay inline math.
 */
const DOLLAR_BLOCK = /^ {0,3}\$\$((?:(?!\n[ \t]*\n|\$\$)[\s\S])+?)\$\$[ \t]*(?:\n+|$)/;
const BRACKET_BLOCK = /^ {0,3}\\\[((?:(?!\n[ \t]*\n|\\\])[\s\S])+?)\\\][ \t]*(?:\n+|$)/;

function blockMath(src: string): MathToken | undefined {
  const match = DOLLAR_BLOCK.exec(src) ?? BRACKET_BLOCK.exec(src);
  const tex = match?.[1].trim();
  if (!match || !tex) return undefined;
  return { type: 'mathBlock', raw: match[0], text: tex, display: true };
}

/**
 * Where a display block could start, for marked to end the paragraph before it. marked hands this its source after
 * the first character, and cuts a paragraph wherever it says, so only a line start whose block actually closes
 * counts: anything else would split a paragraph that has no math in it.
 */
function blockStart(src: string): number | undefined {
  for (const match of src.matchAll(/\n {0,3}(?=\$\$|\\\[)/g)) {
    const at = match.index + 1;
    if (blockMath(src.slice(at))) return at;
  }
  return undefined;
}

/** Whether the character at `at` is escaped: an odd run of backslashes before it. */
function escaped(src: string, at: number): boolean {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && src[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

/**
 * Math between two fixed delimiters on one paragraph's text. A backtick inside means a code span crosses it, and the
 * code span wins: math is never found inside code.
 */
function delimited(src: string, open: string, close: string, display: boolean): MathToken | undefined {
  const end = src.indexOf(close, open.length);
  if (end < 0) return undefined;
  const tex = src.slice(open.length, end);
  if (!tex.trim() || tex.includes('`')) return undefined;
  return { type: 'math', raw: src.slice(0, end + close.length), text: tex.trim(), display };
}

const SPACE = /\s/;
const DIGIT = /\d/;

/**
 * Math between single dollars, with Pandoc's guard against prices: the opening `$` must not be followed by a space,
 * and the first unescaped `$` after it must close, which it can only do with no space before it and no digit after
 * it. So "$5 and $10" stays text, and "$5 and $x$" is a price and then math. A backslash escapes the character after
 * it (`\$` is a dollar inside the math).
 */
function dollarMath(src: string): MathToken | undefined {
  const first = src[1];
  if (first === undefined || SPACE.test(first)) return undefined;
  for (let i = 1; i < src.length; i++) {
    const c = src[i];
    if (c === '`') return undefined;
    if (c === '\\') {
      i++;
      continue;
    }
    if (c !== '$') continue;
    if (SPACE.test(src[i - 1]) || DIGIT.test(src[i + 1] ?? '')) return undefined;
    return { type: 'math', raw: src.slice(0, i + 1), text: src.slice(1, i).trim(), display: false };
  }
  return undefined;
}

function inlineMath(src: string): MathToken | undefined {
  if (src.startsWith('$$')) return delimited(src, '$$', '$$', true);
  if (src.startsWith('$')) return dollarMath(src);
  if (src.startsWith('\\(')) return delimited(src, '\\(', '\\)', false);
  if (src.startsWith('\\[')) return delimited(src, '\\[', '\\]', true);
  return undefined;
}

/**
 * Where inline math could start, so marked's text run stops there and the tokenizer gets a look: the first `$`,
 * `\(` or `\[` that is not itself escaped.
 */
function inlineStart(src: string): number | undefined {
  for (const match of src.matchAll(/\$|\\[([]/g)) {
    if (!escaped(src, match.index)) return match.index;
  }
  return undefined;
}

/**
 * The marked extensions that read math, for `new Marked({ extensions: MATH_EXTENSIONS })`. Extension tokenizers run
 * before marked's own, which matters: its escape rule would otherwise turn `\(` into `(` first. They only lex; each
 * surface draws the tokens itself. An unclosed delimiter (an answer still streaming) is left as the text it is.
 */
export const MATH_EXTENSIONS: TokenizerExtension[] = [
  {
    name: 'mathBlock',
    level: 'block',
    start: blockStart,
    tokenizer: (src) => blockMath(src),
  },
  {
    name: 'math',
    level: 'inline',
    start: inlineStart,
    tokenizer: (src) => inlineMath(src),
  },
];
