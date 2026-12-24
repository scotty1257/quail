import { attachmentFrom } from './attachment';
import { recalledFrom } from './composer';
import { connectionDropped } from './connection';
import { unsentStore } from './unsent';

/*
 * A command that is stopped while its message is being written goes back to the message box with the reply to the
 * command. A page that was loaded again since gets no such reply, so the reply to its Stop brings the command instead
 * (`unsent` of turn.interrupt), once the engine sees that the page it came from has gone.
 */

/** A line this page sent that the engine has not answered: it is on its way, or the connection dropped first. */
interface Sent {
  sessionId: string;
  line: string;
}
const unanswered = new Set<Sent>();

/** Remembers a line as it is sent. Call what it returns once the send is over, with the error when it failed. */
export function lineSent(sessionId: string, line: string): (error?: unknown) => void {
  const sent = { sessionId, line };
  unanswered.add(sent);
  // A dropped connection is no answer: the engine may still be at work on it, for a page it takes to have gone.
  return (error) => void (connectionDropped(error) || unanswered.delete(sent));
}

const ELSEWHERE = 'A command in another conversation was not sent. It is back in that conversation’s message box.';

/** Puts the command that a Stop's reply brings back in the message box, ahead of what was sent and typed since. */
export function takeBack(sessionId: string, reply: { unsent?: Record<string, unknown> } | undefined): void {
  const back = recalledFrom(reply?.unsent);
  if (!back) return;
  // This page sent it itself, before its connection dropped: that send brings it back, or has already.
  const own = [...unanswered].find((sent) => sent.sessionId === sessionId && sent.line === back.text);
  if (own) return void unanswered.delete(own);
  const attached = back.images.map((data, i) => attachmentFrom(data, i));
  unsentStore.arrive(sessionId, { text: back.text, attached, place: 0 });
  const why = String(reply?.unsent?.message ?? '');
  unsentStore.fail(sessionId, why, `${ELSEWHERE} ${why}`);
}
