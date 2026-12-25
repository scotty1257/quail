/** The words and numbers of a text, in order. */
const wordsOf = (text: string): string[] => text.match(/[\p{L}\p{N}_]+/gu) ?? [];

/** Each two words that follow one another. */
const pairsOf = (words: string[]) => words.slice(1).map((word, i) => `${words[i]} ${word}`);

/**
 * Whether `now` has all the words of `text`, one after the other as there. Each somewhere is not enough: those of a
 * short note are all in many a long file by chance. No for a text without a word.
 */
export function hasAllWords(text: string, now: string): boolean {
  const inARow = (of: string) => ` ${wordsOf(of).join(' ')} `;
  return wordsOf(text).length > 0 && inARow(now).includes(inARow(text));
}

/**
 * What to look for in another file to tell that it got this text: its pairs of words. A few words by themselves are in
 * many a file by chance, and two reports of one tool have the same words with other numbers between them. A text of
 * one word has that, unless it is as short as `x` or `yes`.
 */
function marksOf(text: string): Set<string> {
  const words = wordsOf(text);
  return new Set(words.length > 1 ? pairsOf(words) : words.filter((word) => word.length > 3));
}

/**
 * A test of whether a change to a file, from `before` to `now`, put one of `texts` into it: more than half of the marks
 * of that text that were not there before are there now. Not all, since a command that merges a note also changes it on
 * the way (`sed`, a bullet before each line). No when the text was there before: taking the change back leaves it.
 *
 * It goes through each file once, however many texts there are.
 */
export function tookOneOf(texts: string[]): (before: string, now: string) => boolean {
  const marks = texts.map(marksOf);
  const textsWith = new Map<string, number[]>();
  for (const [i, set] of marks.entries())
    for (const mark of set) {
      const known = textsWith.get(mark);
      if (known) known.push(i);
      else textsWith.set(mark, [i]);
    }
  const found = (text: string) => {
    const words = wordsOf(text);
    return new Set([...words, ...pairsOf(words)].filter((mark) => textsWith.has(mark)));
  };
  return (before, now) => {
    const had = found(before);
    const missing = marks.map((set) => set.size);
    for (const mark of had) for (const i of textsWith.get(mark) ?? []) missing[i]--;
    const taken = marks.map(() => 0);
    for (const mark of found(now)) if (!had.has(mark)) for (const i of textsWith.get(mark) ?? []) taken[i]++;
    return taken.some((count, i) => count * 2 > missing[i]);
  };
}

/**
 * The lines that were taken out of a text, from `text` to `now`, as moving some items out of a note does. Not one of
 * which half of the words, numbers aside, are in the new lines: after a changed word and in a log, a lock file or a
 * status written again, a line that went is an old state, not something moved. Lines of one word tell too little.
 */
export function linesTakenOut(text: string, now: string): string[] {
  const linesOf = (of: string) => of.split('\n').map((line) => wordsOf(line).join(' '));
  const had = new Set(linesOf(text));
  const has = new Set(linesOf(now));
  const added = new Set([...has].filter((line) => !had.has(line)).flatMap((line) => line.split(' ')));
  const isOldState = (line: string) => {
    const words = line.split(' ').filter((word) => !/^\d+$/.test(word));
    return added.size > 0 && words.filter((word) => added.has(word)).length * 2 >= words.length;
  };
  return [...had].filter((line) => line.includes(' ') && !has.has(line) && !isOldState(line));
}
