import type { Marked, Token } from 'marked';

/**
 * Reading a streaming answer's Markdown without reading all of it again at every update: a few blocks from the end,
 * nothing the model still writes can change a block, so its tokens are kept and only the text after it is lexed.
 */

/** An answer as last lexed, and the part of it that later text can't change. */
export interface Lexed {
  text: string;
  /** Every token of `text`, the same as lexing it whole gives; the settled ones are the same objects as last time. */
  tokens: Token[];
  /** Whether `tokens` holds no link definition: with one, a link anywhere may take its address from it. */
  settles: boolean;
  /** The start of `text` that is settled, and its tokens. */
  settled: { text: string; tokens: Token[] };
}

/** The parts of marked used here. */
type Lexer = Pick<Marked, 'lexer' | 'walkTokens'>;

const NOTHING_SETTLED: Lexed['settled'] = { text: '', tokens: [] };

/**
 * `text` lexed, reusing what `last` settled when `text` is the last text and more: what is settled holds only while
 * the text goes on from there, and a finished answer can differ (an edit block is taken out of it). `lexer` must be
 * the same one each time.
 * With a link definition anywhere the text is lexed whole, since marked puts its address on links before it too.
 */
export function lexStream(lexer: Lexer, text: string, last?: Lexed): Lexed {
  if (last?.text === text) return last;
  const settled = last && text.startsWith(last.text) ? last.settled : NOTHING_SETTLED;
  const rest = lexer.lexer(text.slice(settled.text.length));
  if (Object.keys(rest.links).length) {
    const tokens = settled.text ? lexer.lexer(text) : rest;
    return { text, tokens, settles: false, settled };
  }
  const newly = settledCount(lexer, rest, text, settled.text.length);
  return {
    text,
    tokens: [...settled.tokens, ...rest],
    settles: true,
    settled: newly.count
      ? { text: text.slice(0, newly.end), tokens: [...settled.tokens, ...rest.slice(0, newly.count)] }
      : settled,
  };
}

/**
 * How many of `tokens`, which start at `from` in `text`, no later text can change, and where they end.
 *
 * marked reads a text from its start, one block after another. Apart from what mayBeDefined and opensLink look for, it
 * carries nothing from one block to the next, so a block is settled once the reading of it can't see the end of the
 * text. Everything that can go on past a blank line (an indented block, a list, a list item) is decided by the line
 * after it, and everything that goes on until it is closed (a fence, a comment) has no block after it until then. So
 * the blocks before a blank line are settled when the line after it is whole and starts a block of its own at the
 * margin. The line has to be whole: `1` may become `1. next`, which is one more item of the list before it.
 */
function settledCount(lexer: Lexer, tokens: Token[], text: string, from: number): { count: number; end: number } {
  let settled = { count: 0, end: from };
  let at = from;
  for (const [i, token] of tokens.entries()) {
    const starts = i > 0 && tokens[i - 1].type === 'space' && text.endsWith('\n\n', at) && /\S/.test(text[at] ?? '');
    if (starts && text.includes('\n', at)) settled = { count: i, end: at };
    // marked joins some blocks, and then their source is not always the text's own.
    if (!text.startsWith(token.raw, at) || mayBeDefined(token, text, at) || opensLink(lexer, token)) break;
    at += token.raw.length;
  }
  return settled;
}

/** Where a link definition could start: a line that opens a bracket, inside a list or a quote too. */
const OPENS_A_LINE = /^[ \t\d>*+.)-]*\[/m;

/**
 * Whether a link definition could start in the block at `at`, once more text comes. Its title can run over blank lines,
 * and until the title is closed the definition is read as other blocks. Its label can run on into the blocks after this
 * one, code too, but not over a blank line, so its `]:` is looked for up to the next one. The exception is a line break
 * with a backslash before it, which lets the label over a blank line. No definition starts inside code.
 */
function mayBeDefined(token: Token, text: string, at: number): boolean {
  if (token.type === 'code' || !OPENS_A_LINE.test(token.raw)) return false;
  const end = at + token.raw.trimEnd().length;
  const blank = text.slice(end).search(/\n[ \t]*\n/);
  const reach = text.slice(at, blank < 0 ? undefined : end + blank + 1);
  return reach.includes(']:') || reach.includes('\\\n');
}

/**
 * Whether the block may hold an `<a …>` written as HTML: until its `</a>`, in any later block, marked makes no link of
 * an address. One in code is none, but marked can read a quote's text twice, the first time with that code still open,
 * so in a quote any counts.
 */
function opensLink(lexer: Lexer, token: Token): boolean {
  if (token.type === 'code' || !/<a /i.test(token.raw)) return false;
  let opens = false;
  lexer.walkTokens([token], (t) => {
    if (t.type === 'blockquote' || (t.type === 'html' && /^<a /i.test(t.raw))) opens = true;
  });
  return opens;
}
