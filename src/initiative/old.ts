import { z } from 'zod';
import type { Config } from '../config';
import type { InboxItem } from '../keeper/types';
import { mailIn } from '../mail/data';
import { ofLiveMission, parseInbox, parseSource, putStateRow, stateRows } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import { addNudge, chooseChannel, correspondent, type NewNudge, readNudge, showNudge } from '../store/nudges';
import { judgedForDigest } from './digest';
import { failedSaid, lineOf, topicOf } from './look';
import type { GateAt } from './notices';
import { personOf } from './sender';

/**
 * The first look back (5.4 of docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): who waits for an answer
 * from the owner in the mail of the two weeks before setup. Code alone finds them, and the lines go on the page at once,
 * without a notification. The next summary says how many people they are.
 */

/** The ref of its job. */
export const OLD = 'old';
/** The row of `assistant_state` that says that it was done, for who sets up mail before quail may speak first. */
const DONE_ROW = 'old:done';

const DAY = 24 * 3_600_000;
const DAYS = 14;
const MOST = 10;

/** The last mail of each conversation, when it came and was there before quail first looked; the newest first. */
const LAST_IN_THREAD = `SELECT * FROM inbox i WHERE i.source = 'mail' AND i.kind = 'mail.old' AND i.at > :since
  AND i.trimmed IS NULL AND NOT EXISTS (SELECT 1 FROM inbox l WHERE l.source = 'mail' AND l.thread = i.thread
    AND l.kind IN ('mail.old', 'mail.new', 'mail.sent') AND (l.at > i.at OR (l.at = i.at AND l.id > i.id)))
ORDER BY i.at DESC, i.id DESC`;

/** A question mark that isn't part of a link. */
const asks = (text: string | undefined): boolean => (text ?? '').replace(/\bhttps?:\/\/\S+/gi, '').includes('?');

/** The line for a mail somebody waits for an answer to; undefined for any other. */
function waitingLine(item: InboxItem): NewNudge | undefined {
  const data = mailIn.safeParse(item.data).data;
  if (!data || ofLiveMission(item.id) || data.auto || data.bulk || data.list || data.bounced) return undefined;
  // Anyone can write a From: only the owner's server says that it comes from there.
  if (!data.proven || !correspondent(data.from) || !asks(item.body)) return undefined;
  const person = personOf(item, data);
  return {
    ...lineOf({ item, data, ...(person && { person }) }, { kind: 'reply', worth: 'digest' }),
    key: `old|${item.thread ?? item.external}`,
    topic: topicOf(item),
    said: { by: 'rule', welcome: 'likely', loss: 'small', fades: 'days' },
  };
}

/** Which folders the mail source has read to their end for the first time. */
const PLACES = z.object({ inbox: z.unknown(), sent: z.unknown() });

/**
 * Whether the look back is still to be done, and can be: the Inbox was read, and Sent, which says whom the owner writes
 * to. Without that it would find nobody and be spent. A source that is `ok` and has no place in Sent has no such folder
 * at its server: one that keeps Sent to itself is `limited`. It reads two rows, so it can be asked at every pass.
 */
export function oldDue(config: Config): boolean {
  if (!config.sources.mail || stateRows([DONE_ROW]).size) return false;
  const row = parseSource(getDb().prepare("SELECT * FROM sources WHERE name = 'mail'").get());
  const places = PLACES.partial().safeParse(row?.cursor).data;
  return places?.inbox !== undefined && (places.sent !== undefined || row?.state === 'ok');
}

/** Writes the line and puts it on the page; whether it is there. One the owner wants to hear nothing of is silent. */
function putOnPage(line: NewNudge, at: GateAt): boolean {
  const { now } = at;
  return inTransaction(() => {
    const id = addNudge(line, now);
    const nudge = id === undefined ? undefined : readNudge(id);
    if (!nudge) return false;
    const { w, weighed } = judgedForDigest(nudge, at);
    const isWanted = w.most !== 'silent';
    chooseChannel(nudge.id, isWanted ? 'digest' : 'silent', weighed, now);
    return isWanted && showNudge(nudge.id, { now, way: 'bar', counts: false });
  });
}

/** The job `old`: a line for each of the newest. One key for each conversation, so doing it twice says it once. */
export function oldJob(at: GateAt): string {
  const { config, now } = at;
  if (!oldDue(config)) return 'Mail from before: not now.';
  const lines = getDb()
    .prepare(LAST_IN_THREAD)
    .all({ since: now - DAYS * DAY })
    .flatMap((row) => parseInbox(row) ?? [])
    .flatMap((item) => {
      const line = waitingLine(item);
      return line ? [{ item, line }] : [];
    })
    .slice(0, MOST);
  let written = 0;
  const failed: string[] = [];
  for (const { item, line } of lines) {
    try {
      if (putOnPage(line, at)) written++;
    } catch (e) {
      failed.push(failedSaid(item, e));
    }
  }
  putStateRow(DONE_ROW, String(now), now);
  const said = `Mail from before: ${written} waiting for an answer.`;
  return failed.length ? `${said} Not written: ${failed.join('; ')}.` : said;
}
