import { findCitations, type Source } from './citations';
import { expandWords } from './spokenwords';

/**
 * An answer as the voice should hear it. The terminal's speech, the page's and macOS `say` all read these words, so an
 * answer sounds the same everywhere. What is on screen, and notifications, are not touched. Pure and free of Node, as
 * the page bundles it too.
 *
 * A block of Markdown goes through in one direction: its code and its citations each become one private-use character,
 * so that no rule takes them for words; the markup goes; short forms are written out (spokenwords.ts); then the sites
 * cited in a sentence are named at its end, and the code is put back.
 */

/** The longest chunk `speechChunks` gives: VOICE_LIMITS.speechChars, as one chunk is one request (a test checks it). */
export const MAX_CHUNK = 200;

/** About this much of an answer is read aloud, and the rest left on screen. */
const SPOKEN_CHARS = 2000;
const REST_ON_SCREEN = 'The rest is on screen.';

// ——— Blocks ———

/** A paragraph, heading, list item or table row: its pieces (a row's cells), and whether it ends as a sentence. */
interface TextBlock {
  pieces: string[];
  isSentence: boolean;
}

/** An opening code fence, in a list item or a quote too. One that closes on its own line is inline code. */
const FENCE = /^[\s>]*(?:[-*+]\s+|\d+[.)]\s+)?(`{3,}(?!.*`)|~{3,})/;

/** The lines outside fenced code, which is noise read aloud; a fence leaves an empty line. An unclosed one runs on. */
function linesWithoutCode(markdown: string): string[] {
  const out: string[] = [];
  let fence = '';
  for (const line of markdown.split('\n')) {
    if (fence) {
      const mark = line.replace(/^[\s>]+/, '').trimEnd();
      if (mark.length >= fence.length && mark === fence[0].repeat(mark.length)) fence = '';
      continue;
    }
    fence = FENCE.exec(line)?.[1] ?? '';
    out.push(fence ? '' : line);
  }
  return out;
}

const isRule = (line: string) => /^([-*_])(\s*\1){2,}$/.test(line) || /^=+$/.test(line);
const isTableRule = (line: string) => line.includes('|') && /^[\s:|-]+$/.test(line);
/** `[1]: https://…`, a link's address kept under the text. */
const isLinkAddress = (line: string) => /^\[[^\]]{1,200}\]:\s*<?https?:/.test(line);

/** What starts a heading, list item or quote, nested ones included, and a task's box. */
const BLOCK_START = /^(?:(?:#{1,6}|[-*+]|\d+[.)])\s+|>\s*)+(?:\[[ xX]\]\s+)?/;

/** "Sources:" or "## References", and a line of the list under it: an item, a number in brackets or an address. */
const SOURCES_TITLE = /^(?:#{1,6}\s+)?[*_]{0,2}(?:sources|references|citations|works cited):?[*_]{0,2}:?$/i;
const SOURCES_ITEM = /^(?:[-*+]\s|\d+[.)]\s|\[\^?\d+\])|https?:\/\//;

/** The lines before a list of sources that ends an answer: it is there to be clicked, and it is on screen. */
function linesBeforeSources(lines: string[]): string[] {
  const at = lines.findLastIndex((line) => SOURCES_TITLE.test(line.trim()));
  const list = lines.slice(at + 1).filter((line) => line.trim());
  const isList = list.every((line) => SOURCES_ITEM.test(line.trim())) && /\[\^?\d+\]|https?:\/\//.test(list.join('\n'));
  return at >= 0 && isList ? lines.slice(0, at) : lines;
}

const tableCells = (line: string) => line.replace(/^\||\|$/g, '').split(/(?<!\\)\|/);

function textBlocks(markdown: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  let paragraph: string[] = [];
  let inTable = false;
  const endParagraph = () => {
    if (paragraph.length) blocks.push({ pieces: [paragraph.join(' ')], isSentence: false });
    paragraph = [];
  };
  for (const raw of linesBeforeSources(linesWithoutCode(markdown))) {
    const line = raw.trim();
    if (line === '' || isRule(line) || isTableRule(line) || isLinkAddress(line)) {
      endParagraph();
      inTable = isTableRule(line);
      continue;
    }
    const start = BLOCK_START.exec(line)?.[0];
    if (line.startsWith('|') || (inTable && line.includes('|'))) {
      endParagraph();
      blocks.push({ pieces: tableCells(line), isSentence: true });
    } else if (start) {
      endParagraph();
      blocks.push({ pieces: [line.slice(start.length)], isSentence: /[^>\s]/.test(start) });
    } else paragraph.push(line);
  }
  endParagraph();
  return blocks;
}

// ——— Inline text ———

/** Code and citations are held in the text as one private-use character each, which an answer can't hold itself. */
const CODE_MARK = 0xe000;
const CITE_MARK = 0xf000;
const CODE_MARKS = /[\uE000-\uEFFF]/g;
const CITE_MARKS = /[\uF000-\uF8FF]/g;

/** What the marks of one block stand for. */
interface Held {
  code: string[];
  /** The sites each citation names. */
  sites: string[][];
}

const holdCode = (held: Held, code: string): string =>
  held.code.length < CITE_MARK - CODE_MARK ? String.fromCharCode(CODE_MARK + held.code.push(code) - 1) : code;

const holdSites = (held: Held, sites: string[]): string =>
  CITE_MARK + held.sites.length <= 0xf8ff ? String.fromCharCode(CITE_MARK + held.sites.push(sites) - 1) : '';

/** Words of SQL and JavaScript whose star stands for everything. */
const STAR_IS_ALL = /\b(?:select|import|export|distinct|returning)\s*$/i;

/** Stars go, but for a product's ("times") and a power's. In a path or a file name a star is no product. */
const withoutStars = (text: string) =>
  text.replace(/( ?)(\*+)( ?)/g, (_, left: string, stars: string, right: string, at: number) => {
    const before = text.slice(Math.max(0, at - 40), at);
    const after = text.slice(at + left.length + stars.length + right.length).slice(0, 40);
    const gap = left || right;
    if (left !== right || !/[\w)\]\uE000-\uEFFF]$/.test(before) || !/^[\w(\uE000-\uEFFF]/.test(after)) return gap;
    const token = (/\S*$/.exec(before)?.[0] ?? '') + (/^\S*/.exec(after)?.[0] ?? '');
    const isGlob = !gap && /\/|\.[a-z]/i.test(token);
    if (isGlob || STAR_IS_ALL.test(before) || stars.length > 2) return ' ';
    return stars.length === 1 ? ' times ' : ' to the power of ';
  });

/** Code's words: an index keeps its brackets (`a[1]`), and the other marks go. */
const codeWords = (code: string) =>
  withoutStars(code.replace(/\|+/g, ' '))
    .replace(/(\w(?:\[\w{1,40}\])+)|[[\]]/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

/** Names that things in code go by, so that `items[1]` is no citation of the word "items". */
const INDEXED =
  '(?:matrix|grid|board|items?|rows?|cols?|columns?|cells?|arr|arrays?|lists?|vec|nums?|argv?|args|params|dp|buf|str|' +
  'tuple|stack|queue|nodes?|tokens?|keys|vals?|values)';
/** What an index follows: `a`, `my_list`, `myList` or one of those names. */
const BEFORE_INDEX = new RegExp(`(?:^|[^\\w'’])(?:[a-z]|[a-zA-Z]+_\\w*|[a-z]+[A-Z]\\w*|${INDEXED})$`);

/** Whether `[1]` after this text is an index in code written without backticks: `a[1]`, `matrix[1][2]`. */
const isIndexed = (before: string, held: Held) =>
  BEFORE_INDEX.test(before.slice(-40)) ||
  held.code[before.charCodeAt(before.length - 1) - CODE_MARK]?.startsWith('[') === true;

const LINK_ADDRESS = '\\((?:[^()]|\\([^()]{0,300}\\)){0,1000}\\)';
const IMAGE = new RegExp(`!\\[[^\\]]{0,500}\\]${LINK_ADDRESS}`, 'g');
/** `[1](https://…)` or `[[1]](https://…)`: a citation that carries its address. */
const NUMBER_LINK = new RegExp(`\\[{1,2}\\d{1,2}\\]{1,2}(${LINK_ADDRESS})`, 'g');
const LINK = new RegExp(`\\[([^[\\]]{1,500})\\]${LINK_ADDRESS}`, 'g');

/** The tags of HTML that answers use. `<Enter>` and `List<String>` are words. */
const TAG = new RegExp(
  '</?(a|abbr|b|big|blockquote|br|center|cite|code|dd|del|details|div|dl|dt|em|font|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|' +
    'pre|q|s|small|span|strike|strong|sub|summary|sup|table|tbody|td|th|thead|tr|tt|u|ul|var)' +
    '(?:\\s+[\\w:-]+=(?:"[^"<>]*"|\'[^\'<>]*\'|[^\\s"\'<>]+))*\\s*/?>',
  'gi',
);

/** What an address was written up against and is not part of it: the sentence's period, the end of emphasis. */
function afterAddress(url: string): string {
  const closing = /[).,;:!?*_]*$/.exec(url.slice(-8))?.[0] ?? '';
  let open = url.slice(0, url.length - closing.length).split('(').length - 1;
  open -= url.slice(0, url.length - closing.length).split(')').length - 1;
  return closing.replace(/\)/g, (mark) => (open-- > 0 ? '' : mark));
}

/** One piece of a block as plain words, with its code and citations held in `held`. */
function plainWords(text: string, sources: readonly Source[], held: Held): string {
  const unmarked = text
    .replace(/`{1,3}([^`]+)`{1,3}/g, (_, code: string) => holdCode(held, codeWords(code)))
    .replace(IMAGE, '')
    .replace(NUMBER_LINK, (_, address: string) => {
      const url = /https?:[^\s()<>]+/.exec(address)?.[0];
      const site = url && siteName({ title: '', url });
      return site ? holdSites(held, [site]) : '';
    })
    .replace(LINK, '$1')
    .replace(/<!--.{0,500}?-->/g, '')
    .replace(TAG, (_, name: string) => (/^(?:br|p|div|li|tr|td|th|hr|h\d)$/i.test(name) ? ' ' : ''))
    // The address goes; the marks that close the sentence or the emphasis around it stay.
    .replace(/<?(https?:\/\/[^\s<>]+)>?/g, (_, url: string) => afterAddress(url))
    // A link that never closes: what is left of it is "[words](".
    .replace(/\[([^[\]]{1,500})\]\((?![^()]{0,300}\))/g, '$1 ')
    .replace(/(?<![\w<])<(\/?\w[\w -]{0,30})>/g, '$1')
    .replace(/(\*\*|__)(.{1,500}?)\1/g, '$2')
    .replace(/(^|[^\w*])[*_](?=\S)(.{1,500}?)(?<=\S)[*_](?![\w*])/g, '$1$2')
    .replace(/~~(.{1,500}?)~~/g, '$1')
    .replace(/\\([\\`*_[\]|~#])/g, '$1');
  return placeCitations(joinCitations(withoutMarks(holdCitations(unmarked, sources, held))));
}

const sitesOf = (numbers: readonly number[], sources: readonly Source[]) => [
  ...new Set(numbers.flatMap((n) => (sources[n - 1] ? [siteName(sources[n - 1])] : []))),
];

/** The text with each citation held; one of no known source names no site. */
function holdCitations(text: string, sources: readonly Source[], held: Held): string {
  let out = '';
  for (const part of findCitations(text, sources.length)) {
    if (part.kind === 'text') out += holdUnknownCitations(part.text, out, sources, held);
    else if (isIndexed(out, held)) out += holdCode(held, part.raw);
    else out += holdSites(held, sitesOf(part.numbers, sources));
  }
  return out;
}

/** `[7]`, `[1, 3]` or `[1-3]`, small numbers that are not all known sources. */
const UNKNOWN = /(\s*)\[(\^?\d{1,2}(?:[ \t]*[-–,][ \t]*\d{1,2}){0,19})\](?!\()/g;
/** Words after which such numbers are numbers: "a value in [0, 5]". */
const BEFORE_RANGE = /(?:\b(?:in|range|interval|between|list|array|equals|is|returns)|[=:])$/i;

/** Such a citation names the sources in it that are known. Only one after a word is a citation; an index stays. */
function holdUnknownCitations(text: string, before: string, sources: readonly Source[], held: Held): string {
  return text.replace(UNKNOWN, (all, space: string, group: string, at: number) => {
    const ahead = at < 40 ? before.slice(-40) + text.slice(0, at) : text.slice(at - 40, at);
    if (!space && /^\d+$/.test(group) && isIndexed(ahead, held)) return holdCode(held, all);
    if (!/[\w.!?,;()"'”’*\]&–—\-\uE000-\uF8FF]$/.test(ahead)) {
      return at === 0 && !before ? holdLabel(group, all, held) : all;
    }
    if (BEFORE_RANGE.test(ahead) && group.length > 2) return all;
    const numbers = group.split(',').flatMap((part) => {
      const [from, to = from] = part.split(/[-–]/).map(Number);
      return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
    });
    return space + holdSites(held, sitesOf(numbers, sources));
  });
}

/** A lone number that begins a text is a label: said only when a word follows that makes it the subject. */
const holdLabel = (group: string, all: string, held: Held) => (/^\d+$/.test(group) ? holdSites(held, []) : all);

const CITES = '[\\uF000-\\uF8FF]+';
/** "([1])" and "(see [1], [2])": brackets that hold citations alone. */
const CITES_IN_BRACKETS = new RegExp(
  `\\((?:(?:see|from|via|per|cf\\.?|sources?:?|e\\.g\\.,?) )?(${CITES}(?:(?: ?[,;&] ?| and | ?[-–—] ?| )${CITES})*)\\)`,
  'gi',
);
const CITES_JOINED = /(?<=[\uF000-\uF8FF])(?:,? (?:and|or|&) | ?[,;&–—-] ?)(?=[\uF000-\uF8FF])/g;

/** Citations joined into one where nothing but brackets, commas, dashes or "and" is around and between them. */
const joinCitations = (text: string) =>
  text
    .replace(CITES_IN_BRACKETS, (_, cites: string) => cites.replace(/[^\uF000-\uF8FF]/g, ''))
    .replace(CITES_JOINED, '');

/** Verbs with a citation for their subject: "[1] says 9". */
const SAYS =
  '(?:also )?(?:say|said|state|report|note|list|show|give|claim|mention|confirm|agree|add|put|describe|suggest|explain|find)s?\\b';

/**
 * "Open. [1]" cites the sentence before it, so its mark goes before the period, and no space is left before it. In
 * "9 p.m. [1]." the first period is the word's own, and stays with it; "Open. [1] says so." begins a new sentence.
 */
const PLACES = new RegExp(
  `((?:[.!?…]{1,3}["')”’]{0,3})?) ?(${CITES}(?: ${CITES})*)(?! ${SAYS})(?![\\uF000-\\uF8FF])(\\.?)`,
  'g',
);
const placeCitations = (text: string) =>
  text.replace(PLACES, (_, closing: string, marks: string, period: string) =>
    period ? closing + marks.replaceAll(' ', '') + period : marks.replaceAll(' ', '') + closing,
  );

/** What is left of the marks the voice would name: brackets, stars, backticks and pipes. */
const withoutMarks = (text: string) =>
  withoutStars(text)
    .replace(/\[\^[^\]\s]{1,40}\]:?/g, '')
    .replace(/\[([^[\]]{1,500})\]\[[^[\]]{0,200}\]/g, '$1')
    .replace(/(\w)\[(?=\w{2}|-)/g, '$1 ')
    .replace(/[[\]`]/g, '')
    .replace(/ *\|+/g, ',')
    .replace(/\( *\)/g, '')
    .replace(/\s+/g, ' ')
    .replace(/ (?=[,;:!?.](?:\s|$))/g, '')
    .trim();

// ——— Sites ———

const lettersOf = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Whether `label` is made of the words in order, each whole or its first letter: "nytimes" is New York Times. */
function isMadeOf(label: string, words: readonly string[]): boolean {
  if (!words.length) return label === '';
  const [word, ...rest] = words;
  if (label.startsWith(word) && isMadeOf(label.slice(word.length), rest)) return true;
  return label.startsWith(word[0]) && isMadeOf(label.slice(1), rest);
}

/** The label a site is registered under: "bbc" in news.bbc.co.uk. Others ("news", "docs") name a part of any site. */
function siteLabel(host: string): string {
  const labels = host.split('.');
  const isTwoPart =
    labels.length > 2 && /^(?:com?|org|net|gov|ac|edu|ne|or|go)\.[a-z]{2}$/.test(labels.slice(-2).join('.'));
  return labels.at(isTwoPart ? -3 : -2) ?? host;
}

/** Whether a part of a page's title names its host: "Yelp" at yelp.com, "The New York Times" at nytimes.com. */
function namesHost(part: string, host: string): boolean {
  const name = lettersOf(part);
  if (!name) return false;
  const label = lettersOf(siteLabel(host));
  if (name === lettersOf(host) || name === label) return true;
  const words = part.split(/\s+/).map(lettersOf).filter(Boolean);
  const named = words[0] === 'the' ? words.slice(1) : words;
  if (named.length === 1) return named[0] === label;
  return named.length > 1 && named.length <= 6 && isMadeOf(label, named);
}

/** A source's site as it is said: the part of the page's title that names the host, else the host ("ri dot gov"). */
function siteName(source: Source): string {
  let host: string;
  try {
    host = new URL(source.url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
  const part = source.title.split(/\s+[-–—·•»]\s+|\s*\|\s*|:\s+/).find((p) => namesHost(p, host));
  // The title is the web's text: only what can be in a name is said of it.
  const name = part?.replace(/[^\p{L}\p{N}\s'’&.-]/gu, '').trim();
  return name || host.replaceAll('.', ' dot ');
}

/** "Yelp", "Yelp and Wikipedia", "Yelp, ri dot gov and Wikipedia". */
const joined = (names: readonly string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** A citation that the sentence can't do without: "according to [1]", "[1] says". */
const LEANS = new RegExp(
  `(\\b(?:according to|reported by|cited by|noted by|as per|per|see|from|by|via|(?:cited|found|described|listed|reported|shown|stated) in|sources?:)) ?(${CITES})|` +
    `(${CITES})(?= ${SAYS})`,
  'gi',
);

/** What a sentence says, and the sites it names. */
interface Said {
  words: string;
  sites: readonly string[];
}

/**
 * A sentence with the sites it cites: in the place of a citation it leans on, and the others before its closing mark,
 * but for those that are in `last`, the ones named before.
 */
function withSites(sentence: string, held: Held, last: readonly string[]): Said {
  const sitesIn = (marks: string) => [
    ...new Set((marks.match(CITE_MARKS) ?? []).flatMap((mark) => held.sites[mark.charCodeAt(0) - CITE_MARK])),
  ];
  const named: string[] = [];
  const whole = sentence.replace(
    LEANS,
    (_, before: string | undefined, object: string, subject: string, at: number) => {
      const sites = sitesIn(object ?? subject);
      named.push(...sites);
      const name = joined(sites) || 'a source';
      if (before) return `${before} ${name}`;
      return at === 0 ? name.replace(/^a source$/, 'A source') : ` ${name}`;
    },
  );
  const sites = sitesIn(whole).filter((site) => !named.includes(site));
  const words = whole.replace(CITE_MARKS, '').replace(/\s+/g, ' ').trim();
  const all = [...named, ...sites];
  const fresh = sites.filter((site) => !last.includes(site));
  // Two periods are left where a citation stood between a word's own and the sentence's: "9 p.m. [1]."
  if (!fresh.length || !hasWords(words)) return { words: words.replace(/(?<!\.)\.\.$/, '.'), sites: all };
  const closing = /(?:\.{3}|[!?…:;,]{1,3}|\.)["'”’)]{0,3}$/.exec(words.slice(-6))?.[0] ?? '';
  // The period of "p.m." is the word's own as well.
  const own = closing === '.' && /\b[a-z]\.[a-z]\.$/i.test(words.slice(-5)) ? '.' : '';
  return {
    words: `${words.slice(0, words.length - closing.length)}${own}, from ${joined(fresh)}${closing}`,
    sites: all,
  };
}

// ——— Lines ———

// A mark of held code is a word too.
const hasWords = (text: string) => /[\p{L}\p{N}\uE000-\uEFFF]/u.test(text);

/** A heading or list item ends as a sentence, so the voice pauses after it. */
const endSentence = (text: string) => (/[.!?:;…]["')\]]*$/.test(text) ? text : `${text}.`);

const LABEL = new RegExp(`^\\s*${CITES}(?![\\uF000-\\uF8FF]| ${SAYS})\\s*`);

/**
 * An answer's Markdown as plain lines to be heard, one for each paragraph, heading, list item or table row: no code
 * blocks, markup or addresses, short forms written out, and the site of each `[n]` in `sources` named at the end of
 * its sentence. Consecutive citations of one site name it once.
 */
export function spokenLines(markdown: string, sources: readonly Source[] = []): string[] {
  const lines: string[] = [];
  let lastSites: readonly string[] = [];
  for (const block of textBlocks(markdown.replace(/[\uE000-\uF8FF]/g, ''))) {
    const held: Held = { code: [], sites: [] };
    const text = block.pieces
      .map((piece) => expandWords(plainWords(piece, sources, held)))
      .filter(Boolean)
      .join(', ')
      // A cell that is a citation alone belongs to the one before it.
      .replace(/, (?=[\uF000-\uF8FF])/g, '')
      // A number that starts a line is its label in a list, unless it is the subject: "[1] says".
      .replace(LABEL, '');
    const said = sentences(text).map((sentence) => {
      const { words, sites } = withSites(sentence, held, lastSites);
      if (sites.length) lastSites = sites;
      return words;
    });
    const line = said.join(' ');
    if (!hasWords(line)) continue;
    const words = line.replace(CODE_MARKS, (mark) => held.code[mark.charCodeAt(0) - CODE_MARK]);
    lines.push(block.isSentence ? endSentence(words) : words);
  }
  return lines;
}

// ——— Chunks ———

/** Words a period follows without ending the sentence; the ones after them only do so before a number. */
const ABBREVIATIONS = new Set([
  'e.g',
  'i.e',
  'vs',
  'mr',
  'mrs',
  'ms',
  'dr',
  'st',
  'jr',
  'sr',
  'prof',
  'cf',
  'inc',
  'mt',
  'p.o',
  'ltd',
]);
const BEFORE_NUMBER = new Set(['no', 'fig', 'approx', 'apt', 'pp']);

/** Whether the period after `word` belongs to it: an abbreviation's, or an initial's ("J. R. R. Tolkien"). */
function isAbbreviated(word: string, next: string): boolean {
  const bare = word.toLowerCase().replace(/^[("'“]+/, '');
  return ABBREVIATIONS.has(bare) || (BEFORE_NUMBER.has(bare) && /\d/.test(next)) || /^[a-z]$/i.test(word);
}

/** One line cut into sentences: after . ! ? or an ellipsis, followed by a space, unless the sentence goes on. */
function sentences(line: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of line.matchAll(/(?<![.!?])([.!?]+|…)["')\]”’]*(?=\s+(\S))/g)) {
    const [, mark, next] = m;
    if (mark === '.' || mark === '…' || mark === '...') {
      const word = line.slice(Math.max(start, line.lastIndexOf(' ', m.index) + 1), m.index);
      if (/[a-z]/.test(next) || (mark === '.' && isAbbreviated(word, next))) continue;
    }
    const stop = m.index + m[0].length;
    out.push(line.slice(start, stop).trim());
    start = stop;
  }
  out.push(line.slice(start).trim());
  return out.filter(Boolean);
}

/** Joins parts with spaces into as few pieces as fit `max`; a part that is longer stays a piece of its own. */
function pack(parts: readonly string[], max: number): string[] {
  const out: string[] = [];
  let current = '';
  for (const part of parts) {
    if (current && current.length + 1 + part.length > max) {
      out.push(current);
      current = part;
    } else current = current ? `${current} ${part}` : part;
  }
  if (current) out.push(current);
  return out;
}

const cutWord = (word: string, max: number) =>
  Array.from({ length: Math.ceil(word.length / max) }, (_, i) => word.slice(i * max, (i + 1) * max));

/** A sentence in pieces of at most `max` characters: cut after commas, semicolons and colons, then at spaces. */
function fitWithin(sentence: string, max: number): string[] {
  if (sentence.length <= max) return [sentence];
  const clauses = sentence.split(/(?<=[,;:])\s+/);
  return pack(
    clauses.flatMap((c) =>
      c.length > max
        ? pack(
            c.split(/\s+/).flatMap((w) => cutWord(w, max)),
            max,
          )
        : [c],
    ),
    max,
  );
}

/** The sentences up to SPOKEN_CHARS, and a note that the rest is on screen when there is more. */
function capped(list: readonly string[], max: number): string[] {
  const out: string[] = [];
  let total = 0;
  for (const sentence of list) {
    const pieces = fitWithin(sentence, max);
    // A first sentence too long to be read whole is read as far as it goes.
    for (const group of out.length ? [pieces] : pieces.map((p) => [p])) {
      total += group.reduce((n, p) => n + p.length + 1, 0);
      if (total > SPOKEN_CHARS) return [...out, REST_ON_SCREEN];
      out.push(...group);
    }
  }
  return out;
}

/** A first chunk longer than this is split at its first clause: nothing plays until the first chunk is made. */
const FIRST_CHUNK = 60;

/**
 * The first chunk, split after its first comma, semicolon or colon when it is long, so that the first audio comes
 * sooner. A clause of fewer than 20 characters ("Yes, ...") is kept with what follows.
 */
function firstClause(chunk: string): string[] {
  if (chunk.length <= FIRST_CHUNK) return [chunk];
  const m = /^(.{20,}?[,;:])\s+(\S.*)$/s.exec(chunk);
  return m ? [m[1], m[2]] : [chunk];
}

/**
 * An answer as the pieces to make speech from, in order: the sentences of `spokenLines`, a long one split at commas and
 * then at spaces so that each fits `max`. Short pieces matter, as the first audio can play once the first is made.
 * About 2000 characters are read.
 */
export function speechChunks(markdown: string, o: { max?: number; sources?: readonly Source[] } = {}): string[] {
  const list = spokenLines(markdown, o.sources).flatMap(sentences);
  const [first = '', ...rest] = capped(list, o.max ?? MAX_CHUNK);
  return [...firstClause(first), ...rest].filter(Boolean);
}
