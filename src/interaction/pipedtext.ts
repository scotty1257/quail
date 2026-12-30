/**
 * Text piped into a command line, as a message carries it: in an <input> block after the owner's words, or alone when
 * they typed nothing. Pure, so what lists and describes saved conversations can tell the two apart as well.
 */

/** Where piped input (`curl page | quail ask "summarise"`) starts in a message: always after the owner's words. */
export const INPUT_MARK = '\n\n<input>\n';
export const INPUT_END = '\n</input>';

/** The closing tag as a reader sees it, without its brackets. */
const CLOSING = '/input';

/**
 * The signs a model can read as the `<` of a tag: its full-width and small forms, angle brackets, and the quotation
 * marks and letters that look like one. Written as codes, here and below, since they can't be told apart by eye.
 */
export const OPENS = /[<\u226e\uff1c\ufe64\u2039\u2329\u3008\u27e8\u02c2\u1438\u276c\u276e]/gu;

/** What can stand inside a tag without anybody seeing it: spaces, control and invisible characters, and marks. */
const UNSEEN = /[\s\p{C}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** For each character of CLOSING, the slashes or the small letters of other scripts that look like it. */
const LOOK_ALIKES = new Map(
  [
    ['/', '\u2044\u2215\u2571\u29f8'],
    ['i', '\u0131\u0269\u026a\u03b9\u0456'],
    ['n', '\u0274\u03b7\u03bd\u0578'],
    ['p', '\u03c1\u0440\u1d18'],
    ['u', '\u03c5\u057d\u1d1c'],
    ['t', '\u03c4\u0442\u1d1b'],
  ].flatMap(([plain, others]) => [...others].map((other) => [other, plain] as const)),
);

/** One character as CLOSING would have it: a full-width, circled or mathematical letter is that letter (NFKD). */
function plainLetter(character: string): string {
  const letter = character.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
  return LOOK_ALIKES.get(letter) ?? letter;
}

/** What makes the tag's word a longer name: `</inputs>`, `</input-group>`; not a path, `</input/data.csv`. */
const LONGER_NAME = new RegExp(`^(?:[-.:](?=\\p{L}))?(?!${UNSEEN.source})[\\p{L}\\p{N}_]`, 'u');

/** Whether what follows a bracket at `from` makes it a closing tag of the block, in any spelling. */
function closesBlock(text: string, from: number): boolean {
  let read = '';
  for (let at = from; at < text.length; ) {
    if (read === CLOSING) return !LONGER_NAME.test(text.slice(at, at + 3));
    const character = String.fromCodePoint(text.codePointAt(at) as number);
    at += character.length;
    if (UNSEEN.test(character)) continue;
    read += plainLetter(character);
    if (!CLOSING.startsWith(read)) return false;
  }
  return read === CLOSING;
}

/**
 * `input` in the <input> block a message carries it in, after the owner's words. A closing tag of its own is written
 * `<\/input>`: a page that closed the block could put what follows it in the owner's mouth. That goes for every
 * spelling a model could read as the tag, in any case, and one too many costs nothing: PIPED_NOTE says it is done.
 */
export function inputBlock(input: string): string {
  const harmless = input.replace(OPENS, (open, at: number) =>
    closesBlock(input, at + open.length) ? `${open}\\` : open,
  );
  return `${INPUT_MARK}${harmless}${INPUT_END}`;
}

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
 * What the owner typed of a message, from the words stored with it (StoredMessage): the only part that a web search,
 * memory and the summaries it recalls may take as said by them. For text that a command file, a skill or a server's
 * prompt wrote it is the line they typed for it, and what they added when they edited it. Nothing for text that was
 * piped in, and nothing for a message without stored words, which quail or a repository wrote (a briefing).
 */
export function typedWords({ ownWords, typedLine }: { ownWords?: unknown; typedLine?: unknown }): string {
  // The line is empty for a prompt nobody typed anything for, and what an edit added comes after it.
  if (typeof typedLine === 'string') return splitInput(typedLine).owned.trim();
  return typeof ownWords === 'string' ? splitInput(ownWords).owned : '';
}

/**
 * Whether the owner typed no words of a saved message: a prompt quail wrote, text piped in alone, or pictures alone. A
 * message that says nothing of whose words it has is not taken for one: it was saved before quail kept that, and it can
 * be the owner's. One with a label is quail's all the same (StoredMessage.label).
 */
export function isUntyped(m: { ownWords?: unknown; typedLine?: unknown; label?: unknown }): boolean {
  const says = [m.ownWords, m.typedLine, m.label].some((words) => typeof words === 'string');
  return says && !typedWords(m).trim();
}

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

/** A message's text without the tags quail put around what was piped in, for a search of what was said. */
export function withoutInputTags(text: string): string {
  const { owned, input } = splitInput(text);
  return input ? `${owned}\n\n${pipedAlone(input)}` : text;
}
