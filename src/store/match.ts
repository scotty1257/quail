/**
 * How a search's words are matched in SQLite, in any case and any alphabet (searchSessions in src/store/db.ts).
 * SQLite's LIKE and lower() fold English letters only, so LIKE never found `Привет` for `привет`. Words in English
 * letters still go to LIKE. Words with a letter LIKE does not fold go to GLOB, each letter as the set of its cases
 * (`[Пп][Рр]…`): both run inside SQLite, where folding each message in JavaScript would cost a call for every one.
 */

/** How much of a search is matched, in characters: more than anyone types. */
const MATCHED_CHARS = 1000;

/** The part of a pasted search that is matched: neither SQLite's patterns nor a regular expression may be much longer. */
export const matchedPart = (words: string): string => [...words].slice(0, MATCHED_CHARS).join('');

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

/**
 * The patterns that find `words` anywhere in a text, and the operator they go with: a text matches when one of them
 * does. GLOB has a pattern for each case of the first letter: SQLite skips straight to a letter written out, but tries
 * a set at every character of the text (measured: 1.5 s against 0.8 s for two patterns, over 155 million characters).
 */
export function patternsFor(words: string): { operator: string; patterns: string[] } {
  const letters = [...words];
  if (!letters.some((letter) => !isEnglish(letter) && casesOf(letter).length > 1))
    return { operator: "LIKE ? ESCAPE '\\'", patterns: [`%${words.replace(/[\\%_]/g, '\\$&')}%`] };
  const [first, ...rest] = letters;
  const starts = '*?['.includes(first) ? [`[${first}]`] : casesOf(first);
  const end = rest.map(globLetter).join('');
  return { operator: 'GLOB ?', patterns: starts.map((start) => `*${start}${end}*`) };
}

/** The words of a search as a regular expression that finds them in a text those patterns matched. */
export const searchedWords = (words: string): RegExp => new RegExp(words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');

/** Whether two names are the same but for the case of their letters, in any alphabet. */
export const sameName = (a: string, b: string): boolean => a.length === b.length && searchedWords(a).test(b);
