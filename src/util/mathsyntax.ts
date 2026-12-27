import { type MarkedExtension, type Token, Tokenizer, type Tokens } from 'marked';

/**
 * LaTeX math in model output, as marked tokens: the terminal draws them as Unicode (src/util/latex.ts) and the web and
 * desktop client typesets them with KaTeX (web/src/math.tsx). One syntax for every surface, so an answer reads as the
 * same math everywhere. Dependency-free apart from marked, so the browser client can import it.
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

/** Whether a marked token is math from MATH_SYNTAX. */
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
 * counts: anything else would split a paragraph that has no math in it. A blank line ends the paragraph, and the
 * search: marked asks at every paragraph, so reading on to the end made 5,000 of them take a second to lex.
 */
function blockStart(src: string): number | undefined {
  const end = src.search(/\n[ \t]*\n/);
  const paragraph = end < 0 ? src : src.slice(0, end);
  for (const match of paragraph.matchAll(/\n {0,3}(?=\$\$|\\\[)/g)) {
    const at = match.index + 1;
    if (blockMath(paragraph.slice(at))) return at;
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

/** Every backslash with the character it escapes, and every bar that is not escaped. */
const BARS = /\\[\s\S]|\|/g;

/** The cells a table cuts a row into: at each bar that is not escaped, apart from one at either end. */
function cutCells(row: string): string[] {
  const text = row.trim();
  const cells: string[] = [];
  let from = 0;
  for (const { 0: found, index } of text.matchAll(BARS)) {
    if (found !== '|') continue;
    if (index > 0) cells.push(text.slice(from, index));
    from = index + 1;
  }
  return from < text.length ? [...cells, text.slice(from)] : cells;
}

/** A code span, a run of backticks that opens none, an escaped character or plain text: where no formula can start. */
const NOT_MATH = /(`+)(?:[^`]|[^`].*?[^`])\1(?!`)|`+|\\[^([]|[^`\\$]+/y;

/** The formulas in a text and the pieces of text between them, in order. */
function* splitAtMath(text: string): Generator<{ raw: string; isMath: boolean }> {
  for (let at = 0; at < text.length; ) {
    NOT_MATH.lastIndex = at;
    const other = NOT_MATH.exec(text)?.[0];
    const formula = other ? undefined : inlineMath(text.slice(at))?.raw;
    const raw = formula ?? other ?? text[at];
    yield { raw, isMath: formula !== undefined };
    at += raw.length;
  }
}

/** A formula as Markdown writes it in a table, where a bar that doesn't end a cell is escaped. */
const escapeBars = (formula: string): string => formula.replace(BARS, (found) => (found === '|' ? '\\|' : found));

/** `row` with the bars inside its formulas escaped. */
const escapeBarsInMath = (row: string): string =>
  [...splitAtMath(row)].map(({ raw, isMath }) => (isMath ? escapeBars(raw) : raw)).join('');

/** What a formula or a code span starts with. A dollar before a space starts none. */
const OPENS = /\$(?!\s)|`|\\[([]/;

/**
 * The cells that a run of cut ones can be, by where each ends in `cut`: from the first alone to all of them, when
 * every bar between them is inside a formula.
 */
function cellsFrom(cut: string[], from: number): { cell: string; end: number }[] {
  const found: { cell: string; end: number }[] = [];
  for (let end = from + 1; end <= cut.length; end++) {
    let cell = '';
    let outside = '';
    for (const { raw, isMath } of splitAtMath(cut.slice(from, end).join('|'))) {
      cell += isMath ? escapeBars(raw) : raw;
      if (!isMath) outside += raw;
    }
    if (end === from + 1 || !outside.match(BARS)?.includes('|')) found.push({ cell, end });
    // Nothing is left open, so the next bar can't be inside a formula.
    if (!OPENS.test(outside)) break;
  }
  return found;
}

/** The ways to read the cells of a row as `columns` cells. Stops at two: then it can't be told which is meant. */
function readings(cut: string[], columns: number): string[][] {
  const known = new Map<number, string[][]>();
  const read = (from: number, count: number): string[][] => {
    if (from === cut.length) return count === 0 ? [[]] : [];
    if (count === 0 || count > cut.length - from) return [];
    const key = from * (columns + 1) + count;
    const ways =
      known.get(key) ??
      cellsFrom(cut, from)
        .flatMap(({ cell, end }) => read(end, count - 1).map((rest) => [cell, ...rest]))
        .slice(0, 2);
    known.set(key, ways);
    return ways;
  };
  return read(0, columns);
}

/** The most cells a row is read in every way for, since the work grows with their square. */
const MOST_CELLS = 64;

/**
 * A row with more cells than columns, with its formulas whole. `|$5|$|x|$|` is a price and a formula when there are two
 * columns, whichever dollars look like a pair. A row that fits its columns in two ways stays as written, and one that
 * fits in none has cells to spare, which the table drops from its end.
 */
function rowWithMath(row: string, columns: number): string {
  const cut = cutCells(row);
  if (cut.length <= columns) return row;
  const found = cut.length <= MOST_CELLS ? readings(cut, columns) : [];
  if (found.length === 1) return `|${found[0].join('|')}`;
  const whole = escapeBarsInMath(row);
  return found.length > 1 || cutCells(whole).length < columns ? row : whole;
}

/**
 * A table with a formula that has bars in it, `$|x|$`: Markdown cuts a row at every bar before anything reads the
 * formula, and drops the cells the header has no column for. Only a row with more cells than columns is read again
 * with its formulas whole, since that one loses text otherwise; where the cells fit, `|US$5|CA$|` is two prices.
 * False leaves the table to marked.
 */
function tableWithMath(this: Tokenizer, src: string): Tokens.Table | undefined | false {
  const found = this.rules.block.table.exec(src);
  if (!found) return false;
  const source = found[0];
  const columns = cutCells(found[2]).length;
  const whole = source
    .split('\n')
    .map((row) => rowWithMath(row, columns))
    .join('\n');
  if (whole === source) return false;
  const table = Tokenizer.prototype.table.call(this, whole);
  return table && { ...table, raw: source.replace(/\n+$/, '') };
}

/**
 * How marked reads math, for `new Marked({ gfm: true }, MATH_SYNTAX)`. Extension tokenizers run before marked's own,
 * which matters: its escape rule would otherwise turn `\(` into `(` first. They only lex; each surface draws the
 * tokens itself. An unclosed delimiter (an answer still streaming) is left as the text it is.
 */
export const MATH_SYNTAX: MarkedExtension = {
  extensions: [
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
  ],
  tokenizer: { table: tableWithMath },
};
