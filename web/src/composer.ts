import { descriptorFor } from '../../src/interaction/commands';
import { routeInput } from '../../src/interaction/input';
import { isQuoted } from '../../src/util/mdtext';
import type { Connection } from './connection';
import { changesDefaults, forgetModels } from './modelpicker';
import type { BrowseStep } from './senthistory';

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
  /** An Enter waits for pictures: Escape stops it. */
  waiting?: boolean;
  /** Shift+Tab has somewhere to go: the mode has a next approval step and no approval waits (approvalmode.ts). */
  cycle?: boolean;
  /** The caret is inside an open ``` block (codefence.ts insideFence): Enter adds a line, Tab indents. */
  inFence?: boolean;
  /** Escape was pressed in the block: Tab leaves the box as usual until the next key. */
  tabLeaves?: boolean;
  /** What the menu's highlighted row stands for is typed already, so picking it would change nothing (changesNothing). */
  complete?: boolean;
  /** Messages wait in the queue: while a turn runs, Up in an empty box takes the last one back. */
  queued?: boolean;
  /** A message is on its way, and nothing on the page shows it yet (ComposerSnapshot.sending). */
  sending?: boolean;
  /** Messages were sent in this conversation, which Up in an empty box goes back through (senthistory.ts). */
  history?: boolean;
  /** The box holds one of them just as it was filled in, the caret after it: Up and Down go on from it. */
  browsing?: boolean;
}

export type ComposerAction =
  /** The browser's: a letter, a line from an input method. */
  | { type: 'none' }
  /** Nothing, and not the browser's either: Enter in a blank box, where it would add a line. */
  | { type: 'ignore' }
  | { type: 'send' }
  | { type: 'queue' }
  | { type: 'newline' }
  | { type: 'recall' }
  /** The box shows an older message that was sent, or a newer one. */
  | { type: BrowseStep }
  | { type: 'openCommands' }
  | { type: 'pick' }
  | { type: 'closeMenu' }
  | { type: 'stopSending' }
  | { type: 'cycleMode' }
  | { type: 'indent' }
  | { type: 'outdent' };

/**
 * What a key does in the composer, as the terminal does it: Enter sends (or queues while a turn runs) and does nothing
 * in a blank box (the second Enter of a double press would leave a blank line there), Shift+Enter is a new line, Enter
 * while an input method is composing belongs to the input method, `/` on an empty line opens the command list,
 * Shift+Tab (with no menu open) moves to the next approval mode, and Up in an empty box brings back a message
 * (arrowKey). Inside an open ``` block Enter adds a line (busy or not) and Tab and Shift+Tab indent and outdent, as an
 * editor's would, until Escape lets Tab leave the box; an open menu and an input method still come first. Command+Enter
 * (Control+Enter) sends from anywhere, so a block left open can still be sent from the keyboard. Enter on a menu picks
 * its highlighted row, or sends when that is typed in full. Pure, so the tests call it without a browser.
 */
export function composerKey(
  e: { key: string; shiftKey: boolean; composing: boolean; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean },
  state: ComposerState,
): ComposerAction {
  if (e.composing || state.held) return { type: 'none' };
  if (state.menu !== 'none') {
    if (e.key === 'Escape') return { type: 'closeMenu' };
    // Picking what is typed in full would only close the menu, and Enter would be needed twice.
    if ((e.key === 'Enter' && !e.shiftKey && !state.complete) || e.key === 'Tab') return { type: 'pick' };
  }
  if (e.key === 'Escape' && state.waiting) return { type: 'stopSending' };
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    if (state.text.trim() === '') return { type: 'ignore' };
    return { type: state.busy ? 'queue' : 'send' };
  }
  if (state.inFence) {
    if (e.key === 'Enter') return { type: 'newline' };
    if (e.key === 'Tab') {
      if (state.tabLeaves) return { type: 'none' };
      return { type: e.shiftKey ? 'outdent' : 'indent' };
    }
  }
  if (e.key === 'Tab' && e.shiftKey && state.menu === 'none' && state.cycle) return { type: 'cycleMode' };
  if (e.key === 'Enter') {
    if (e.shiftKey) return { type: 'newline' };
    if (state.text.trim() === '') return { type: 'ignore' };
    return { type: state.busy ? 'queue' : 'send' };
  }
  if (e.key === '/' && state.text === '') return { type: 'openCommands' };
  // With a modifier an arrow is another shortcut's: ⌥⌘↑ is the app's Previous Conversation.
  const plain = !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && plain && state.menu === 'none') return arrowKey(e.key, state);
  return { type: 'none' };
}

/**
 * What Up and Down do, with no menu open and no other key held. In an empty box Up takes back the last queued message
 * while a turn runs, or fills in the last one sent. In a message as it was filled in, both are for the ones sent, and
 * Up at the oldest does nothing rather than move the caret. In any other text they are the browser's.
 *
 * Right after Enter the page does not know yet whether the message waits. While a turn runs Up asks for it back all the
 * same, as the engine reads the two in their order; while none does, Up waits for it, or it would fill in the message
 * before it.
 */
function arrowKey(key: 'ArrowUp' | 'ArrowDown', state: ComposerState): ComposerAction {
  if (state.browsing) return { type: key === 'ArrowUp' ? 'older' : 'newer' };
  if (key === 'ArrowDown' || state.text !== '') return { type: 'none' };
  if (state.busy && (state.queued || state.sending)) return { type: 'recall' };
  return { type: state.history && !state.sending ? 'older' : 'none' };
}

/** Keys that only modify another: pressing Shift for Shift+Tab must not undo an Escape that freed Tab. */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

/**
 * Whether Tab leaves the box after this key (ComposerState.tabLeaves), given whether it did before: Escape in an open
 * block with no menu open frees Tab to move the focus as usual, and any key but Tab or a modifier traps it again. An
 * Escape that closes a menu only closes the menu, and the keys of an input method's composition (its Escape cancels
 * the composition) change nothing. The composer also traps Tab again when the box loses the focus.
 */
export function tabLeavesAfter(
  key: string,
  o: { inFence: boolean; menuOpen: boolean; composing: boolean },
  was: boolean,
): boolean {
  if (o.composing) return was;
  if (key === 'Escape') return o.inFence && !o.menuOpen;
  if (key === 'Tab' || MODIFIER_KEYS.has(key)) return was;
  return false;
}

/**
 * A command the slash menu can offer. A built-in has no `source`; the user's own (a skill, a custom command, an MCP
 * prompt, from command.list's `own`) say which they are, so the menu heads them apart, and have no aliases.
 */
export interface CommandEntry {
  name: string;
  aliases: string[];
  help: string;
  source?: 'skill' | 'command' | 'mcp';
  /** One of the user's own that waits for words after its name (OwnCommand.needsWords). */
  needsWords?: boolean;
}

/** The commands whose name or an alias starts with what was typed, in list order; nothing unless it starts with `/`. */
export function commandMatches(list: CommandEntry[], typed: string): CommandEntry[] {
  if (!typed.startsWith('/')) return [];
  const word = typed.split(/\s/)[0].toLowerCase();
  return list.filter((c) => [c.name, ...c.aliases].some((n) => n.toLowerCase().startsWith(word)));
}

/**
 * The @ mention the caret is in: where it starts and what has been typed after the @. Undefined when the caret is not
 * in one; an @ inside a word (an email address) is not a mention, and nor is one on a quote line, which the engine
 * doesn't read.
 */
export function mentionAt(text: string, caret: number): { start: number; prefix: string } | undefined {
  const before = text.slice(0, caret);
  const match = /(^|[ \t\n\r\f\v])@((?:\\ |[^ \t\n\r\f\v@])*)$/.exec(before);
  if (!match || isQuoted(text, caret)) return undefined;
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
 * For a picture in the composer's box that has no action (the mode icon, the context ring), as its onClick: keeps the
 * press from Astryx's box, which focuses the message box on any press that is not on a control and so raised a
 * phone's keyboard over the tooltip the tap opens. It runs as the click bubbles, after the tooltip has heard the tap.
 */
export function keepPressOffTheBox(e: { stopPropagation: () => void }): void {
  e.stopPropagation();
}

/** The attribute markKeyboardFocus sets on the message box while the keyboard put the focus there. */
export const KEYBOARD_FOCUS = 'data-keyboard-focus';

/**
 * Marks `field` (KEYBOARD_FOCUS) while it has a focus Tab or Shift+Tab gave it, so the stylesheet edges the box in the
 * accent then and only then. A textarea matches :focus-visible on any focus, and the page opens with the box focused,
 * so that ringed the composer on every open, click and tap. The mark goes with the focus or at the next press of a
 * pointer, which is the owner reaching for the mouse or the screen. Returns a function that stops watching.
 */
export function markKeyboardFocus(field: HTMLElement): () => void {
  const doc = field.ownerDocument;
  // Whether the last key or press was Tab: the focus a Tab gives comes in its keydown's default action.
  let tabbed = false;
  const onKey = (e: KeyboardEvent) => {
    tabbed = e.key === 'Tab';
  };
  const onPress = () => {
    tabbed = false;
    field.removeAttribute(KEYBOARD_FOCUS);
  };
  const onFocus = () => {
    if (tabbed) field.setAttribute(KEYBOARD_FOCUS, '');
  };
  const onBlur = () => field.removeAttribute(KEYBOARD_FOCUS);
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('pointerdown', onPress, true);
  field.addEventListener('focus', onFocus);
  field.addEventListener('blur', onBlur);
  return () => {
    doc.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('pointerdown', onPress, true);
    field.removeEventListener('focus', onFocus);
    field.removeEventListener('blur', onBlur);
    field.removeAttribute(KEYBOARD_FOCUS);
  };
}

/**
 * The composer's hint. Idle, it names Quail and nothing else: the keys that open a menu are caps at the field's end
 * (composerHints). While a turn runs, the hint says a message will wait its turn, and while an approval waits it
 * points at the card, since the turn waits on the owner, not on Quail. While home holds the box it says why nothing
 * can be typed. Folded to one line for a phone's keyboard (keyboardFold), each is a few words that fit it
 * (FOLDED_PLACEHOLDER_ROOM), since the line would cut the longer ones mid-sentence.
 */
export function composerPlaceholder(o: {
  busy: boolean;
  held?: boolean;
  approvalWaiting?: boolean;
  folded?: boolean;
}): string {
  if (o.held) return 'Opening the conversation…';
  if (o.approvalWaiting) {
    return o.folded ? 'Answer the card' : 'Answer the card above, or type to queue a message';
  }
  if (o.busy) return o.folded ? 'Quail is working' : 'Quail is working. Type to queue a message';
  return 'Message Quail';
}

/**
 * The characters of a sentence the folded composer's one line holds on a 375px phone, between the plus and the meter,
 * the mic and Send: about 143px, measured in the page with the field at a finger's 19px, where "Answer the card." took
 * 142px and "Answer the card above." 198.
 */
export const FOLDED_PLACEHOLDER_ROOM = 17;

/** A key that opens a menu in the composer, drawn as a cap beside what it opens. */
export interface ComposerHint {
  key: '/' | '@';
  label: string;
}

/**
 * The key caps at the field's end: `/` for commands, and `@` for files where there is a conversation's folder to
 * complete paths in (not on the home page, before a conversation exists). They show only while the field is empty
 * and idle: typed words would run into them, and while a turn runs, an approval waits or home holds the field, the
 * placeholder has something else to say.
 */
export function composerHints(o: {
  busy: boolean;
  files: boolean;
  text: string;
  held?: boolean;
  approvalWaiting?: boolean;
}): ComposerHint[] {
  if (o.text !== '' || o.busy || o.held || o.approvalWaiting) return [];
  const commands: ComposerHint = { key: '/', label: 'commands' };
  return o.files ? [commands, { key: '@', label: 'files' }] : [commands];
}

/**
 * The caps as the sentence a screen reader hears for the field ("Type / for commands or @ for files."), since the
 * caps themselves are hidden from it: read as drawn they would be a bare slash and at sign. Empty without caps.
 */
export function hintsDescription(hints: readonly ComposerHint[]): string {
  if (hints.length === 0) return '';
  return `Type ${hints.map((h) => `${h.key} for ${h.label}`).join(' or ')}.`;
}

/** Why `!cmd` doesn't run in the page; the composer shows it and keeps the line (docs/web/browser-contract.md). */
export const BANG_REFUSAL =
  'Running a shell command with ! works in the terminal, not in the browser. Your text is still in the box. Ask Quail to run it instead, and you will get to approve it.';

/** How many commands this page has sent to each conversation that have yet to reply. */
const running = new Map<string, number>();

/**
 * Whether a command sent from this page is still running in the conversation. One that asks replies only once it is
 * answered, so a question that comes meanwhile is the one the owner asked for here, not another device's.
 */
export const commandRunning = (sessionId: string): boolean => (running.get(sessionId) ?? 0) > 0;

/**
 * `reply`, with the command it answers counted as running until it comes. The same promise, not one that follows it: a
 * command and a message that fail together come back to New's box in the order they fail in.
 */
function whileRunning<T>(sessionId: string, reply: Promise<T>): Promise<T> {
  running.set(sessionId, (running.get(sessionId) ?? 0) + 1);
  const done = () => {
    const left = (running.get(sessionId) ?? 1) - 1;
    if (left > 0) running.set(sessionId, left);
    else running.delete(sessionId);
  };
  reply.then(done, done);
  return reply;
}

/**
 * Whether a line runs one of quail's own commands (/model), which take no images: what is attached stays in the box for
 * the next message. A custom command, a skill or an MCP prompt starts a turn, and the images go with it.
 */
export function takesNoImages(line: string): boolean {
  return routeInput(line).kind === 'slash' && descriptorFor(line.trim().split(/\s/)[0]) !== undefined;
}

/**
 * Sends a line to a conversation as the terminal reads it (routeInput): a command runs as a command, a path or `//`
 * line is a message like any other, and either goes with its images (see takesNoImages). A message always asks to
 * be queued behind a running turn: the page may not have heard yet that one started (its own last message's, a moment
 * ago), and would be refused. `!cmd` is refused: the engine has no way to run an owner's shell line, and sending it to the model
 * as text would pass it off as a message; the error keeps the text in the box. The home page's first line goes through
 * here too, so both split a line the same way.
 */
export function sendLine(
  connection: Pick<Connection, 'request'>,
  sessionId: string,
  line: string,
  o: { images?: string[] } = {},
): Promise<Record<string, unknown>> {
  const route = routeInput(line);
  const images = o.images?.length ? { images: o.images } : {};
  if (route.kind === 'shell') return Promise.reject(new Error(BANG_REFUSAL));
  if (route.kind === 'slash') {
    // /model save moves a mode's default, so the list home remembers (with each mode's default) is read again.
    if (changesDefaults(line)) forgetModels();
    return whileRunning(sessionId, connection.request('command.invoke', { sessionId, line, ...images }));
  }
  return connection.request('turn.submit', { sessionId, text: line, ...images, queue: true });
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
 * The `queue.recall` params for the queued message the owner pressed, to edit or to drop: its place, the words shown
 * there and its id, when the engine gave one. The queue moves as turns start, so the engine takes that message where it
 * went, or none once it has gone to quail; never the one that happens to be at that place now. Undefined for a place
 * the page shows no message at: a place without words would name no message, and the engine refuses it.
 */
export function queuedRecall(
  sessionId: string,
  queue: readonly string[],
  index: number,
  ids: readonly string[] = [],
): { sessionId: string; index: number; text: string; id?: string } | undefined {
  const text = queue[index];
  if (!Number.isInteger(index) || index < 0 || text === undefined) return undefined;
  const id = ids[index];
  return { sessionId, index, text, ...(id === undefined ? {} : { id }) };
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
