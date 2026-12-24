import { attachmentFrom } from './attachment';
import { recalledFrom } from './composer';
import { madeHere } from './connection';
import { unsentStore } from './unsent';

/*
 * A command that is stopped while its message is being written goes back to the message box with the reply to the
 * command. A page that was loaded again since gets no such reply, so the reply to its Stop brings the command instead
 * (`unsent` of turn.interrupt), once the engine sees that the page it came from has gone.
 */

const ELSEWHERE = 'A command in another conversation was not sent. It is back in that conversation’s message box.';

/** Puts the command that a Stop's reply brings back in the message box, ahead of what was sent and typed since. */
export function takeBack(sessionId: string, reply: { unsent?: Record<string, unknown> } | undefined): void {
  const back = recalledFrom(reply?.unsent);
  // One this page sent itself, before its connection dropped, comes back with that send.
  if (!back || madeHere(reply?.unsent?.asked)) return;
  const attached = back.images.map((data, i) => attachmentFrom(data, i));
  unsentStore.arrive(sessionId, { text: back.text, attached, place: 0 });
  const why = String(reply?.unsent?.message ?? '');
  unsentStore.fail(sessionId, why, `${ELSEWHERE} ${why}`);
}
