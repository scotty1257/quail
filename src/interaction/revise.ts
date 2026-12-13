import {
  calledWriteTool,
  planRevision,
  type Refusal,
  type Revision,
  type RevisionAction,
  refusal,
  STILL_WORKING,
} from '../agent/revise';
import type { Session } from '../agent/session';
import { trimCapture } from '../memory/capture';
import { displayText } from '../util/text';
import type { CommandHost } from './slash/host';

/** A revision that was made: which message it cut at, and how many of the owner's later messages went with it. */
export interface Revised {
  ok: true;
  action: RevisionAction;
  turn: number;
  later: number;
}

/**
 * Cut a session back to its first `count` messages, as every command that shortens a conversation does (/retry,
 * /edit, /delete, /rewind): Session.cutTo for the conversation and its saved copy, and capture's cursor, which the
 * session does not own.
 */
export function cutConversation(s: Session, count: number): void {
  s.cutTo(count);
  trimCapture(s.id, count);
}

/**
 * Retry the last message, send an earlier one again with new text, or delete one, for whichever front end `host`
 * is: the terminal's commands, the page's buttons (session.revise) and the desktop app all come through here, so
 * they refuse with the same sentences and leave the same conversation behind.
 *
 * Nothing is changed unless the whole revision can go ahead. Then, in this order: a retry puts its turn's files
 * back (as /retry always has; an edit or a delete leaves files alone and says so), the conversation is cut, every
 * client's transcript is redrawn from what is left, a notice says what happened, and a retry or an edit sends the
 * message through the front end's normal path, so the new user message is built exactly as a typed one is.
 */
export async function reviseConversation(
  host: CommandHost,
  ask: { action: RevisionAction; turn?: number; text?: string },
): Promise<Revised | Refusal> {
  if (host.busy()) return refusal('busy', STILL_WORKING);
  const s = host.session();
  const plan = planRevision(s, ask);
  if (!plan.ok) return plan;
  const at = plan.turn.index;
  let said: string;
  if (plan.action === 'retry') {
    const restored = await restoreTurnFiles(s, at);
    if (typeof restored !== 'number') return restored;
    said = `Retrying${restored ? ` — restored ${restored} file${restored === 1 ? '' : 's'} first` : ''}`;
  } else {
    said = [whatHappened(plan), await filesLeft(s, plan)].filter(Boolean).join(' ');
  }
  // The files may have taken a while: a turn that started meanwhile owns the conversation now.
  if (host.busy()) return refusal('busy', STILL_WORKING);
  cutConversation(s, at);
  await host.resetTranscript();
  host.notice(said, plan.action === 'retry' ? 'info' : 'ok');
  // Through the normal path, so @file mentions are attached again; pasted images ride along as they were.
  if (plan.action !== 'delete') {
    void host.submit(plan.text, plan.turn.images?.length ? { images: plan.turn.images as string[] } : undefined);
  }
  return { ok: true, action: plan.action, turn: plan.turn.number, later: plan.later };
}

/** `the message after it` or `the 3 messages after it`. */
const after = (n: number) => (n === 1 ? 'the message after it' : `the ${n} messages after it`);

function whatHappened(plan: Revision): string {
  const n = plan.turn.number;
  if (plan.action === 'delete') return `Deleted message ${n}${plan.later ? ` and ${after(plan.later)}` : ''}.`;
  const dropped = plan.later ? `, and ${after(plan.later)} ${plan.later === 1 ? 'was' : 'were'} dropped` : '';
  return `Message ${n} was replaced and sent again${dropped}.`;
}

/**
 * Put the files back as they were before the turn at `at` (/retry), and return how many changed. /retry has no
 * dialog, so a file changed outside quail during or since the turn is never overwritten here: that is a refusal
 * which names /rewind, where the owner sees what would be lost. No checkpoint means nothing to restore.
 */
async function restoreTurnFiles(s: Session, at: number): Promise<number | Refusal> {
  const cps = s.checkpoints;
  const cp = cps?.list.findLast((c) => c.messageCount === s.position(at));
  if (!cps || !cp) return 0;
  try {
    const { conflicts } = await cps.planRestore(cp);
    if (conflicts.length) {
      const files = `${conflicts.length} file${conflicts.length === 1 ? '' : 's'}`;
      const named = `${conflicts.slice(0, 5).map(displayText).join(', ')}${conflicts.length > 5 ? ', …' : ''}`;
      return refusal(
        'files',
        `Didn't retry: ${files} changed outside quail during or since the turn (${named}), and retrying would overwrite them. /rewind shows what would be lost and can keep them.`,
      );
    }
    return (await cps.restore(cp)).changed.length;
  } catch (e) {
    return refusal('files', `Retry failed: couldn't restore files — ${(e as Error).message}`, 'error');
  }
}

/**
 * The sentence about files for an edit or a delete, or '' when the dropped turns changed none. The dropped turns'
 * file changes are not undone; the notice says so and names the way back. The checkpoint taken before the first
 * dropped turn knows best (it also sees what a command changed); without one, the conversation's own record of its
 * edit and write calls is used, and /rewind has nothing to go back to.
 */
async function filesLeft(s: Session, plan: Revision): Promise<string> {
  const at = plan.turn.index;
  const cps = s.checkpoints;
  const cp = cps?.list.findLast((c) => c.messageCount === s.position(at));
  let changed = calledWriteTool(s.messages.slice(at));
  if (cps && cp) {
    try {
      const { changed: paths, conflicts } = await cps.planRestore(cp);
      // What changed outside quail was not the turn's doing; /rewind asks about those files itself.
      const outside = new Set(conflicts);
      changed = paths.some((line) => !outside.has(line.split('\t').at(-1) ?? ''));
    } catch {
      // The checkpoint could not be compared: go by what the conversation shows.
    }
  }
  if (!changed) return '';
  const [turns, they, them] = plan.later ? ['those turns', 'they', 'them'] : ['that turn', 'it', 'it'];
  const left = `The files ${turns} changed are as ${they} left them.`;
  return cp
    ? `${left} /rewind puts them back.`
    : `${left} No checkpoint was taken before ${them}, so /rewind cannot put them back.`;
}
