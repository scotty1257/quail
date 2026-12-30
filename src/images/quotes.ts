import { stripVTControlCharacters } from 'node:util';

/**
 * Keeps what the owner asked to have drawn out of error messages. The image server's own words go into those, and it may
 * quote its request: a JSON parser does, and so may a line of its log.
 */

/** So many characters of the prompt in a row count as a quote of it. */
const QUOTE_LENGTH = 6;

const squeezed = (text: string) => text.toLowerCase().replace(/\s+/g, ' ');

/** Without the spaces and quotation marks around it. */
const bare = (text: string) => text.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '');

/**
 * Whether `line` repeats a piece of `prompt`, in any case. A short prompt counts when all of it is there, and a short
 * line when all of it is in the prompt.
 */
export function quotes(line: string, prompt: string): boolean {
  const [said, words] = [squeezed(line), squeezed(prompt).trim()];
  if (!words) return false;
  const all = bare(said);
  if (all && all.length < QUOTE_LENGTH && words.includes(all)) return true;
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

/** Some lines of the server's log have a letter for their kind in front: [I] tells what it does, [E] what failed. */
const kindOf = (line: string): string | undefined => /^\[([A-Z])\]/.exec(line)?.[1];

/** A bar that shows how far it is, such as `|====>    | 2/8 - 6.19s/it - ETA 00:52`. */
const isBar = (line: string) => /^\s*\|[^|]*\|\s*\d+\/\d+/.test(line);

/** What the parts for Metal say as they start, in dozens of unmarked lines. Their errors have the same names in front. */
const isMetalNews = (line: string) => /^ggml_metal_\w+: | sd\.cpp Metal /.test(line) && !/error|fail/i.test(line);

/**
 * Why the server ended, from the `output` it left; undefined when nothing there says so, as when macOS killed it for
 * memory. An error or a warning counts, and so does an unmarked line that nothing came after: a crash writes those.
 */
export function lastReason(output: string, prompt: string): string | undefined {
  // The server ends a bar by clearing the rest of its row, and may write the next line right behind it.
  const lines = stripVTControlCharacters(output.replaceAll('\u001b[K', '\n')).split(/[\r\n]+/);
  let isLast = true;
  for (const line of lines.reverse()) {
    if (!line.trim()) continue;
    const kind = kindOf(line);
    const isNews = isBar(line) || isMetalNews(line) || (kind !== undefined && kind !== 'E' && kind !== 'W');
    if (!isNews && (kind || isLast)) {
      const reason = plainReason(line, prompt);
      if (reason) return reason;
    }
    if (isNews) isLast = false;
  }
  return undefined;
}
