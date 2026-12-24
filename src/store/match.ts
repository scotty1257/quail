/**
 * How a search's words are matched, in any case, any alphabet and either of Unicode's forms: in SQLite (searchSessions
 * in src/store/db.ts) and, folded, in the lists the pages and the terminal filter themselves.
 * SQLite's LIKE and lower() fold English letters only, so LIKE never found `Привет` for `привет`. Words in English
 * letters still go to LIKE. Words with a letter LIKE does not fold go to GLOB, each letter as the set of its cases
 * (`[Пп][Рр]…`): both run inside SQLite, where folding each message in JavaScript would cost a call for every one.
 */

/** How much of a search is matched, in characters: more than anyone types. */
const MATCHED_CHARS = 1000;

/** The part of a pasted search that is matched: neither SQLite's patterns nor a regular expression may be much longer. */
export const matchedPart = (words: string): string => [...words].slice(0, MATCHED_CHARS).join('');

/**
 * `words` in each form they may be stored in: as they are, with an accented letter as one character (é, as keyboards
 * type it), and as a letter with its mark after it (as macOS writes file names, and so text copied from them). One
 * when there is nothing to tell apart. A text that mixes the forms inside the very words searched for is not found.
 */
export const writtenForms = (words: string): string[] => [
  ...new Set([words, words.normalize('NFC'), words.normalize('NFD')]),
];

/** A text as a filter compares it, never as it is shown: in small letters, each accented one in a single form. */
export const folded = (text: string): string => text.normalize('NFC').toLowerCase();

/** Two small letters with one capital, which gives back only the first of them, and the other way round for ß. */
const PAIRED: Record<string, string> = { Σ: 'ς', σ: 'ς', ß: 'ẞ' };

const isEnglish = (letter: string) => letter < '\u0080';

/**
 * `letter` in each of its cases, itself first. A letter whose other case is two letters (ŉ), or an English one (the
 * Turkish ı), keeps only itself: the two would not match in searchedWords either.
 */
function casesOf(letter: string): string[] {
  const cases = new Set([letter]);
  // A set visits what is added while it is walked, so the small letter of a capital found on the way counts too.
  for (const form of cases) {
    for (const other of [form.toLowerCase(), form.toUpperCase(), PAIRED[form] ?? form])
      if ([...other].length === 1 && isEnglish(other) === isEnglish(letter)) cases.add(other);
  }
  return [...cases];
}

/** One letter in a GLOB pattern: the set of its cases, or a character GLOB would read as a wildcard, in brackets. */
function globLetter(letter: string): string {
  const cases = casesOf(letter);
  return cases.length > 1 || '*?['.includes(letter) ? `[${cases.join('')}]` : letter;
}

/** One of the forms a search's words may be stored in, as SQLite looks for it. */
export interface SoughtForm {
  /** A text holds this form when one of these patterns matches it. */
  patterns: string[];
  /**
   * For words written with their marks after the letters: a mark every text that holds them has. Few texts have one, and
   * SQLite finds a single character far sooner than it tries a pattern, so the patterns are kept for those that do.
   */
  mark?: string;
}

/**
 * What finds `words` anywhere in a text: the forms they may be stored in, and the operator their patterns go with.
 * GLOB has a pattern for each case of the first letter: SQLite skips straight to a letter written out, but tries a set
 * at every character of the text (measured: 1.5 s against 0.8 s for two patterns, over 155 million characters).
 */
export function patternsFor(words: string): { operator: string; forms: SoughtForm[] } {
  const forms = writtenForms(words);
  const sought = (patterns: (form: string) => string[]) =>
    forms.map((form) => ({ patterns: patterns(form), mark: markIn(form) }));
  if (![...forms.join('')].some((letter) => !isEnglish(letter) && casesOf(letter).length > 1))
    return { operator: "LIKE ? ESCAPE '\\'", forms: sought((form) => [`%${form.replace(/[\\%_]/g, '\\$&')}%`]) };
  return { operator: 'GLOB ?', forms: sought(globPatterns) };
}

/** A character `form` has only because its letters are written in parts: a mark, or a part of a Korean syllable. */
function markIn(form: string): string | undefined {
  const whole = form.normalize('NFC');
  return [...form].find((letter) => !whole.includes(letter) && casesOf(letter).length === 1);
}

/** The GLOB patterns that find `words` as they are written, in any case. */
function globPatterns(words: string): string[] {
  const [first, ...rest] = words;
  const starts = '*?['.includes(first) ? [`[${first}]`] : casesOf(first);
  const end = rest.map(globLetter).join('');
  return starts.map((start) => `*${start}${end}*`);
}

/** The words of a search as a regular expression that finds them in a text those patterns matched. */
export const searchedWords = (words: string): RegExp => new RegExp(writtenForms(words).map(literally).join('|'), 'iu');

/** `text` with each sign a regular expression reads as its own taken literally. */
export const literally = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether two names are the same but for the case of their letters and the form of their accents, in any alphabet. */
export function sameName(a: string, b: string): boolean {
  const [one, other] = [a, b].map((name) => name.normalize('NFC'));
  return one.length === other.length && searchedWords(one).test(other);
}
