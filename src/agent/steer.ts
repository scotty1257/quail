import { inContext } from './contextnote';
import type { StoredMessage } from './request';
import type { TurnState } from './turnstate';

/**
 * Steering: a message the owner sends into the running turn (Enter again in the terminal, Send now on a page). The turn
 * ends between two steps, where every tool call has its result, and the message starts a turn of its own. The model
 * reads what it would if the message stood in the middle of the work, and no byte before it changes.
 */
export interface Steering {
  /** Whether a message is to go in now. Asked before work that ending the turn would waste (a handover, advice). */
  waits: () => boolean;
  /**
   * Takes the message from where it waits: the turn ends, and the caller starts the next one with it (`steers`). False
   * when it has gone meanwhile (another window sent it), and then the turn goes on.
   */
  take: () => boolean;
}

/** What the model is told with such a message, in its <context>: without it, a short one reads as a new request. */
export const STEER_CONTEXT = [
  'The user sent this message while you were working on their request before it.',
  'Carry on with that work in the light of this message, unless it says otherwise.',
].join('\n');

/** The harness blocks that go in front of a message (`extra`), with STEER_CONTEXT in them. */
export const withSteerContext = (extra: string | undefined): string => inContext(extra, STEER_CONTEXT);

/** What the owner is told when the message a turn ended for is refused: they may take quail to be still at work. */
export const WORK_CUT_SHORT =
  'Quail stopped its work for this message and does not go on by itself. Send a message to carry on.';

/** `why` such a message was refused, with that after it: one notice, as a screen reader says only one. */
export function withWorkCutShort(why: string): string {
  const reason = why.trimEnd();
  return `${/[.!?]$/.test(reason) ? reason : `${reason}.`} ${WORK_CUT_SHORT}`;
}

/**
 * The checks of edited files that a turn had no time for, because it ended for a message. The next turn that runs makes
 * them, and until one has, they are owed (StoredMessage.owes).
 */
export interface Owed {
  /** No `verify` has passed since the edits. */
  verify: boolean;
  /** The finish gate hasn't asked about them. */
  finishGate: boolean;
  /** Nor has the try-it nudge, about those of a UI. */
  tryIt: boolean;
}

export const NOTHING_OWED: Owed = Object.freeze({ verify: false, finishGate: false, tryIt: false });

/** What a turn owes that ends here. `edited`: files changed since `verify` last ran (Session.turn.edited). */
export const owedBy = (state: TurnState, edited: boolean): Owed => ({
  verify: edited || state.unverified,
  finishGate: state.edited && !state.finishChecked,
  tryIt: state.uiEdited && !state.triedIt,
});

/** What is still owed in a conversation, as the newest message that says so has it. Undefined when nothing is. */
export function owedIn(messages: readonly StoredMessage[]): Owed | undefined {
  const owes = messages.findLast((m) => m.owes)?.owes;
  return owes && (owes.verify || owes.finishGate || owes.tryIt) ? owes : undefined;
}
