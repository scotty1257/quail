/**
 * Text piped into a command line, as a message carries it: in an <input> block after the owner's words, or alone when
 * they typed nothing. Pure, so what lists and describes saved conversations can tell the two apart as well.
 */

/** Where piped input (`curl page | quail ask "summarise"`) starts in a message: always after the owner's words. */
const INPUT_MARK = '\n\n<input>\n';
const INPUT_END = '\n</input>';

/** The start of a closing tag that would end the block early, in any spelling a model reads as one. */
const CLOSING_TAG = /<(?=\s*\/\s*input\b)/gi;

/**
 * `input` in the <input> block a message carries it in, after the owner's words. A closing tag of its own is written
 * `<\/input>`: a page that closed the block could put what follows it in the owner's mouth.
 */
export const inputBlock = (input: string) => `${INPUT_MARK}${input.replace(CLOSING_TAG, '<\\')}${INPUT_END}`;

/**
 * The stored words of a message that is piped text and nothing else. The text is kept as it came: pipedAlone reads it
 * back from here for the model, which never sees this block.
 */
export const untypedBlock = (input: string) => `${INPUT_MARK}${input}${INPUT_END}`;

/**
 * A message split into the owner's typed words and the piped input after them, which is never read for mentions or
 * image paths, on the first send or on a retry or an edit. The split is at the first <input> marker: the owner's words
 * come first, so text in the input can't move it earlier, and a marker the owner typed themselves only means less is
 * read. Scanning the two apart also keeps a quote in the typed words from pairing with one in the input.
 */
export function splitInput(text: string): { owned: string; input: string } {
  const at = text.indexOf(INPUT_MARK);
  return at < 0 ? { owned: text, input: '' } : { owned: text.slice(0, at), input: text.slice(at) };
}

/**
 * What the owner typed of a message, from the words stored with it (StoredMessage.ownWords): the only part that memory,
 * the summaries it recalls and a title may take as said by them. Nothing for text that was piped in, and nothing for a
 * message without stored words, which quail or a repository wrote (a briefing, a command file).
 */
export const typedWords = (ownWords: string | undefined): string =>
  typeof ownWords === 'string' ? splitInput(ownWords).owned : '';

/** Whether a message with these stored words puts piped text in front of the model in an <input> block. */
export const hasInputBlock = (ownWords: string | undefined): boolean =>
  typeof ownWords === 'string' && pipedAlone(ownWords) === undefined && splitInput(ownWords).input !== '';

/**
 * The piped text of a message with nothing typed (`quail -p "" < question.txt`), or undefined when something was. That
 * text is the whole message, so the model gets it without the <input> block. The stored words keep the block, which is
 * how whatever looks back at the message, or sends it again, knows that nobody typed it.
 */
export function pipedAlone(ownWords: string): string | undefined {
  if (!ownWords.startsWith(INPUT_MARK)) return undefined;
  return ownWords.slice(INPUT_MARK.length, ownWords.endsWith(INPUT_END) ? -INPUT_END.length : undefined);
}
