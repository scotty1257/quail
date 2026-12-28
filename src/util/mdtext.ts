/**
 * What a model writes in Markdown that marked leaves as it found it: a named entity in prose, a bare `<br>` and a link
 * definition. The terminal (src/ui/markdown.ts), the page (web/src/markdown.tsx) and the share export
 * (src/interaction/share.ts) each draw marked's tokens themselves, so all three ask here and an answer reads the same on
 * each. Free of Node imports, so the browser client can use it. Inline code and code blocks are never passed through:
 * they show what was written.
 */

import type { Links, Marked, Token, Tokens } from 'marked';
import { isMathToken } from './mathsyntax';
import { displayText, plainBreaks, writtenOut } from './text';

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

/**
 * `text` with its entities as the characters they stand for, each decoded once (`&amp;lt;` is `&lt;`). The result is
 * text, never HTML: a renderer still escapes it, and checks an address after decoding it.
 */
export function decodeEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity);
}

/**
 * Whether a piece of raw HTML is a line break and nothing else. Local models write `<br>` inside table cells, where
 * Markdown has no other way to break a line. It is the one tag the renderers follow; the rest shows as its source.
 */
export function isLineBreak(html: string): boolean {
  return /^<br\s*\/?>$/i.test(html.trim());
}

/**
 * A link or a picture that takes its address from a definition: `[words][d]`, `[d][]` or `[d]`, not
 * `[words](https://…)`.
 */
export const isReference = (token: Token): boolean =>
  (token.type === 'link' || token.type === 'image') && /^!?\[.*\]$/s.test(token.raw);

/** The label a reference (isReference) takes its address from, written as marked writes a definition's `tag`. */
export function labelOf(reference: Token): string {
  const [, label = ''] = /\[((?:\\.|[^[\]\\])*)\](?:\[\])?$/.exec(reference.raw) ?? [];
  return label.trim().replace(/\s+/g, ' ').toLowerCase().toUpperCase().toLowerCase();
}

/** Whether a paragraph is one run of bold words, as a model writes a title: `**Sources**`. */
const isBoldTitle = (token: Token): boolean =>
  'tokens' in token && token.tokens?.length === 1 && token.tokens[0].type === 'strong';

/**
 * Whether link definitions right under this block are a list for the reader: under a heading, `**Sources**` or
 * "Sources:".
 */
export const introducesDefinitions = (token: Token): boolean =>
  token.type === 'heading' ||
  (token.type === 'paragraph' && (/[:：][*_]*$/.test(token.raw.trimEnd()) || isBoldTitle(token)));

/** The definitions among an answer's outermost `tokens` that stand right under a block that introduces them. */
export function listedDefinitions(tokens: Token[]): Set<Token> {
  const listed = new Set<Token>();
  let introduced = false;
  for (const token of tokens) {
    if (token.type === 'def') {
      if (introduced) listed.add(token);
    } else if (token.type !== 'space') introduced = introducesDefinitions(token);
  }
  return listed;
}

/**
 * `tokens` with the link definitions (`[d]: https://…`) a reader needs to see as paragraphs of their own words. The
 * renderers leave the others out: those a link uses, since the address is on the link, and those whose address an
 * earlier one has. `above` are the definitions in the parts of the text before this one. What a reader needs:
 * - One that no link uses, whose address is nowhere else: a source the answer never cites, an image's address or,
 *   in the terminal, that of a link already printed, since an answer is printed there a block at a time as it streams
 *   in. A link with the address in itself is no use of it: the line would vanish as that link is typed.
 * - One in a list of sources, used or not, or "Sources:" would stand there with nothing under it.
 * - One in a bullet or a quote, which would be empty without it.
 */
export function keepUnusedDefinitions(tokens: Token[], marked: Pick<Marked, 'walkTokens'>, above: Links = {}): Token[] {
  // Asked for every chunk of an answer, which can be thousands of lines long: most have no definition.
  if (!tokens.some((token) => token.raw.includes(']:'))) return tokens;
  const definitions: Token[] = [];
  const used = new Set<string>();
  marked.walkTokens(tokens, (token) => {
    if (token.type === 'def') definitions.push(token);
    else if (isReference(token) && token.type === 'link') used.add((token as Tokens.Link).href);
  });
  const outermost = new Set(tokens);
  const listed = listedDefinitions(tokens);
  const given = new Set(Object.values(above).map((link) => link.href));
  for (const token of definitions) {
    const { href } = token as Tokens.Def;
    const saidElsewhere = given.has(href) || used.has(href);
    given.add(href);
    if (outermost.has(token) && !listed.has(token) && saidElsewhere) continue;
    asWords(token);
  }
  return tokens;
}

/** Turns a link definition into a paragraph that holds its source. */
function asWords(definition: Token): void {
  const words = definition.raw.trim();
  Object.assign(definition, { type: 'paragraph', text: words, tokens: [{ type: 'text', raw: words, text: words }] });
}

/**
 * The Markdown of a plan the owner is asked to approve, with what can't be seen in it written out: prose, so a joiner
 * that is part of a word stays. Writing it out twice changes nothing.
 */
export const planText = (plan: string): string => writtenOut(plainBreaks(plan), { prose: true });

/**
 * Makes a plan's tokens show every word of it, where an answer may leave some out. A character named by its number
 * (`&#27;`) is written out: marked turns it into the character itself in the words of its tokens, while code and
 * addresses show the number. An address in the words is followed by the one a browser opens, when that reads otherwise
 * (withAddresses). The address and the title of a link or a picture follow it, and every link definition is
 * shown: a phone has no pointer to hold over a link. What the renderers draw only a part of stands as it was written:
 * maths (TeX has remarks, unused macros and unseen words), a table with more cells in a row than in its head, and a
 * fence with more than a language after it.
 */
export function showWholePlan(tokens: Token[], marked: Pick<Marked, 'walkTokens'>): void {
  // The words that have their address after them already: those of a link, and code that showCodeAddress went through.
  const addressed = new Set<Token>();
  marked.walkTokens(tokens, (token) => {
    if (isMathToken(token)) asWritten(token, token.type === 'math' ? 'codespan' : 'code');
    else if (token.type === 'table' && hasMoreCells(token as Tokens.Table)) asWritten(token, 'code');
    else if (token.type === 'code' && /\s/.test(token.lang?.trim() ?? '')) asWritten(token, 'code');
    else if (token.type === 'def') asWords(token);
    else if (token.type === 'codespan' && !addressed.has(token))
      addressed.add(showCodeAddress(token as Tokens.Codespan));
    else if (token.type === 'link') {
      showAddress(token as Tokens.Link);
      marked.walkTokens((token as Tokens.Link).tokens, (t) => void addressed.add(t));
    } else if (token.type === 'image')
      token.text = `${token.text} (${inAscii(token.href)}${token.title ? ` "${token.title}"` : ''})`.trim();
    if (token.type === 'text' || token.type === 'image') token.text = writtenOut(token.text, { prose: true });
    if (token.type === 'text' && !addressed.has(token)) token.text = withAddresses(token.text);
  });
}

/** An address among words, without the punctuation after it. No scheme is long: a limit keeps a long word cheap. */
const ADDRESS = /\b[a-z][a-z\d+.-]{0,30}:\/\/[^\s<>]*[^\s<>.,;:!?)\]"'*]/gi;

/**
 * Plain words with what a browser opens after each address in them that reads otherwise. Marked makes no link of an
 * address whose host starts with a letter that is not ASCII, or of one in a link definition.
 */
const withAddresses = (words: string): string =>
  words.replace(ADDRESS, (address) => {
    const opened = inAscii(address);
    return opened === address ? address : `${address} (${opened})`;
  });

/**
 * Puts a link's address and title after its words. The address alone is not said twice, but only where its words are
 * drawn as they are: in `[https://quail.test/_a_](https://quail.test/_a_)` the marks go, and it reads as another one.
 */
function showAddress(link: Tokens.Link): void {
  const text = (words: string): Tokens.Text => ({ type: 'text', raw: words, text: words });
  const address = inAscii(link.href);
  const words = link.tokens.length === 1 && link.tokens[0].type === 'text' ? link.tokens[0].text : undefined;
  const isItsWords = words !== undefined && (address === words || address === `mailto:${words}`);
  if (isItsWords && !link.title) return;
  const shown: Tokens.Codespan = { type: 'codespan', raw: address, text: address };
  link.tokens.push(text(' ('), shown, text(`${link.title ? ` "${link.title}"` : ''})`));
  // The terminal adds the address of a link whose words are something else: here it stands there already.
  link.text = link.href;
}

/**
 * Puts what a browser opens for the addresses in a code span after it, when that reads otherwise: the code itself stays
 * as it would be run. Returns the token that holds the code from then on.
 */
function showCodeAddress(token: Tokens.Codespan): Token {
  const opened = (token.text.match(ADDRESS) ?? []).filter((a) => inAscii(a) !== a).map(inAscii);
  if (!opened.length) return token;
  const code = { ...token };
  const words = ` (${opened.join(', ')})`;
  Object.assign(token, { type: 'text', text: token.raw, tokens: [code, { type: 'text', raw: words, text: words }] });
  return code;
}

/** An address up to its host, and the host: `https://user@` and `quail.test`. */
const UP_TO_HOST = /^([a-z][a-z\d+.-]*:\/\/(?:[^/\\?#]*@)?)([^/\\?#:@]*)/i;

/**
 * An address with every letter that is not ASCII as a browser sends it: `xn--…` in the host, the name it is looked up
 * by, and `%D0%B0` elsewhere. A Cyrillic `а` looks like the Latin one, and Hebrew or Arabic turns the order of the
 * numbers and slashes between its letters round.
 */
function inAscii(address: string): string {
  return address
    .replace(UP_TO_HOST, (_, before: string, host: string) => `${before}${hostInAscii(host, address)}`)
    .replace(/[^\x20-\x7e]+/g, encodeURIComponent);
}

/** `host` as a browser looks it up, or as it is when it is ASCII already or no browser would open its address. */
function hostInAscii(host: string, address: string): string {
  if (/^[\x20-\x7e]*$/.test(host)) return host;
  try {
    return new URL(address).hostname || host;
  } catch {
    return host;
  }
}

/** Turns a token into code that holds its source. */
function asWritten(token: Token | { raw: string }, type: 'code' | 'codespan'): void {
  Object.assign(token, { type, text: token.raw.trim(), lang: undefined, tokens: undefined });
}

/** Whether the table's rows hold words that none of its cells has: Markdown drops a cell that has no head over it. */
function hasMoreCells(table: Tokens.Table): boolean {
  const words = (s: string) => s.replace(/[\s|\\]/g, '');
  const [head, , ...rows] = table.raw.split('\n');
  const cells = [table.header, ...table.rows].flat().map((cell) => cell.text);
  return words([head, ...rows].join('')) !== words(cells.join(''));
}

/** How many backticks the longest run of them in `text` has. */
const longestRun = (text: string): number =>
  (text.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0);

/**
 * A name, a command or other words from outside as a Markdown code span, made safe to print (see displayText). The
 * fence is one backtick longer than any run of them in the words, so a backtick does not end the span early.
 */
export function codeSpan(words: string): string {
  const text = displayText(words);
  const fence = '`'.repeat(longestRun(text) + 1);
  // A span's content may not start or end on a backtick; one space each side is dropped by the renderer.
  const pad = /^`|`$|^ .* $/.test(text) ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** The fence for a code block that holds `text`: longer than any run of backticks in it, which would close it early. */
export const fenceFor = (text: string): string => '`'.repeat(Math.max(3, longestRun(text) + 1));

/**
 * `text` with its Markdown quotes blanked: a space for each character, so that everything else stands where it did.
 *
 * Words on a quote line are somebody else's (part of an answer, a letter, a web page) though they are in the owner's
 * message, so nothing they name may be read: a model that writes `@~/.ssh/id_rsa` would have the key attached by whoever
 * quotes it. Every line that starts as a quote does counts as one, in a block of code too: a quote that is missed reads
 * a file, and a line of the owner's own taken for one only leaves a file out. For the same reason a line starts after a
 * line separator (U+2028) too, as a text box shows it, but doesn't end at one.
 */
export function withoutQuotes(text: string): string {
  return text.replace(/^ {0,3}>[^\n\r]*/gm, (quote) => ' '.repeat(quote.length));
}

/** Whether a caret at `at` is on a quote line (withoutQuotes), after its `>`. */
export function isQuoted(text: string, at: number): boolean {
  const before = text.slice(0, at);
  const line = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1;
  return /^ {0,3}>/m.test(before.slice(line));
}
