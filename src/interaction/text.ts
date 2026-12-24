const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The most characters a title the owner gives a conversation keeps, and one quail takes from the first message. */
const GIVEN_TITLE_CHARS = 120;
const FIRST_MESSAGE_TITLE_CHARS = 70;

/**
 * The invisible characters that are part of how a word or an emoji is written: a zero-width joiner or non-joiner
 * inside a word (Persian, Sinhala), a joiner between two emoji (a family, a woman at a laptop), and the tag letters
 * after a black flag that make it England's. The tag letters count only as a flag's short code: anywhere else they
 * can hide text.
 */
const JOINS = [
  '(?<=[\\p{L}\\p{M}\\p{N}])[\\u200C\\u200D](?=[\\p{L}\\p{M}\\p{N}])',
  '(?<=[\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\uFE0F])\\u200D(?=\\p{Extended_Pictographic})',
  '(?<=\\u{1F3F4})[\\u{E0030}-\\u{E0039}\\u{E0061}-\\u{E007A}]{1,6}\\u{E007F}',
].join('|');
/** A joining sequence (kept), or a run of control and format characters and line separators that is not one. */
const INVISIBLE = new RegExp(`(${JOINS})|(?:(?!${JOINS})[\\p{Cc}\\p{Cf}\\u2028\\u2029])+`, 'gu');

/**
 * Text with each run of invisible characters (a line break, an escape, a mark that turns the reading direction round,
 * a stray zero-width mark) replaced by `put`, a space unless the caller names something else. Those that join an emoji
 * or a word together stay: without them "👩‍💻" falls apart into two pictures and a Persian word is misspelled.
 */
export function visibleText(text: string, put = ' '): string {
  return text.replace(INVISIBLE, (_, joined?: string) => joined ?? put);
}

/** The first `max` characters as a reader counts them: a family emoji or a letter with its accents is one, never cut. */
export function firstCharacters(text: string, max: number): string {
  let kept = '';
  let count = 0;
  for (const { segment } of segmenter.segment(text)) {
    if (count === max) break;
    kept += segment;
    count += 1;
  }
  return kept;
}

/** What a page says of something typed that is too long to keep: the limit, and what to do. */
export const tooLong = (what: string, max: number): string =>
  `${what} can be at most ${max.toLocaleString('en-US')} characters. Shorten it and try again.`;

/** What the pages say of a name sessionTitle would cut. */
export const LONG_TITLE = tooLong("A conversation's name", GIVEN_TITLE_CHARS);

/** Whether a name typed for a conversation is longer than sessionTitle keeps: a page says so, where /rename cuts it. */
export const isLongTitle = (typed: string): boolean => sessionTitle(typed) !== visibleText(typed).trim();

/**
 * At most the first `max` UTF-16 units of `text`, fewer when the cut would fall inside a character as a reader counts
 * them: "👩‍💻" goes whole or not at all. For text whose size matters, where firstCharacters counts what is seen.
 */
export function wholeCharacters(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, segmenter.segment(text).containing(max)?.index ?? max);
}

/** What `/rename` and the pages say when sessionTitle leaves nothing. */
export const BLANK_TITLE = 'Give the conversation a name with at least one visible character.';

/**
 * The title the owner gives a conversation, by /rename or on a page: on one line, inner spacing kept as typed, the
 * ends trimmed, at most 120 characters. Empty when nothing in it can be seen.
 */
export function sessionTitle(typed: string): string {
  return firstCharacters(visibleText(typed).trim(), GIVEN_TITLE_CHARS);
}

/**
 * The title a conversation takes from its first message, as the owner reads that message: on one line, runs of space
 * collapsed, at most 70 characters; null when nothing in it can be seen.
 */
export function firstMessageTitle(shown: string): string | null {
  return firstCharacters(visibleText(shown).replace(/\s+/g, ' ').trim(), FIRST_MESSAGE_TITLE_CHARS) || null;
}
