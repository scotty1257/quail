import type { Connection } from './connection';
import { changesDefaults, forgetModels } from './modelpicker';
import { rememberSent } from './sent';

/** What the composer knows when a key goes down. */
export interface ComposerState {
  text: string;
  /** A turn is running: Enter queues instead of sending. */
  busy: boolean;
  /** The open menu: the slash commands, the @ file paths, or none. */
  menu: 'none' | 'commands' | 'files';
  /**
   * Home is opening a conversation with the last line sent. No key acts until it opens: a second Enter would start a
   * second conversation, and text typed now would vanish with home, so the box is read-only and keeps what it has.
   */
  held?: boolean;
}

export type ComposerAction =
  | { type: 'none' }
  | { type: 'send' }
  | { type: 'queue' }
  | { type: 'newline' }
  | { type: 'recall' }
  | { type: 'openCommands' }
  | { type: 'pick' }
  | { type: 'closeMenu' };

/**
 * What a key does in the composer, as the terminal does it: Enter sends (or queues while a turn runs), Shift+Enter is
 * a new line, Enter while an input method is composing belongs to the input method, `/` on an empty line opens the
 * command list, and Up on an empty line while a turn runs brings back the last queued message. Pure, so the tests
 * call it without a browser.
 */
export function composerKey(
  e: { key: string; shiftKey: boolean; composing: boolean },
  state: ComposerState,
): ComposerAction {
  if (e.composing || state.held) return { type: 'none' };
  if (state.menu !== 'none') {
    if (e.key === 'Escape') return { type: 'closeMenu' };
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') return { type: 'pick' };
  }
  if (e.key === 'Enter') {
    if (e.shiftKey) return { type: 'newline' };
    if (state.text.trim() === '') return { type: 'none' };
    return { type: state.busy ? 'queue' : 'send' };
  }
  if (e.key === '/' && state.text === '') return { type: 'openCommands' };
  if (e.key === 'ArrowUp' && state.text === '' && state.busy) return { type: 'recall' };
  return { type: 'none' };
}

export interface CommandEntry {
  name: string;
  aliases: string[];
  help: string;
}

/** The commands whose name or an alias starts with what was typed, in list order; nothing unless it starts with `/`. */
export function commandMatches(list: CommandEntry[], typed: string): CommandEntry[] {
  if (!typed.startsWith('/')) return [];
  const word = typed.split(/\s/)[0].toLowerCase();
  return list.filter((c) => [c.name, ...c.aliases].some((n) => n.toLowerCase().startsWith(word)));
}

/**
 * The @ mention the caret is in: where it starts and what has been typed after the @. Undefined when the caret is not
 * in one; an @ inside a word (an email address) is not a mention.
 */
export function mentionAt(text: string, caret: number): { start: number; prefix: string } | undefined {
  const before = text.slice(0, caret);
  const match = /(^|[ \t\n\r\f\v])@((?:\\ |[^ \t\n\r\f\v@])*)$/.exec(before);
  if (!match) return undefined;
  return { start: before.length - match[2].length - 1, prefix: match[2].replace(/\\ /g, ' ') };
}

/**
 * A completed path as the message box gets it: spaces escaped, as the engine reads a mention (and as the terminal's
 * completer writes one), and a space after a file so typing goes on. A folder stays open for the next part.
 */
export function mentionText(path: string): string {
  return `@${path.replace(/ /g, '\\ ')}${path.endsWith('/') ? '' : ' '}`;
}

/**
 * The message after a path is picked for the @ mention at `start`: only the mention (from its @ to the caret) is
 * replaced, the words after the caret stay, and the caret lands after the path. When the text already goes on with a
 * space, that space serves as the one mentionText would add.
 */
export function completeMention(
  text: string,
  mention: { start: number },
  caret: number,
  path: string,
): { value: string; caret: number } {
  const tail = text.slice(caret);
  const inserted = mentionText(path);
  const joined = /^\s/.test(tail) && inserted.endsWith(' ') ? inserted.slice(0, -1) : inserted;
  const head = text.slice(0, mention.start) + joined;
  return { value: head + tail, caret: head.length + (joined === inserted ? 0 : 1) };
}

/**
 * For a menu's onMouseDown: stops the press from moving focus off the message box. Without it, choosing a row blurs
 * the textarea, which on a phone hides the keyboard and shows it again when the click refocuses the box. The click
 * still happens, and the arrow keys never left the box.
 */
export function holdFocus(e: { preventDefault: () => void }): void {
  e.preventDefault();
}

/**
 * The composer's hint. `@` completes paths in a conversation's folder, so it is offered only where there is one (not
 * on the home page, before a conversation exists); while a turn runs, the hint says a message will wait its turn,
 * and while an approval waits it points at the card, since the turn waits on the owner, not on Quail. While home
 * holds the box it says why nothing can be typed.
 */
export function composerPlaceholder(o: {
  busy: boolean;
  files: boolean;
  held?: boolean;
  approvalWaiting?: boolean;
}): string {
  if (o.held) return 'Opening the conversation…';
  if (o.approvalWaiting) return 'Answer the card above, or type to queue a message.';
  if (o.busy) return 'Quail is working. Type to queue a message';
  return o.files ? 'Message Quail, / for commands, @ for files' : 'Message Quail, / for commands';
}

/**
 * Sends a line to a conversation as the terminal reads it: a line that starts with `/` runs as a command, anything
 * else is a message for the model, with its images and, while a turn runs, the flag that queues it. The home page's
 * first line goes through here too, so both split a line the same way.
 */
export function sendLine(
  connection: Pick<Connection, 'request'>,
  sessionId: string,
  line: string,
  o: { images?: string[]; queue?: boolean } = {},
): Promise<Record<string, unknown>> {
  if (line.startsWith('/')) {
    // /model save moves a mode's default, so the list home remembers (with each mode's default) is read again.
    if (changesDefaults(line)) forgetModels();
    return connection.request('command.invoke', { sessionId, line });
  }
  return connection.request('turn.submit', {
    sessionId,
    text: line,
    ...(o.images?.length ? { images: o.images } : {}),
    ...(o.queue ? { queue: true } : {}),
  });
}

/** Where the composer sends: its conversation, or the page's own `onSend` when there is none yet. */
export interface ComposerTarget {
  connection: Pick<Connection, 'request'>;
  sessionId?: string;
  /** Takes the line in place of the conversation's request: the home page opens a conversation with it. */
  onSend?: (text: string, images: string[]) => Promise<void>;
}

/**
 * Sends what the owner typed: to `onSend` when the page gave one, else to the conversation (sendLine). The composer
 * has already cleared its box, so a failure hands the text, the images and the reason to `failed`, which puts them
 * back and shows why; the owner never loses what they wrote or attached. With neither a conversation nor `onSend`
 * that is a failure too. Resolves with the engine's reply to a conversation's request (a `turn.submit` names the
 * turn it started, or says the message was queued), and undefined otherwise.
 */
export async function submitLine(
  target: ComposerTarget,
  line: string,
  o: { images: string[]; queue: boolean },
  failed: (back: { text: string; images: string[] }, message: string) => void,
): Promise<Record<string, unknown> | undefined> {
  try {
    if (target.onSend) return void (await target.onSend(line, o.images));
    if (target.sessionId) return await sendLine(target.connection, target.sessionId, line, o);
    throw new Error('There is no conversation to send this to. Start one from New.');
  } catch (e) {
    failed({ text: line, images: o.images }, (e as Error).message);
    return undefined;
  }
}

/**
 * Sends a line as submitLine does, and keeps a message's images beside its conversation (sent.ts) so the transcript
 * can show them under it: remembered before the request, so they are known when the message shows; bound to the
 * turn the reply names, or noted as queued; and let go when the send fails, since they are back in the box. A
 * command takes no images, and before a conversation exists the page's `onSend` does the sending.
 */
export async function deliverLine(
  target: ComposerTarget,
  line: string,
  o: { images: string[]; queue: boolean },
  failed: (back: { text: string; images: string[] }, message: string) => void,
): Promise<void> {
  const { sessionId } = target;
  const remembers = sessionId && !target.onSend && o.images.length > 0 && !line.startsWith('/');
  const remembered = remembers ? rememberSent(sessionId, line, o.images) : undefined;
  const reply = await submitLine(target, line, o, (back, message) => {
    remembered?.failed();
    failed(back, message);
  });
  if (reply) remembered?.answered(reply);
}

/**
 * The message a `queue.recall` reply hands back to the composer: its words and the images that went with it, or
 * undefined when nothing was queued. An image that is not a string is left out.
 */
export function recalledFrom(
  reply: Record<string, unknown> | undefined,
): { text: string; images: string[] } | undefined {
  if (typeof reply?.text !== 'string') return undefined;
  const images = Array.isArray(reply.images) ? reply.images.filter((i): i is string => typeof i === 'string') : [];
  return { text: reply.text, images };
}

/**
 * The `queue.recall` params for the queued message the owner pressed, to edit or to drop: its place and the words
 * shown there. The queue moves as turns start, so the engine takes that message where it went, or none once it has
 * gone to quail; never the one that happens to be at that place now. Undefined for a place the page shows no message
 * at: a place without words would name no message, and the engine refuses it.
 */
export function queuedRecall(
  sessionId: string,
  queue: readonly string[],
  index: number,
): { sessionId: string; index: number; text: string } | undefined {
  const text = queue[index];
  return Number.isInteger(index) && index >= 0 && text !== undefined ? { sessionId, index, text } : undefined;
}

/**
 * The box after dictated words land at the caret (or replace the selection), with a space on either side where they
 * would otherwise run into a word, and where the caret goes: just after them, ready for editing.
 */
export function insertSpoken(
  value: string,
  selection: { start: number; end: number },
  words: string,
): { value: string; caret: number } {
  const spoken = words.trim();
  if (!spoken) return { value, caret: selection.end };
  const before = value.slice(0, selection.start);
  const after = value.slice(selection.end);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && !/^\s/.test(after) ? ' ' : '';
  const inserted = `${lead}${spoken}${trail}`;
  return { value: before + inserted + after, caret: before.length + lead.length + spoken.length };
}

/**
 * What a key does while the mic button records: Enter stops and writes the words into the box, Escape throws the
 * recording away. Nothing while the words are being written down, or with no recording.
 */
export function dictationKey(
  e: { key: string; shiftKey: boolean; composing: boolean },
  phase: 'idle' | 'starting' | 'recording' | 'transcribing',
): 'stop' | 'cancel' | undefined {
  if (e.composing || (phase !== 'recording' && phase !== 'starting')) return undefined;
  if (e.key === 'Escape') return 'cancel';
  if (e.key === 'Enter' && !e.shiftKey && phase === 'recording') return 'stop';
  return undefined;
}
