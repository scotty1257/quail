import { isHarnessMessage } from '../agent/kind';
import { splitInput } from './pipedtext';
import { replyShown, stripContext } from './strip';

/** About how long a conversation's description is, in characters: one line of a list on a wide screen. */
export const DESCRIPTION_CHARS = 120;

/**
 * How much of a message or a summary is looked at to describe a conversation. One message can be megabytes (a pasted
 * log, an attached file), and every regular expression here would otherwise run over all of it for each row of a
 * list: 20 MB cost about 290 ms a listing. The words the owner typed are at the start, after at most a few
 * kilobytes of context.
 */
export const DESCRIPTION_READ_CHARS = 100_000;

/** What a description is picked from: all of it already stored, none of it asked of a model. */
export interface DescriptionSource {
  /** The conversation's title: a description does not repeat it. */
  title?: string | null;
  /** The saved episode's summary (src/memory/episodes.ts), when memory capture wrote one. */
  summary?: string | null;
  /**
   * The conversation's user-role messages, in order: their contents, stored kinds (none in an older save) and stored
   * words (StoredMessage.ownWords, which alone tell a message that was only piped in from a typed one). It is
   * iterated only when there is no summary, and no further than the first message with words the owner typed, so a
   * caller can read them one at a time. Only the first DESCRIPTION_READ_CHARS of each text are looked at, so a
   * caller may pass just that much.
   */
  userMessages?: Iterable<SavedMessage>;
}

/** What is read of a saved message in the user's role. */
interface SavedMessage {
  content: string;
  kind?: unknown;
  ownWords?: unknown;
}

/** Said in place of text that was piped in, when nothing was typed with it or no more than the title has. */
const PIPED_TEXT = 'Piped text';

/** What was typed of a message that shows as `shown`, and the text piped in with it ('' for none). */
function typedAndPiped({ ownWords }: SavedMessage, shown: string): { owned: string; input: string } {
  return splitInput(typeof ownWords === 'string' ? ownWords.slice(0, DESCRIPTION_READ_CHARS) : shown);
}

/**
 * One sentence about a saved conversation, for the lists that show them, on one line of about DESCRIPTION_CHARS
 * characters cut on a word boundary. It is the first sentence of the episode summary, or else what the owner first
 * typed (not a message quail sent in their role). A title is the first 70 characters of that same message, so under
 * such a title the description carries on where the title stops, behind an ellipsis, instead of saying it twice.
 * Text that was piped in is never shown, only that there was some, when nothing else is left to say.
 * Undefined when there is nothing to say that the title does not.
 */
export function describeConversation(source: DescriptionSource): string | undefined {
  const summary = oneLine((source.summary ?? '').slice(0, DESCRIPTION_READ_CHARS));
  if (summary) return unlessTitle(clipToWords(firstSentence(summary), DESCRIPTION_CHARS), source.title);
  let piped = false;
  for (const message of source.userMessages ?? []) {
    const { content, kind } = message;
    const head = content.slice(0, DESCRIPTION_READ_CHARS);
    if (isHarnessMessage({ role: 'user', content: head, kind })) continue;
    const { owned, input } = typedAndPiped(message, typedStart(head, content.length > head.length));
    piped ||= input !== '';
    const typed = oneLine(owned);
    // A message that is only an attachment has no words to go by: the next one may.
    if (!hasWords(typed.replace(PLACEHOLDERS, ' '))) continue;
    return afterTitle(typed, source.title) ?? (piped ? PIPED_TEXT : undefined);
  }
  return piped ? PIPED_TEXT : undefined;
}

/**
 * `text` in at most `max` characters, plus an ellipsis when it was cut. The cut falls between words unless that would
 * throw away more than a third of the room (one very long word, a URL), and takes the punctuation before it along.
 * Only the start of `text` is touched, however long it is.
 */
export function clipToWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = Math.max(1, max);
  const space = text.lastIndexOf(' ', room);
  // Whole code points, so the cut never splits an emoji in two. `room` of them fit in twice as many UTF-16 units.
  const cut = space >= room * (2 / 3) ? text.slice(0, space) : [...text.slice(0, room * 2)].slice(0, room).join('');
  return `${cut.replace(/[\s,;:.!?\-–—(]+$/, '')}…`;
}

/** Text an attachment leaves in a message in place of itself: `[image: name]` and a paste's `[pasted #1 · 40 lines]`. */
const PLACEHOLDERS = /\[(image)(?:: [^\]\n]*)?\]|\[pasted #\d+ · \d+ lines?\]/g;

/** An attachment named for what it is. Taking the placeholder out leaves a hole: "What is in and in that explains". */
const namePlaceholders = (text: string) =>
  text.replace(PLACEHOLDERS, (_, image?: string) => (image ? 'an image' : 'pasted text'));

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

/** The blocks quail puts in front of what the owner typed (stripContext removes each when it is whole). */
const LEADING_BLOCK =
  /^<(?:conversation_summary|project_files|context|web_results|git_status|api_reference|hook_context)[\s>]/;

/**
 * What the owner typed at the start of a message, given its first DESCRIPTION_READ_CHARS. When the message was `cut`
 * there, a block quail added may have lost its closing tag, and stripContext leaves such a block in. One after the
 * words (attached files, a reminder) is dropped from where it opens. One in front of them hides the words, so
 * there is nothing to show.
 */
function typedStart(head: string, cut: boolean): string {
  const typed = stripContext(head);
  if (!cut) return typed;
  if (LEADING_BLOCK.test(typed)) return '';
  const added = typed.search(/\n\n<(?:reminder|attached_files)>/);
  return added < 0 ? typed : typed.slice(0, added);
}

/**
 * The description for a first message, on one line. When the title is the start of that message (it is, until the
 * owner renames the conversation), the description is what follows the title, from the start of the word or the
 * attachment the title was cut in, behind an ellipsis. Under any other title it is the start of the message.
 */
function afterTitle(typed: string, title: string | null | undefined): string | undefined {
  const start = oneLine(title ?? '').replace(/…$/, '');
  if (!start || !typed.toLowerCase().startsWith(start.toLowerCase())) {
    return unlessTitle(clipToWords(namePlaceholders(typed), DESCRIPTION_CHARS), title);
  }
  const { from, after } = cutAt(typed, start.length);
  // Only an attachment or a question mark after the title says nothing more about the conversation.
  if (!hasWords(typed.slice(after).replace(PLACEHOLDERS, ' '))) return undefined;
  return `… ${clipToWords(namePlaceholders(typed.slice(from).trim()), DESCRIPTION_CHARS)}`;
}

/**
 * Where a title that stops at `at` leaves off in the message: `from` is where the description starts, moved back to
 * the start of the attachment placeholder or the word the title was cut in, and `after` is where the text the title
 * has none of begins (past that placeholder).
 */
function cutAt(text: string, at: number): { from: number; after: number } {
  for (const m of text.matchAll(PLACEHOLDERS)) {
    if (m.index < at && at < m.index + m[0].length) return { from: m.index, after: m.index + m[0].length };
  }
  const inWord = at < text.length && /\S/.test(text[at]) && /\S/.test(text[at - 1] ?? ' ');
  return { from: inWord ? text.lastIndexOf(' ', at) + 1 : at, after: at };
}

/** A sentence shorter than this ("Done.", "Fixed it.") describes nothing, so the next one is taken with it. */
const SENTENCE_MIN_CHARS = 20;

/** Words whose full stop does not end a sentence, with any case: titles, and the abbreviations a place or a list has. */
const ABBREVIATIONS = new Set([
  'dr',
  'mr',
  'mrs',
  'ms',
  'prof',
  'st',
  'mt',
  'vs',
  'no',
  'inc',
  'ltd',
  'jr',
  'sr',
  'fig',
]);

/**
 * The text up to its first sentence end: a full stop, question mark or exclamation mark (and any closing quote or
 * bracket) followed by a space and a capital, a digit or an opening quote, or by the end. A dot inside `v2.1`,
 * `3.50` or `quail.db` has no space after it, and `e.g. this` no capital, so neither ends the sentence. Nor does
 * the stop of an initial or a known abbreviation ("U.S. Senate", "Dr. Okafor"), or one that would leave fewer than
 * SENTENCE_MIN_CHARS.
 */
function firstSentence(text: string): string {
  for (const m of text.matchAll(/[.!?]["'”’)\]]*(?=\s+[\p{Lu}\p{N}"'“‘([]|$)/gu)) {
    const end = m.index + m[0].length;
    if (end >= text.length) break;
    if (end < SENTENCE_MIN_CHARS) continue;
    const word = text.slice(0, m.index).match(/[\p{L}]+$/u)?.[0] ?? '';
    const abbreviated = text[m.index] === '.' && (word.length === 1 || ABBREVIATIONS.has(word.toLowerCase()));
    if (!abbreviated) return text.slice(0, end);
  }
  return text;
}

/** The description, unless it says no more than the title does. */
function unlessTitle(description: string, title: string | null | undefined): string | undefined {
  const plain = (text: string) => oneLine(text).replace(/…$/, '').toLowerCase();
  const said = plain(description);
  if (!said) return undefined;
  return title && plain(namePlaceholders(title)).startsWith(said) ? undefined : description;
}

/** How much of a message Quick inspect shows: enough to recognise it, not a pasted file. */
export const INSPECT_CHARS = 600;

/** A saved conversation at a glance: how much there is to read, and where it starts and where it stands. */
export interface ConversationGlance {
  /** The messages a reader sees: what the owner typed and what the model answered, not tool results or quail's own notes. */
  messages: number;
  /** The first message the owner typed, cut to INSPECT_CHARS and without what was piped in with it. */
  first?: string;
  /** The last of those messages, cut the same way: usually the model's final answer. */
  last?: { role: 'user' | 'assistant'; text: string };
}

/**
 * What Quick inspect shows of a conversation's messages, without sending the conversation itself. `messages` must be
 * a list: a caller that read it from storage checks that first.
 */
export function inspectConversation(messages: (SavedMessage & { role: string })[]): ConversationGlance {
  const read: { role: 'user' | 'assistant'; text: string }[] = [];
  for (const m of messages) {
    // A damaged row can hold a message with no text; it is passed over, as describeSessions passes it over.
    if (typeof m?.content !== 'string') continue;
    if (m.role === 'user' && !isHarnessMessage(m)) {
      const { owned, input } = typedAndPiped(m, stripContext(m.content));
      const text = owned.trim() || (input && PIPED_TEXT);
      if (text) read.push({ role: 'user', text });
    } else if (m.role === 'assistant') {
      const said = replyShown(m.content).text.trim();
      if (said) read.push({ role: 'assistant', text: said });
    }
  }
  const first = read.find((m) => m.role === 'user');
  const last = read.at(-1);
  return {
    messages: read.length,
    ...(first ? { first: clipToWords(first.text, INSPECT_CHARS) } : {}),
    ...(last ? { last: { role: last.role, text: clipToWords(last.text, INSPECT_CHARS) } } : {}),
  };
}
