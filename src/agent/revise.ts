import type { Message } from 'ollama';
import { namedPaths, pipedAlone, splitInput, stripContext } from '../attachments';
import { firstMessageTitle } from '../interaction/text';
import { readPins, type TurnPins } from '../interaction/turnpins';
import { traitsByName } from '../tools/registry';
import { editedText, typedAfterEdit } from './editedinput';
import { isHarnessMessage, isOwnerMessage } from './kind';
import { commandLine, type StoredMessage, shownText } from './request';
import { ranTool } from './storedcall';
import { wasDeclined } from './toolcall';

/**
 * Changing a conversation after the fact: running the last message again (/retry), sending an earlier message with new
 * text (/edit), and deleting a message (/delete). All three are one cut: the conversation is truncated at a message the
 * owner typed, and everything from there on goes. This module is the analysis, as pure functions; Session.cutTo
 * applies a cut, and src/interaction/revise.ts runs the whole operation for every front end.
 *
 * Deleting takes the message and everything after it, never a turn out of the middle. A later turn can depend on
 * bytes only the deleted one carried (an attached file, a git status, a reminder), its answers would cite things the
 * model can no longer see, and the server would re-read the whole tail. A cut at a message keeps the request a prefix
 * of the old one, and it is the same truncation /rewind makes.
 */

/**
 * How many messages the owner typed are in `messages` (kind `owner`). A message quail sent in the user's role and a
 * `!` shell run are not: both belong to the turn they follow.
 */
export function ownerTurnCount(messages: readonly Message[]): number {
  return messages.filter(isOwnerMessage).length;
}

/** One message the owner typed, as /edit, /delete, /fork and session.revise name it. */
export interface UserTurn {
  /** 1 for the conversation's first message. A message compaction summarised away keeps its number. */
  number: number;
  /** Where the message is in the conversation's messages. */
  index: number;
  /** What the owner sent, without the context quail put around it. */
  text: string;
  /** What a client shows for it (stripContext), when that differs from `text`. */
  shown?: string;
  /** Images pasted with it, which a resend carries along. */
  images?: Message['images'];
  /** How many more it had that are gone (StoredMessage), which a resend goes on saying. */
  imagesGone?: number;
  /** `text` is the owner's own words (StoredMessage.ownWords), so a resend attaches what they name. */
  own?: boolean;
  /** Paths in `text` that aren't the owner's. */
  unread?: string[];
  /** What the owner typed for `text`, when they didn't write it, or not all of it (StoredMessage.typedLine). */
  typedLine?: string;
  /**
   * The stored words, when `text` was piped in and nothing was typed: what a retry sends in place of `text`, so that it
   * still counts as piped (pipedAlone).
   */
  piped?: string;
  /** What a transcript shows for it in place of a prompt quail wrote (StoredMessage.label). */
  label?: string;
  /** The slash command it stands for, which a transcript shows in its place (commandLine). */
  command?: string;
  /** The model and thinking the command that wrote it named (StoredMessage.pins). */
  pins?: TurnPins;
  /** It carries on the work before it, and a resend goes on doing so (StoredMessage.steers). */
  steers?: true;
}

/**
 * The owner's messages still in the conversation, oldest first. `compactedTurns` is how many compaction has already
 * summarised away (the conversation's numbering.turns), so numbers stay the same before and after a compaction.
 */
export function userTurns(messages: readonly Message[], compactedTurns = 0): UserTurn[] {
  const turns: UserTurn[] = [];
  messages.forEach((m, index) => {
    if (!isOwnerMessage(m)) return;
    const number = compactedTurns + turns.length + 1;
    const { ownWords, unread, typedLine, label, imagesGone, steers } = m as StoredMessage;
    const pins = readPins((m as StoredMessage).pins);
    const command = commandLine(m as StoredMessage);
    const shown = stripContext(m.content);
    const alone = typeof ownWords === 'string' ? pipedAlone(ownWords) : undefined;
    const own = typeof ownWords === 'string' && alone === undefined;
    turns.push({
      number,
      index,
      text: alone ?? (own ? ownWords : shown),
      ...(own && shown !== ownWords ? { shown } : {}),
      ...(m.images?.length ? { images: m.images } : {}),
      ...(imagesGone ? { imagesGone } : {}),
      ...(own ? { own } : {}),
      ...(unread?.length ? { unread } : {}),
      ...(typeof typedLine === 'string' ? { typedLine } : {}),
      ...(alone !== undefined ? { piped: ownWords } : {}),
      ...(label ? { label } : {}),
      ...(command ? { command } : {}),
      ...(pins ? { pins } : {}),
      ...(steers ? { steers } : {}),
    });
  });
  return turns;
}

export type RevisionAction = 'retry' | 'edit' | 'delete';

/** Why a revision was refused. Each front end maps the reason to its own error code or tone. */
export type RefusalReason =
  | 'busy'
  | 'nothing'
  | 'empty'
  | 'unknown'
  | 'compacted'
  | 'notLast'
  | 'shape'
  | 'files'
  /** The front end would not send the message (a model that can't see its image, a hook that blocks it). */
  | 'send'
  /** The conversation was changed by someone else while the revision was being prepared. */
  | 'changed';

export interface Refusal {
  ok: false;
  reason: RefusalReason;
  /** A plain sentence that says what happened and what to do next. */
  message: string;
  /** How a front end shows it; a warning unless said otherwise. */
  tone?: 'info' | 'warn' | 'error';
}

/** A revision that can go ahead: the message it cuts at and what goes with it. */
export interface Revision {
  ok: true;
  action: RevisionAction;
  turn: UserTurn;
  /** The owner's messages after `turn`, which go with it. */
  later: number;
  /** The new text (edit), or the message's own text (retry). */
  text: string;
  /** Whether `text` is the owner's own words, to be read for @mentions and image paths when it is sent. */
  own: boolean;
  /** Paths in `text` that are not to be read even so. */
  unread: string[];
  /** What counts as typed of `text`, to keep with it (StoredMessage.typedLine); absent when `own` says it all. */
  typedLine?: string;
}

/** What the analysis reads of a conversation (its View). */
export interface Revisable {
  readonly messages: readonly Message[];
  readonly numbering: { readonly turns: number };
}

export const refusal = (reason: RefusalReason, message: string, tone?: Refusal['tone']): Refusal => ({
  ok: false,
  reason,
  message,
  ...(tone ? { tone } : {}),
});

/** What a revision gets while a turn is still running. */
export const STILL_WORKING = 'quail is still working. Stop it with Esc, then try again.';

/** What a retry or an edit gets when it was stopped while its message was got ready: nothing has changed yet. */
export const STOPPED_BEFORE_SENT = 'Stopped before it was sent, so the conversation is as it was.';

/** `message 3` or `messages 3 to 5`. */
const span = (first: number, last: number) => (first === last ? `message ${first}` : `messages ${first} to ${last}`);

/**
 * The message a number names (default: the last), with every message still in the conversation. Refuses, with a
 * sentence, a conversation with no messages, a number that names none, and a message compaction summarised away.
 */
export function findTurn(
  s: Revisable,
  number?: number,
  verb = 'change',
): { ok: true; turn: UserTurn; turns: UserTurn[] } | Refusal {
  const turns = userTurns(s.messages, s.numbering.turns);
  const last = turns.at(-1);
  if (!last) return refusal('nothing', `There is no message to ${verb} yet. Send one first.`, 'info');
  const wanted = number ?? last.number;
  const turn = turns.find((t) => t.number === wanted);
  if (turn) return { ok: true, turn, turns };
  if (Number.isInteger(wanted) && wanted >= 1 && wanted <= s.numbering.turns) {
    const gone = verb === 'fork' ? 'quail can’t fork there any more' : "it can't be changed any more";
    return refusal(
      'compacted',
      `Message ${wanted} was summarized to save context, so ${gone}. The oldest message still whole is ${turns[0].number}.`,
    );
  }
  return refusal(
    'unknown',
    `There is no message ${wanted}. This conversation has ${span(turns[0].number, last.number)}.`,
  );
}

/**
 * Decide a revision without changing anything. `turn` is the message's number (default: the last); `text` is the
 * new text for an edit. Refuses what findTurn refuses, and also an empty edit, a retry of anything but the last
 * message, and a conversation whose shape it cannot read (a tool call whose result would land on the other side of
 * the cut).
 */
export function planRevision(
  s: Revisable,
  ask: { action: RevisionAction; turn?: number; text?: string },
): Revision | Refusal {
  const found = findTurn(s, ask.turn, ask.action);
  if (!found.ok) return ask.action === 'retry' && found.reason === 'nothing' ? NOTHING_TO_RETRY : found;
  if (ask.action === 'edit' && !ask.text?.trim()) {
    return refusal('empty', "An empty message can't be sent. Type the new text, then send it again.");
  }
  const { turn, turns } = found;
  const last = turns[turns.length - 1];
  if (ask.action === 'retry' && turn !== last) {
    return refusal(
      'notLast',
      `Only the last message can be retried. Edit message ${turn.number} to run it again from there.`,
    );
  }
  if (!cutIsClean(s.messages, turn.index)) {
    return refusal(
      'shape',
      `quail could not tell where message ${turn.number}'s turn starts in this conversation, so nothing was changed. /rewind can still go back to an earlier turn.`,
    );
  }
  const later = last.number - turn.number;
  if (ask.action !== 'edit') {
    // The same message again: whoever's words it was, with the same paths left unread.
    const unread = turn.unread ?? [];
    const own = turn.own === true || turn.piped !== undefined;
    const { typedLine } = turn;
    return { ok: true, action: ask.action, turn, later, text: turn.piped ?? turn.text, own, unread, typedLine };
  }
  return { ok: true, action: ask.action, turn, later, own: true, ...edited(turn, ask.text ?? '') };
}

/** What an edit of `turn` sends: the new text, with what in it is not the owner's. */
function edited(turn: UserTurn, typed: string): Pick<Revision, 'text' | 'unread' | 'typedLine'> {
  const text = editedText(turn, typed.trim());
  return { text, unread: notAdded(turn, text), typedLine: typedAfterEdit(turn, text) };
}

/**
 * Whether an edit is the owner's words as it stands, so that they may be offered it again as something they typed. The
 * prompt's history keeps no more than the text: from there a command's output, piped text that lost its tags and a
 * path that is not to be read would be sent as theirs.
 */
export function isTypedAsItStands(turn: UserTurn, typed: string): boolean {
  const { text, unread, typedLine } = edited(turn, typed);
  return text === typed.trim() && !unread.length && typedLine === undefined;
}

/**
 * The paths in an edit's `text` that the old message named without the owner writing them: what a custom command, a
 * web page or a hook put there stays unread when a typo is fixed. Only paths the edit adds, and the owner's own from
 * before, are attached. The names piped text came with are among them, which tells them from one typed into it
 * (namedInPiped).
 */
function notAdded(turn: UserTurn, text: string): string[] {
  const theirs = new Set(turn.unread);
  // Only the words before a piped <input> block were ever the owner's (splitInput); the block itself is never read.
  const owned = turn.own ? [...namedPaths(splitInput(turn.text).owned)].filter((p) => !theirs.has(p)) : [];
  const before = new Set([...namedPaths(turn.text), ...namedPaths(turn.shown ?? '')]);
  for (const p of owned) before.delete(p);
  return [...namedPaths(text)].filter((p) => before.has(p));
}

const NOTHING_TO_RETRY = refusal('nothing', 'Nothing to retry yet.', 'info');

/**
 * Whether the conversation can be cut before `messages[index]` and still be one a server accepts: the cut is at a
 * message the owner typed, and no tool call before it is left without its results. Anything else is refused: a
 * call split from its result makes every later request malformed.
 */
export function cutIsClean(messages: readonly Message[], index: number): boolean {
  const at = messages[index];
  if (!at || !isOwnerMessage(at)) return false;
  let owed = 0;
  for (const m of messages.slice(0, index)) {
    if (m.role === 'tool') owed = Math.max(0, owed - 1);
    else if (owed > 0) return false;
    if (m.role === 'assistant') owed = m.tool_calls?.length ?? 0;
  }
  return owed === 0;
}

/**
 * Whether any of these messages called a tool `matches` accepts, whatever name the model used for it (ranTool). Each
 * call of a step is paired with the result that follows in the same place; a call with none was cut off mid-step.
 */
function called(messages: readonly Message[], matches: (tool: string, result?: string) => boolean): boolean {
  return messages.some((m, at) => {
    if (m.role !== 'assistant') return false;
    return (m.tool_calls ?? []).some((call, k) => {
      const next = messages[at + 1 + k];
      const result = next?.role === 'tool' ? next.content : undefined;
      return matches(ranTool(call, result), result);
    });
  });
}

/**
 * Whether any of these messages called one of quail's file-writing tools and the call ran: what a turn's edits look
 * like in history. A call the owner declined wrote nothing and is not counted. One with no result is, since a
 * sentence too many about files is better than a changed file nobody mentioned.
 */
export function calledWriteTool(messages: readonly Message[]): boolean {
  return called(
    messages,
    (tool, result) => !!traitsByName(tool).writesPath && (result === undefined || !wasDeclined(result)),
  );
}

/**
 * Whether any of these messages wrote or ticked the plan (the plan tool, or a plan approved out of plan mode): a call
 * of a tool whose traits say it touches the plan.
 */
export function touchedPlan(messages: readonly Message[]): boolean {
  return called(messages, (name) => traitsByName(name).touchesPlan);
}

/**
 * The title a message's text gives a conversation (firstMessageTitle), without what quail added to the message or what
 * was piped in with it: a letter's first line is not what the owner calls the conversation.
 */
export function titleFromText(text: string): string | null {
  return firstMessageTitle(stripContext(splitInput(text).owned));
}

/**
 * The title a conversation gets from its first message that has one: what the owner typed, or what is shown for a
 * prompt they didn't write (shownText). A picture or piped text sent with nothing typed has none, so a later message names it.
 */
export function titleFrom(messages: readonly Message[]): string | null {
  for (const m of messages) {
    if (m.role !== 'user' || isHarnessMessage(m)) continue;
    const title = titleFromText(titleSource(m));
    if (title) return title;
  }
  return null;
}

/** The text a message names its conversation by: what is shown in its place (shownInstead), else the owner's stored words, else what it holds. */
function titleSource(m: Message): string {
  const shown = shownText(m);
  const { ownWords } = m as StoredMessage;
  return shown === m.content && typeof ownWords === 'string' ? ownWords : shown;
}
