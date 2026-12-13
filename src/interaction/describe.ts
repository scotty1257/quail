import { isHarnessMessage, stripContext } from './strip';

/** About how long a conversation's description is, in characters: one line of a list on a wide screen. */
export const DESCRIPTION_CHARS = 120;

/** What a description is picked from: all of it already stored, none of it asked of a model. */
export interface DescriptionSource {
  /** The conversation's title: a description that only repeats it is left out. */
  title?: string | null;
  /** The saved episode's summary (src/memory/episodes.ts), when memory capture wrote one. */
  summary?: string | null;
  /**
   * The contents of the conversation's user-role messages, in order. It is iterated only when there is no summary,
   * and no further than the first message with words the owner typed, so a caller can read them one at a time.
   */
  userMessages?: Iterable<string>;
}

/**
 * One sentence about a saved conversation, for the lists that show them: the first sentence of its episode summary,
 * or else the start of the first message the owner typed (not one quail sent in their role), on one line of about
 * DESCRIPTION_CHARS characters cut on a word boundary. Undefined when there is nothing to say that the title does
 * not: a title is the first 70 characters of that same first message, so a short question would be shown twice.
 */
export function describeConversation(source: DescriptionSource): string | undefined {
  const summary = oneLine(source.summary ?? '');
  if (summary) return unlessTitle(clipToWords(firstSentence(summary), DESCRIPTION_CHARS), source.title);
  for (const content of source.userMessages ?? []) {
    if (isHarnessMessage(content)) continue;
    const typed = oneLine(withoutPlaceholders(stripContext(content)));
    if (typed) return unlessTitle(clipToWords(typed, DESCRIPTION_CHARS), source.title);
  }
  return undefined;
}

/**
 * `text` in at most `max` characters, plus an ellipsis when it was cut. The cut falls between words unless that would
 * throw away more than a third of the room (one very long word, a URL), and takes the punctuation before it along.
 */
export function clipToWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = Math.max(1, max);
  const space = text.lastIndexOf(' ', room);
  // Whole code points, so the cut never splits an emoji in two.
  const cut = space >= room * (2 / 3) ? text.slice(0, space) : [...text].slice(0, room).join('');
  return `${cut.replace(/[\s,;:.!?\-–—(]+$/, '')}…`;
}

/** Text an attachment leaves in a message in place of itself: `[image: name]` and a paste's `[pasted #1 · 40 lines]`. */
const PLACEHOLDERS = /\[image(?:: [^\]\n]*)?\]|\[pasted #\d+ · \d+ lines?\]/g;

const withoutPlaceholders = (text: string) => text.replace(PLACEHOLDERS, ' ');

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * The text up to its first sentence end: a full stop, question mark or exclamation mark (and any closing quote or
 * bracket) followed by a space and a capital, a digit or an opening quote, or by the end. A dot inside `v2.1`,
 * `3.50` or `quail.db` has no space after it, and `e.g. this` no capital, so neither ends the sentence.
 */
function firstSentence(text: string): string {
  return text.match(/^.*?[.!?]["'”’)\]]*(?=\s+[\p{Lu}\p{N}"'“‘([]|$)/u)?.[0] ?? text;
}

/** The description, unless it says no more than the title does. */
function unlessTitle(description: string, title: string | null | undefined): string | undefined {
  const plain = (text: string) => oneLine(withoutPlaceholders(text)).replace(/…$/, '').toLowerCase();
  const said = plain(description);
  if (!said) return undefined;
  return title && plain(title).startsWith(said) ? undefined : description;
}

/** How much of a message Quick inspect shows: enough to recognise it, not a pasted file. */
export const INSPECT_CHARS = 600;

/** A saved conversation at a glance: how much there is to read, and where it starts and where it stands. */
export interface ConversationGlance {
  /** The messages a reader sees: what the owner typed and what the model answered, not tool results or quail's own notes. */
  messages: number;
  /** The first message the owner typed, cut to INSPECT_CHARS. */
  first?: string;
  /** The last of those messages, cut the same way: usually the model's final answer. */
  last?: { role: 'user' | 'assistant'; text: string };
}

/** What Quick inspect shows of a conversation's messages, without sending the conversation itself. */
export function inspectConversation(messages: { role: string; content: string }[]): ConversationGlance {
  const read: { role: 'user' | 'assistant'; text: string }[] = [];
  for (const m of messages) {
    if (m.role === 'user' && !isHarnessMessage(m.content)) {
      const typed = stripContext(m.content).trim();
      if (typed) read.push({ role: 'user', text: typed });
    } else if (m.role === 'assistant' && m.content.trim()) read.push({ role: 'assistant', text: m.content.trim() });
  }
  const first = read.find((m) => m.role === 'user');
  const last = read.at(-1);
  return {
    messages: read.length,
    ...(first ? { first: clipToWords(first.text, INSPECT_CHARS) } : {}),
    ...(last ? { last: { role: last.role, text: clipToWords(last.text, INSPECT_CHARS) } } : {}),
  };
}
