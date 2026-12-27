import { isImeKeyEvent } from '@astryxdesign/core/utils';
import type { Block } from '../../src/interaction/blocks';
import { clipToWords } from '../../src/interaction/describe';
import { routeInput } from '../../src/interaction/input';
import { asideIds } from './activity';
import { type KeptEdit, type Late, mergeLate, type Unsent } from './unsent';

/** What the buttons under a message can do to the conversation, as session.revise names it. */
export type Revision = 'edit' | 'retry' | 'delete';

/** What a button under a message does: a revision, or Fork, which leaves the conversation as it is and copies it. */
export type Offered = Revision | 'fork';

/**
 * A button under a message: what it does, the block it is drawn under, the message it names (its number), its name,
 * and why it is off, if it is.
 */
export interface RevisionOffer {
  action: Offered;
  id: string;
  turn: number;
  label: string;
  reason?: string;
}

/** The buttons' names, which are also their tooltips while they can be pressed. */
export const REVISION_LABELS: Record<Offered, string> = {
  edit: 'Edit message',
  retry: 'Retry',
  delete: 'Delete message',
  fork: 'Fork',
};

/** Why the buttons are off while a turn (or /compact) runs: the engine would refuse with `busy`. */
export const REVISE_WHILE_BUSY = 'Quail is working. Wait for it to finish, or stop it, then try again.';

/** Why they are off while a change this page asked for has not been answered: a second would be planned on the old. */
export const REVISE_PENDING = 'Quail is changing the conversation. Wait a moment.';

/**
 * What the inline confirmation under the owner's message asks before a delete (session.revise never asks), counting
 * what goes with it as /delete does: every numbered message after it, each with its answer.
 */
export function deleteQuestion(message: Extract<Block, { kind: 'user' }>, blocks: Block[]): string {
  const after = messagesAfter(message, blocks);
  return after ? `Delete this message, its answer and ${after}?` : 'Delete this message and its answer?';
}

/** The numbered messages after `message`, in words ("the 7 messages after it"), or undefined when it is the newest. */
function messagesAfter(message: { turn?: number }, blocks: Block[]): string | undefined {
  // The newest that has a number: a `!` run or a message a hook blocked can be the newest of all, and has none.
  const newest = blocks.findLast((b) => b.kind === 'user' && b.turn !== undefined) as { turn?: number } | undefined;
  const later = Math.max(0, (newest?.turn ?? 0) - (message.turn ?? 0));
  if (later === 0) return undefined;
  return later === 1 ? 'the message after it' : `the ${later} messages after it`;
}

/**
 * Why an edited line can't be sent, in the page's words for the terminal's editRefusal: the edit replaces a message
 * to the model, so a line the composer would run as a command or a shell command is never sent in its place.
 */
export const EDIT_NO_COMMAND =
  'An edited message is sent to the model as text, so it can’t start with / or !. Change it, or press Escape to leave the message as it was.';

/**
 * Why an edit was not sent: since Edit was pressed, the message was replaced (another client edited or deleted it,
 * and the engine replayed the conversation as new blocks) or a newer message arrived, which the edit would drop.
 */
export const EDIT_STALE = 'The conversation changed while you were editing, so nothing was changed. Press Edit again.';

/** session.revise takes text alone: the edited message keeps the images it was first sent with. */
export const EDIT_NO_IMAGES =
  'An edited message keeps the images it was sent with and can’t take new ones. Remove the attachments, or press Escape and send them in a new message.';

/** One of the owner's messages, by its block and the number the engine gave it. */
type Numbered = { id: string; turn: number };

/** The newest message the owner sent in `blocks`, when the engine has numbered it. */
function lastNumbered(blocks: Block[]): Numbered | undefined {
  const last = blocks.findLast((b) => b.kind === 'user');
  return last?.kind === 'user' && last.turn !== undefined ? { id: last.id, turn: last.turn } : undefined;
}

/**
 * The answer to the owner's message `asked`, which carries Retry and Fork: the last reply with words before the
 * owner's next message that is not an aside before a tool call (see asideIds), as statsAnswers chooses the answer
 * whose row carries the stats. An aside's row has Copy alone, so a button there would never be drawn.
 *
 * It goes by place and not by turn id: what quail said to an automatic check belongs to the answer, and a saved
 * conversation shows it as a turn of its own.
 */
function answerTo(asked: Numbered | undefined, blocks: Block[]): Block | undefined {
  if (!asked) return undefined;
  const after = blocks.slice(blocks.findIndex((b) => b.id === asked.id) + 1);
  const next = after.findIndex((b) => b.kind === 'user');
  const turn = next < 0 ? after : after.slice(0, next);
  const asides = asideIds(turn);
  return turn.findLast((b) => b.kind === 'assistant' && b.text.trim() !== '' && !asides.has(b.id));
}

/**
 * The revisions a message offers, in the order its row draws them. Under the owner's message: Edit (when its words
 * can be sent as a message: a command is shown as it was typed, and the model got what it stands for), Delete. Under
 * quail's answer to any of them: Fork, which goes on from there in a copy. Under the answer to the newest message,
 * Retry comes before it and redoes that answer; Edit is the way to change what was asked. Only when the newest turn
 * has no answer to carry it (it failed or was declined before quail said anything) is Retry under the newest message,
 * between Edit and Delete. A message gets them only once the engine has numbered it (turn.ended), as the terminal's
 * /edit and /delete count; one still running, blocked by a hook or run with `!` has none.
 *
 * While quail works, or while a change this page asked for is unanswered, the buttons stay, each off with the
 * reason, so the row does not jump about as turns start and end.
 */
export function revisionsFor(
  message: Extract<Block, { kind: 'user' | 'assistant' }>,
  blocks: Block[],
  o: { busy: boolean; pending: boolean },
): RevisionOffer[] {
  const reason = o.pending ? REVISE_PENDING : o.busy ? REVISE_WHILE_BUSY : undefined;
  const offer = (action: Offered, turn: number): RevisionOffer => ({
    action,
    id: message.id,
    turn,
    label: REVISION_LABELS[action],
    ...(reason ? { reason } : {}),
  });
  const last = lastNumbered(blocks);
  if (message.kind === 'user') {
    const turn = message.turn;
    if (turn === undefined) return [];
    const actions: Revision[] = [];
    if (message.text.trim() !== '' && routeInput(message.text).kind === 'message') actions.push('edit');
    if (last?.turn === turn && !answerTo(last, blocks)) actions.push('retry');
    actions.push('delete');
    return actions.map((action) => offer(action, turn));
  }
  const place = blocks.findIndex((b) => b.id === message.id);
  const asked = lastNumbered(blocks.slice(0, place));
  if (!asked || answerTo(asked, blocks)?.id !== message.id) return [];
  const fork = offer('fork', asked.turn);
  return asked.id === last?.id ? [offer('retry', asked.turn), fork] : [fork];
}

/**
 * What revisionsFor and deleteQuestion read of the transcript beyond the message itself, as one string: the same
 * string means every message offers what it did, so a word streamed into an answer changes no message's buttons.
 */
export function revisionAnchor(blocks: Block[]): string {
  const last = lastNumbered(blocks);
  return [last?.id, last?.turn, answerTo(last, blocks)?.id].join(' ');
}

/** The session.revise request: the message by its number, and the new text for an edit alone. */
export function reviseParams(sessionId: string, action: Revision, turn: number, text?: string) {
  return { sessionId, action, turn, ...(action === 'edit' ? { text } : {}) };
}

/** How a revision is asked for: the connection's request, narrowed to the one method. */
export type ReviseRequest = (method: 'session.revise', params: ReturnType<typeof reviseParams>) => Promise<unknown>;

/**
 * Asks the engine for a revision. Resolves with nothing when it went ahead (every attached client then gets
 * transcript.reset and the conversation that is left, so the page draws it from those frames and changes nothing
 * itself), or with the engine's refusal sentence, to show as it is.
 */
export async function submitRevision(
  request: ReviseRequest,
  params: ReturnType<typeof reviseParams>,
): Promise<string | undefined> {
  try {
    await request('session.revise', params);
    return undefined;
  } catch (e) {
    return (e as Error).message || 'Quail could not change the conversation. Try again.';
  }
}

/**
 * Fork under an answer: the command /fork, up to the message it answers. The engine then tells this page alone to
 * open the copy (surfaceAction's `conversation`). Resolves with the refusal to show, as submitRevision does.
 */
export async function submitFork(
  request: (method: 'command.invoke', params: { sessionId: string; line: string }) => Promise<unknown>,
  sessionId: string,
  turn: number,
): Promise<string | undefined> {
  try {
    await request('command.invoke', { sessionId, line: `/fork ${turn}` });
    return undefined;
  } catch (e) {
    return (e as Error).message || 'Quail could not copy the conversation. Try again.';
  }
}

/** Why the composer's line can't replace the message being edited, or undefined when it can. */
export function editRefusal(text: string, images: readonly string[]): string | undefined {
  if (routeInput(text).kind !== 'message') return EDIT_NO_COMMAND;
  if (images.length > 0) return EDIT_NO_IMAGES;
  return undefined;
}

/**
 * The line above the composer while it holds a message being edited, as the terminal titles its /edit box: how much
 * Send takes with it, counted as the Delete question counts. The page names no number (it shows none): the message
 * itself is marked instead. A message with `images` keeps them, since the engine sends the edited message with the
 * images it was first sent with. The page knows them only when it sent them itself; for a message sent from elsewhere
 * it says nothing about images rather than guess.
 */
export function editingLine(message: { turn?: number }, blocks: Block[], images = 0): string {
  const goes = messagesAfter(message, blocks) ?? 'its answer';
  const line = `Editing your message. Send replaces it and ${goes}; Cancel leaves it as it was.`;
  if (images <= 0) return line;
  return `${line} Its image${images === 1 ? ' stays' : 's stay'} attached.`;
}

/** An edit that was not sent, named by its message. */
export const keptName = ({ original }: KeptEdit): string =>
  `Your change to “${clipToWords(original.replace(/\s+/g, ' ').trim(), 60)}”`;

/** What is said of an edit that was not sent, without its words and with no end mark. */
export const keptLine = (edit: KeptEdit, there: boolean): string =>
  `${keptName(edit)} was not sent${there ? '' : ', and that message has changed or gone since'}`;

/** What the composer holds: its words and the images attached to them. */
export interface Held {
  text: string;
  images: string[];
  /** The failed sends that came back to its head (Unsent.returned), so one that fails later finds its place. */
  returned?: Unsent['returned'];
}

const NOTHING: Held = { text: '', images: [] };

/** A message being edited in the composer: its block, the number session.revise names, and what the box held before. */
export interface Editing {
  id: string;
  turn: number;
  /** The message's words when Edit was pressed: the box holding anything else means the owner typed. */
  original: string;
  /** The newest numbered message's block when Edit was pressed: a newer one means the conversation moved on. */
  newest?: string;
  /** What the composer held when Edit was pressed, given back when the edit ends or is on its way. */
  aside: Held;
}

/** An edit on its way to the engine: its new words, and the draft the box was given back as they left. */
export interface SentEdit {
  editing: Editing;
  text: string;
  draft: Held;
}

/** An edit's words to keep, with the message they are for. */
export const keptEdit = ({ turn, original }: Editing, text: string): KeptEdit => ({ turn, original, text });

/** The words that would be lost if the page went now: those of an open edit that the owner changed. */
export function unsentEdit({ editing, held }: Revising): KeptEdit | undefined {
  if (!editing || !held.text.trim() || held.text.trim() === editing.original.trim()) return undefined;
  return keptEdit(editing, held.text);
}

/**
 * The message that kept words are for, if it is still as it was. Another message can have its number, after a change
 * from another device, and nothing in the transcript tells that from the same message with other words. So words that
 * are for a message that changed are never put under it.
 */
export function messageOf(edit: KeptEdit, blocks: Block[]): Extract<Block, { kind: 'user' }> | undefined {
  const same = blocks.find((b) => b.kind === 'user' && b.turn === edit.turn && b.text === edit.original);
  return same?.kind === 'user' ? same : undefined;
}

/**
 * Whether an edit that seemed not to be sent is in the conversation after all: the engine was started again before it
 * could say what became of it. A message has no number until its turn ends, but an edit takes everything after its
 * message along, so until then it stands below the messages with smaller numbers only.
 */
export function editArrived({ turn, text }: KeptEdit, blocks: Block[]): boolean {
  const newest = blocks.findLast((b) => b.kind === 'user' && b.turn !== undefined);
  const running = newest?.kind !== 'user' || (newest.turn ?? 0) < turn;
  return blocks.some(
    (b) => b.kind === 'user' && b.text.trim() === text.trim() && (b.turn === turn || (running && b.turn === undefined)),
  );
}

/**
 * Where Edit, Retry and Delete stand for one conversation: the message being edited, the message whose Delete
 * question is open, whether a change this page asked for is unanswered, and what the composer holds. The page's hook
 * keeps one of these and passes every change through reviseStep, so each transition can be tested without a browser.
 */
export interface Revising {
  sessionId: string;
  /** A session.revise this page sent is unanswered. */
  pending: boolean;
  /**
   * The message whose Delete question is open, by its block. Not by number: a reset (another client's edit or delete,
   * then their new message) can give another message the same number, and the question must not move to it. Every
   * reset replays the conversation as new blocks, so the question closes with it.
   */
  confirming?: string;
  /** The message whose Delete button takes the focus back: its question was just cancelled. */
  refocus?: string;
  editing?: Editing;
  /** The edit whose answer has not come. The box is the draft's again, so what the owner types never joins it. */
  sent?: SentEdit;
  /** What the composer holds now, as it last said. */
  held: Held;
}

/** What can happen to a conversation's revisions, from the page or the composer. */
export type RevisingEvent =
  /** The composer's box changed. */
  | { type: 'typed'; held: Held }
  /** Something came late to the draft an edit set aside: a failed send, a queued message taken back, an image. */
  | { type: 'late'; late: Late }
  /** Edit under a message; `blocks` is the transcript as the owner saw it then. */
  | { type: 'edit'; message: Extract<Block, { kind: 'user' }>; blocks: Block[]; words?: string }
  /** Escape in the composer, or the bar's Cancel. */
  | { type: 'cancel' }
  /** The edit goes to the engine with these words. */
  | { type: 'sent'; text: string }
  /** The engine's answer to that edit; refused, whether its message is still in the transcript. */
  | { type: 'edited'; sent?: SentEdit }
  | { type: 'refused'; sent?: SentEdit; there: boolean }
  /** Delete under a message: ask first. */
  | { type: 'ask'; id: string }
  /** The Delete question's Cancel (or Escape). */
  | { type: 'unask' }
  /** The Delete question's Delete, or another revision pressed while it was open. */
  | { type: 'answered' }
  | { type: 'pending'; on: boolean }
  /** The page now shows this conversation: the same Conversation view is reused for the next one. */
  | { type: 'session'; sessionId: string };

/**
 * A step's new state, and what to put in the composer in place of what it holds, if anything: its words and its
 * images both replace the box's.
 */
export interface RevisingStep {
  state: Revising;
  fill?: Held;
  /** Words to keep outside the box (keepEdit), since nothing in it holds them now. */
  keep?: KeptEdit;
}

/** A conversation's revisions before anything was pressed. */
export function revising(sessionId: string): Revising {
  return { sessionId, pending: false, held: NOTHING };
}

/** The next state after `event`, and what the composer should hold now if that changes. Pure. */
export function reviseStep(state: Revising, event: RevisingEvent): RevisingStep {
  // Delete takes the focus back only on the draw right after its question closed; anything pressed since moved on.
  const keepsFocus = event.type === 'typed' || event.type === 'pending';
  return step(keepsFocus || state.refocus === undefined ? state : { ...state, refocus: undefined }, event);
}

function step(state: Revising, event: RevisingEvent): RevisingStep {
  switch (event.type) {
    case 'typed': {
      const next = { ...state, held: event.held };
      // The owner cleared the box: that leaves the edit.
      if (!state.editing || event.held.text.trim() !== '') return { state: next };
      return { state: { ...next, editing: undefined }, fill: putBack(state.editing, event.held) };
    }
    case 'late': {
      if (!state.editing) return { state };
      return { state: { ...state, editing: { ...state.editing, aside: joined(state.editing.aside, event.late) } } };
    }
    case 'edit':
      return startEdit(state, event);
    case 'cancel':
      if (!state.editing) return { state };
      return { state: { ...state, editing: undefined }, fill: putBack(state.editing, state.held) };
    case 'sent': {
      if (!state.editing) return { state };
      const draft = putBack(state.editing, state.held);
      const sent = { editing: state.editing, text: event.text, draft };
      return { state: { ...state, editing: undefined, sent, held: draft }, fill: draft };
    }
    case 'edited':
      return { state: state.sent === event.sent ? { ...state, sent: undefined } : state };
    case 'refused':
      return state.sent && state.sent === event.sent ? takeBack(state, state.sent, event.there) : { state };
    case 'ask':
      return { state: { ...state, confirming: event.id } };
    case 'unask':
      return { state: { ...state, confirming: undefined, refocus: state.confirming } };
    case 'answered':
      return { state: { ...state, confirming: undefined } };
    case 'pending':
      return { state: { ...state, pending: event.on } };
    case 'session': {
      if (event.sessionId === state.sessionId) return { state };
      const next = { ...revising(event.sessionId), held: state.held };
      return state.editing ? { state: next, fill: putBack(state.editing, state.held) } : { state: next };
    }
  }
}

/**
 * Edit pressed under `message`. The first Edit sets aside what the box holds and puts the message's words there.
 * Edit under another message (or the same one again: after "Press Edit again") while one is open switches the edit
 * to it and keeps what was set aside; words the owner already typed stay in the box, and only an untouched box takes
 * the new message's words, or the `words` kept from an edit of it that was not sent. Either way the edit is planned on
 * the transcript as it is now.
 */
function startEdit(
  state: Revising,
  { message, blocks, words = message.text }: Extract<RevisingEvent, { type: 'edit' }>,
): RevisingStep {
  if (message.turn === undefined) return { state };
  const open = state.editing;
  const editing: Editing = {
    id: message.id,
    turn: message.turn,
    original: message.text,
    newest: lastNumbered(blocks)?.id,
    aside: open?.aside ?? state.held,
  };
  const next = { ...state, confirming: undefined, editing };
  if (open && state.held.text.trim() !== open.original.trim()) return { state: next };
  return { state: next, fill: { text: words, images: open ? state.held.images : [] } };
}

/**
 * A refused edit opens again with its words, unless the box has changed since they left it. Then the owner may be
 * typing there: what they write next would go into the edit, and their Enter would send it. So the box stays theirs,
 * and the words wait outside it, as they do when their message is not there any more.
 */
function takeBack(state: Revising, { editing, text, draft }: SentEdit, there: boolean): RevisingStep {
  const { held } = state;
  const sameImages = held.images.length === draft.images.length && held.images.every((d, i) => d === draft.images[i]);
  const untouched = held.text === draft.text && sameImages;
  if (!untouched || !there) return { state: { ...state, sent: undefined }, keep: keptEdit(editing, text) };
  return {
    state: { ...state, sent: undefined, editing: { ...editing, aside: held } },
    fill: { text, images: [] },
  };
}

/** The draft an edit set aside once something late has joined it, as it would have joined the box (mergeLate). */
function joined(aside: Held, late: Late): Held {
  const { text, attached, returned } = mergeLate(
    { text: aside.text, attached: aside.images, returned: aside.returned },
    { ...late, attached: late.attached.map((a) => a.data) },
  );
  return { text, images: attached, ...(returned ? { returned } : {}) };
}

/**
 * What the composer holds once an edit ends, however it ends: what it held when Edit was pressed, with any images
 * added during the edit after those (an edit can't send them, and they were not the owner's to lose).
 */
function putBack(editing: Editing, held: Held): Held {
  const { text, images, returned } = editing.aside;
  return { text, images: [...images, ...held.images], ...(returned ? { returned } : {}) };
}

/**
 * Whether Escape is for the edit: one is open. Not once it is on its way: the engine would send it all the same, so the
 * key is Stop's then.
 */
export function escapeLeavesEdit(state: Revising): boolean {
  return state.editing !== undefined && !state.pending;
}

/**
 * Whether this key in the composer's dock leaves the edit: Escape, when nothing nearer (a menu) used it. One that only
 * ends an input method's composition doesn't, since what was typed goes with the edit.
 */
export function leavesEdit(
  e: { key: string; defaultPrevented: boolean; isComposing?: boolean; keyCode?: number },
  state: Revising,
): boolean {
  return e.key === 'Escape' && !e.defaultPrevented && !isImeKeyEvent(e) && escapeLeavesEdit(state);
}

/**
 * What sending the composer's line as the edit does: the message number to send it as, or why it can't go. `blocks`
 * is the transcript now; if the message being edited is no longer in it, or a newer message is, the conversation
 * changed under the edit and a number would name the wrong message or drop someone's newer one, so it is refused.
 *
 * This sees only what the page has heard. A change another client makes after the page's last frame and before
 * the engine takes the edit is still a race: closing it needs session.revise to name the message by more than its
 * number.
 */
export function editPlan(
  state: Revising,
  text: string,
  images: readonly string[],
  blocks: Block[],
): { turn: number } | { refused: string } {
  const editing = state.editing;
  if (!editing) return { refused: 'There is no message being edited. Press Edit under the message first.' };
  if (state.pending) return { refused: REVISE_PENDING };
  const refused = editRefusal(text, images);
  if (refused) return { refused };
  const still = blocks.some((b) => b.id === editing.id);
  if (!still || lastNumbered(blocks)?.id !== editing.newest) return { refused: EDIT_STALE };
  return { turn: editing.turn };
}
