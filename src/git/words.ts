/** The words and numbers of a text, each once. */
const wordsOf = (text: string) => new Set(text.match(/[\p{L}\p{N}_]+/gu));

/** Whether every word of `text` is in `now` too, in any order. No for a text without a word. */
export function hasAllWords(text: string, now: string): boolean {
  const words = [...wordsOf(text)];
  const has = wordsOf(now);
  return words.length > 0 && words.every((word) => has.has(word));
}
