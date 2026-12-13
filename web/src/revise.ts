import type { Block } from '../../src/interaction/blocks';
import { routeInput } from '../../src/interaction/input';

/** What the buttons under a message can do to the conversation, as session.revise names it. */
export type Revision = 'edit' | 'retry' | 'delete';

/** A button under a message: what it does, to which message (its number), its name, and why it is off, if it is. */
export interface RevisionOffer {
  action: Revision;
  turn: number;
  label: string;
  reason?: string;
}

/** The buttons' names, which are also their tooltips while they can be pressed. */
export const REVISION_LABELS: Record<Revision, string> = {
  edit: 'Edit message',
  retry: 'Retry',
  delete: 'Delete message',
};

/** Why the buttons are off while a turn (or /compact) runs: the engine would refuse with `busy`. */
export const REVISE_WHILE_BUSY = 'Quail is working. Wait for it to finish, or stop it, then try again.';

/** Why they are off while a change this page asked for has not been answered: a second would be planned on the old. */
export const REVISE_PENDING = 'Quail is changing the conversation. Wait a moment.';

/** What the inline confirmation under the owner's message asks before a delete; session.revise never asks. */
export const DELETE_QUESTION = 'Delete this message, its answer and everything after it?';

/**
 * Why an edited line can't be sent, in the page's words for the terminal's editRefusal: the edit replaces a message
 * to the model, so a line the composer would run as a command or a shell command is never sent in its place.
 */
export const EDIT_NO_COMMAND =
  'An edited message is sent to the model as text, so it can’t start with / or !. Change it, or press Escape to leave the message as it was.';

/** session.revise takes text alone: the edited message keeps the images it was first sent with. */
export const EDIT_NO_IMAGES =
  'An edited message keeps the images it was sent with and can’t take new ones. Remove the attachments, or press Escape and send them in a new message.';

/** The newest of the owner's messages, when the engine has numbered it: the only one Retry can name. */
function lastNumbered(blocks: Block[]): { turn: number; turnId: string } | undefined {
  const last = blocks.findLast((b) => b.kind === 'user');
  return last?.kind === 'user' && last.turn !== undefined ? { turn: last.turn, turnId: last.turnId } : undefined;
}

/**
 * The revisions a message offers, in the order its row draws them. Under the owner's message: Edit (when it has
 * words), Retry (when it is the newest), Delete. Under quail's last answer to the newest message: Retry. A message
 * gets them only once the engine has numbered it (turn.ended), as the terminal's /edit and /delete count; one still
 * running, blocked by a hook or run with `!` has none.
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
  const offer = (action: Revision, turn: number): RevisionOffer => ({
    action,
    turn,
    label: REVISION_LABELS[action],
    ...(reason ? { reason } : {}),
  });
  const last = lastNumbered(blocks);
  if (message.kind === 'user') {
    const turn = message.turn;
    if (turn === undefined) return [];
    const actions: Revision[] = [];
    if (message.text.trim() !== '') actions.push('edit');
    if (last?.turn === turn) actions.push('retry');
    actions.push('delete');
    return actions.map((action) => offer(action, turn));
  }
  if (!last || message.turnId !== last.turnId) return [];
  const answer = blocks.findLast((b) => b.kind === 'assistant' && b.text.trim() !== '');
  return answer?.id === message.id ? [offer('retry', last.turn)] : [];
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

/** Why the composer's line can't replace the message being edited, or undefined when it can. */
export function editRefusal(text: string, images: readonly string[]): string | undefined {
  if (routeInput(text).kind !== 'message') return EDIT_NO_COMMAND;
  if (images.length > 0) return EDIT_NO_IMAGES;
  return undefined;
}

/** The line above the composer while it holds a message being edited, as the terminal's /edit box is titled. */
export function editingLine(turn: number): string {
  return `Editing message ${turn}. Enter sends it in place of the old one; Escape leaves it as it was.`;
}

/**
 * Whether the composer's text ends the edit: the owner cleared the box. Sending clears it too, but that is the edit
 * going ahead, and a refused send puts the text back.
 */
export function editEndsOn(text: string, sending: boolean): boolean {
  return !sending && text.trim() === '';
}
