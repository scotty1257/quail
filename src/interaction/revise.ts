import {
  calledWriteTool,
  planRevision,
  type Refusal,
  type Revision,
  type RevisionAction,
  refusal,
  STILL_WORKING,
  type UserTurn,
} from '../agent/revise';
import type { Session } from '../agent/session';
import { pinsNow } from '../custom/commands';
import { FilesChanged, untouchedLines } from '../git/checkpoints';
import { trimCapture } from '../memory/capture';
import { displayText } from '../util/text';
import type { CommandHost } from './slash/host';
import { readPins } from './turnpins';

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
export function cutConversation(s: Session, count: number, o: { resending?: boolean } = {}): void {
  s.cutTo(count, o);
  trimCapture(s.id, count);
}

/** What a revision gets when the conversation is no longer the one it was planned against. */
const CHANGED = 'The conversation changed while quail was getting ready, so nothing was changed. Try again.';

/** What a retry gets when it was stopped after its files went back and before its message was sent. */
const STOPPED_RETRY =
  'Stopped before the message was sent again. The files are back as they were before it, and the conversation is unchanged.';

/**
 * Retry the last message, send an earlier one again with new text, or delete one, for whichever front end `host`
 * is: the terminal's commands, the page's buttons (session.revise) and the desktop app all come through here, so
 * they refuse with the same sentences and leave the same conversation behind.
 *
 * Nothing is changed unless the whole revision can go ahead. In this order:
 *
 * 1. The message to send is got ready (host.prepare): a message the front end would refuse (an image for a model
 *    that can't see, a hook that blocks it) is refused here, while the conversation is whole.
 * 2. A retry puts its turn's files back (as /retry always has; an edit or a delete leaves files alone and says so).
 * 3. The conversation is cut, every client's transcript is redrawn from what is left, and a notice says what
 *    happened.
 * 4. A retry or an edit sends the message, as prepared.
 *
 * Step 1 waits on other things (a hook), and another client or command can change the conversation meanwhile. So before
 * step 2 and again before step 3 the conversation must be the one the revision was planned against: the same session,
 * and no change since (its generation). Otherwise it is refused as `changed`. A retry holds the conversation from step
 * 2 on (host.working): files must not go back under a turn that has just started, and a message sent meanwhile waits
 * behind the retried one.
 */
export async function reviseConversation(
  host: CommandHost,
  ask: { action: RevisionAction; turn?: number; text?: string },
): Promise<Revised | Refusal> {
  if (host.busy()) return refusal('busy', STILL_WORKING);
  const s = host.session();
  const planned = s.conversation.view;
  const plan = planRevision(planned, ask);
  if (!plan.ok) return plan;
  const at = plan.turn.index;
  /** Why the revision cannot go on, when a turn started or the conversation changed while it waited. */
  const overtaken = () => {
    if (host.busy()) return refusal('busy', STILL_WORKING);
    const same = host.session() === s && s.conversation.view.generation === planned.generation;
    return same ? undefined : refusal('changed', CHANGED);
  };

  let send: (() => void) | undefined;
  if (plan.action !== 'delete') {
    const ready = await readyToSend(host, plan);
    if ('refused' in ready) return refusal('send', ready.refused);
    send = ready.send;
  }
  /** Step 3, whose notice is `said`. */
  const cut = async (said: string, tone: 'info' | 'ok'): Promise<Revised> => {
    // A message about to be sent again keeps its saved conversation, even when it was the first.
    cutConversation(s, at, { resending: plan.action !== 'delete' });
    await host.resetTranscript();
    host.notice(said, tone);
    return { ok: true, action: plan.action, turn: plan.turn.number, later: plan.later };
  };
  if (plan.action === 'retry') {
    return (
      overtaken() ??
      host.working(
        'rewinding',
        async (signal) => {
          const files = await restoreTurnFiles(s, at, signal);
          if ('ok' in files) return files;
          // Stopped, or the conversation is closing: a message cut now would be sent by nobody, and lost.
          if (signal.aborted) return refusal('changed', STOPPED_RETRY, 'info');
          const { restored, left } = files;
          const first = restored ? ` — restored ${restored} file${restored === 1 ? '' : 's'} first` : '';
          const revised = await cut(`Retrying${first}.`, 'info');
          // A nested repository's files were not restored: the retry starts from them as they are.
          if (left.length) host.notice(left.join(' '), 'warn');
          return revised;
        },
        (outcome) => {
          if (outcome.ok) send?.();
        },
      )
    );
  }
  const said = [whatHappened(plan), await filesLeft(s, plan)].filter(Boolean).join(' ');
  const now = overtaken();
  if (now) return now;
  const revised = await cut(said, 'ok');
  send?.();
  return revised;
}

/**
 * The message of a retry or an edit, ready to go: checked by the front end when it can (host.prepare), otherwise
 * handed to its normal submit. Pasted images ride along as they were; @file mentions in the owner's own words are
 * attached again.
 */
async function readyToSend(host: CommandHost, plan: Revision): Promise<{ send: () => void } | { refused: string }> {
  const images = plan.turn.images?.length ? { images: plan.turn.images as string[] } : undefined;
  const own = plan.own ? { own: true, ...(plan.unread.length ? { unread: plan.unread } : {}) } : undefined;
  // The same message again is shown as it was, and runs on what its command names; an edit's new text is the owner's.
  const label = plan.action === 'retry' ? plan.turn.label : undefined;
  const pins = plan.action === 'retry' ? retryPins(plan.turn, host.session().cwd) : undefined;
  const opts = { ...images, ...own, ...(label ? { label } : {}), ...(pins ? { pins } : {}) };
  if (host.prepare) return host.prepare(plan.text, Object.keys(opts).length ? opts : undefined);
  return { send: () => void host.submit(plan.text, images) };
}

/**
 * What a retry of a command's message runs on: what the command's file names now, not what it named then, or a model
 * that is gone would fail every retry after the file was corrected. When the command itself is gone, only the thinking
 * stays: no file names the model any more.
 */
const retryPins = ({ label, pins }: UserTurn, cwd: string) =>
  readPins((label && pinsNow(label, cwd)) || { think: pins?.think });

/** `the message after it` or `the 3 messages after it`. */
const after = (n: number) => (n === 1 ? 'the message after it' : `the ${n} messages after it`);

function whatHappened(plan: Revision): string {
  const n = plan.turn.number;
  if (plan.action === 'delete') return `Deleted message ${n}${plan.later ? ` and ${after(plan.later)}` : ''}.`;
  const dropped = plan.later ? `, and ${after(plan.later)} ${plan.later === 1 ? 'was' : 'were'} dropped` : '';
  return `Message ${n} was replaced and sent again${dropped}.`;
}

/** Why /retry won't put files back in a conversation saved compacted before its positions were kept (#211). */
const UNKNOWN_POSITIONS_RETRY =
  "Didn't retry: this conversation was summarized before quail kept track of where its turns begin, so it can't tell which files to put back. /edit sends the message again and leaves the files as they are.";

/**
 * Put the files back as they were before the turn at `at` (/retry), and return how many changed and the sentences
 * for what the restore left alone (a nested repository), as /rewind says them. /retry has no
 * dialog, so a file changed outside quail during or since the turn is never overwritten here: that is a refusal
 * which names /rewind, where the owner sees what would be lost. No checkpoint means nothing to restore. Stopped while
 * it compares the files (`signal`), it leaves them alone; once it writes, it finishes.
 */
async function restoreTurnFiles(
  s: Session,
  at: number,
  signal: AbortSignal,
): Promise<{ restored: number; left: string[] } | Refusal> {
  const cps = s.history;
  // A reopened conversation reads its checkpoints back in the background: this waits, or there are none to restore.
  if ((await cps.checkpoints()).length && !s.conversation.view.numbering.known)
    return refusal('files', UNKNOWN_POSITIONS_RETRY);
  const cp = await cps.checkpointBefore(s.conversation.view.position(at));
  if (!cp) return { restored: 0, left: [] };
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
    if (signal.aborted) return refusal('changed', 'Stopped, so nothing was changed.', 'info');
    const done = await cps.restore(cp, { seen: [] });
    return { restored: done.changed.length, left: untouchedLines(done.untouched, '/retry') };
  } catch (e) {
    if (e instanceof FilesChanged)
      return refusal(
        'files',
        "Didn't retry: files changed just now, and retrying would overwrite them. /rewind shows what would be lost and can keep them.",
      );
    return refusal('files', `Didn't retry: the files could not be put back (${(e as Error).message}).`, 'error');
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
  // Positions this conversation can't vouch for could name another turn's checkpoint (#211).
  const cp = s.conversation.view.numbering.known
    ? await s.history.checkpointBefore(s.conversation.view.position(at))
    : undefined;
  let changed = calledWriteTool(s.conversation.view.messages.slice(at));
  if (cp) {
    try {
      // What changed outside quail was not the turn's doing; /rewind asks about those files itself.
      changed = await s.history.changedByQuail(cp);
    } catch {
      // The checkpoint could not be compared: go by what the conversation shows.
    }
  }
  if (!changed) return '';
  const [turns, they, them] = plan.later ? ['those turns', 'they', 'them'] : ['that turn', 'it', 'it'];
  const left = `The files ${turns} changed are as ${they} left them.`;
  if (cp) return `${left} /rewind puts them back.`;
  if (!s.conversation.view.numbering.known)
    return `${left} /rewind cannot put them back in a conversation summarized by an older quail.`;
  return `${left} No checkpoint was taken before ${them}, so /rewind cannot put them back.`;
}
