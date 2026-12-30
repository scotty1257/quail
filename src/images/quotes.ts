/**
 * Keeps what the owner asked to have drawn out of error messages. The image server's own words go into those, and it may
 * quote its request: a JSON parser does, and so may a line of its log.
 */

/** So many characters of the prompt in a row count as a quote of it. */
const QUOTE_LENGTH = 6;

const squeezed = (text: string) => text.toLowerCase().replace(/\s+/g, ' ');

/** Whether `line` repeats a piece of `prompt`, in any case. A short prompt counts when all of it is there. */
export function quotes(line: string, prompt: string): boolean {
  const [said, words] = [squeezed(line), squeezed(prompt).trim()];
  if (!words) return false;
  if (words.length <= QUOTE_LENGTH) return said.includes(words);
  for (let at = 0; at + QUOTE_LENGTH <= said.length; at++)
    if (words.includes(said.slice(at, at + QUOTE_LENGTH))) return true;
  return false;
}

const MAX_REASON_LENGTH = 200;

/** A line of the server's as the middle of a sentence, without the marks of a log; undefined when it quotes `prompt`. */
export function plainReason(line: string, prompt: string): string | undefined {
  const plain = line
    .replace(/^\[[A-Z]\]\s*/, '')
    .replace(/\s+--- \S+:\d+$/, '')
    .trim()
    .replace(/\.$/, '');
  return plain && !quotes(plain, prompt) ? plain.slice(0, MAX_REASON_LENGTH) : undefined;
}
