import { createHash } from 'node:crypto';
import type { Piece } from '../autonomy/background';
import { named } from '../autonomy/decide';
import type { EffectRow, EffectState } from '../autonomy/effect';
import { join, type Label, others, parseLabel, QUAIL_SAID, UNLABELLED, type Writer } from '../autonomy/label';
import { MONTHS } from '../autonomy/said';
import { isMailAddress } from '../mail/address';
import { type JobRow, parseEffect, parseInbox, parseJob } from '../store/assistant';
import { getDb } from '../store/db';
import { plainLine } from '../util/text';
import type { InboxItem } from './types';

/** What a job is about and what its earlier tries came to, read from the rows (9.6 of the assistant's core spec). */

export const jobRow = (id: number | null): JobRow | undefined =>
  parseJob(getDb().prepare('SELECT * FROM jobs WHERE id = ?').get(id));

/** The inbox rows that woke a job, oldest first, as the database has them. */
const wokenBy = ({ woke }: JobRow) =>
  getDb()
    .prepare('SELECT * FROM inbox WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id')
    .all(JSON.stringify(woke));

/** The same as the feature gets them. One that can't be read is left out. */
export const wokeOf = (job: JobRow): InboxItem[] => wokenBy(job).flatMap((row) => parseInbox(row) ?? []);

/** Whether something that woke a job is left out of wokeOf(), so that nobody knows whose words it was. */
const isPartUnread = (job: JobRow, woke: readonly InboxItem[]) => woke.length < new Set(job.woke).size;
const UNREAD = "something quail can't read";

/**
 * What the effects of a job are keyed by: the same each time it is tried, and another in a database that began to count
 * from 1 again, where the same number stands for another mail. So it is made of what woke it, or of when it was made.
 */
export function causeOf(job: JobRow): string {
  const rows = wokenBy(job).map(({ source, external, rev }) => [source, external, rev]);
  const about = JSON.stringify([job.runner, job.ref, rows.length ? rows : job.made]);
  return `job:${createHash('sha256').update(about).digest('hex').slice(0, 16)}`;
}

const two = (n: number) => String(n).padStart(2, '0');

/** "27 December 14:02", on this Mac's clock. */
export function momentSaid(at: number): string {
  const d = new Date(at);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** What kind of thing an inbox row is, by the first part of its kind. */
const THINGS: Record<string, string> = {
  mail: 'a mail',
  message: 'a message',
  event: 'an event in your calendar',
  reminder: 'a reminder',
  page: 'a page it watches',
  question: 'a question to you',
  effect: 'something it did or asked',
  nudge: 'what you pressed',
  schedule: 'a schedule',
  weather: 'the weather',
};

const thingOf = ({ kind }: InboxItem): string => kind.split('.')[0];

/** Whether somebody sent it, so that it is told with who that was. */
const isSent = (item: InboxItem): boolean => ['mail', 'message'].includes(thingOf(item));

/** The sender that is written on it, as long as that is a mere address: a name before it could say anything. */
function claimedSender({ data }: InboxItem): string | undefined {
  const from = (data as { from?: unknown } | null | undefined)?.from;
  return typeof from === 'string' && isMailAddress(from) ? from : undefined;
}

/** Who a mail or a message is from. When code can't stand behind anybody, it is only what is written on it. */
function senderOf(item: InboxItem): string {
  if (item.who) return `from ${item.who === 'owner' ? 'you' : named(item.who)}`;
  const claimed = claimedSender(item);
  return claimed ? `that says it is from ${claimed}` : `from ${named('unknown')}`;
}

/** What woke a job, in words that code makes: never the subject, which a stranger wrote. */
export function thingSaid(item: InboxItem): string {
  const sender = isSent(item) ? ` ${senderOf(item)}` : '';
  return `${THINGS[thingOf(item)] ?? 'something that happened'}${sender}, ${momentSaid(item.at)}`;
}

/**
 * The writers thingSaid() names. The label of a mail has only the domain when nothing proves who there wrote it, and
 * then the address says that too.
 */
function writersSaid(item: InboxItem): Writer[] {
  if (!isSent(item)) return [];
  const { who } = item;
  if (!who) return claimedSender(item) ? [] : ['unknown'];
  return who.startsWith('mail:') ? [who, `domain:${who.slice(who.lastIndexOf('@') + 1)}`] : [who];
}

/**
 * What led to a card or a question, for the owner to see before they answer: what woke its job, and everybody else whose
 * words are in it. Code makes it from the rows and the label, never from what somebody wrote.
 */
export function becauseOf(job: JobRow | undefined, label: Label): string[] {
  const woke = job ? wokeOf(job) : [];
  const isTold = new Set(woke.flatMap(writersSaid));
  const more = [...new Set(others(label))].filter((writer) => !isTold.has(writer));
  return [
    ...woke.map(thingSaid),
    ...(job && isPartUnread(job, woke) ? [UNREAD] : []),
    ...more.map((writer) => `words from ${named(writer)}`),
  ];
}

/**
 * What a job is about, for the line that says it was given up, and whose words that has in it. Undefined is a job that
 * can't be read.
 */
export function aboutJob(job: JobRow | undefined): { said: string; label: Label } {
  if (!job) return { said: UNREAD, label: UNLABELLED };
  const woke = wokeOf(job);
  const labels = woke.map((item) => item.label);
  const [first, ...more] = isPartUnread(job, woke) ? [...labels, UNLABELLED] : labels;
  if (!first) return { said: `something quail does at set times, ${momentSaid(job.made)}`, label: QUAIL_SAID };
  return { said: woke[0] ? thingSaid(woke[0]) : `${UNREAD}, ${momentSaid(job.made)}`, label: join(first, ...more) };
}

/** What became of an act an earlier try proposed. */
const BECAME: Record<EffectState, (title: string) => string> = {
  waiting: (title) => `Proposed ${title}, which waits for the owner.`,
  held: (title) => `Proposed ${title}, which goes out by itself.`,
  sending: (title) => `Began ${title}.`,
  done: (title) => `Did ${title}.`,
  failed: (title) => `Tried ${title}, which failed.`,
  unknown: (title) => `Tried ${title}. Nobody can tell whether it was done.`,
  declined: (title) => `Proposed ${title}, and the owner said no.`,
  edited: (title) => `Proposed ${title}, which the owner changed.`,
  stopped: (title) => `Proposed ${title}, which the owner stopped.`,
  expired: (title) => `Proposed ${title}, which is over.`,
  undone: (title) => `Did ${title}, which the owner took back.`,
};

const becameOf = ({ state, shown }: EffectRow) => BECAME[state](`“${plainLine(shown.title)}”`);

function didPiece(job: number): Piece[] {
  const all = getDb().prepare('SELECT * FROM effects WHERE job = ? ORDER BY id').all(job).map(parseEffect);
  const [first, ...more] = all.flatMap((e) => (e ? [e.control, e.content] : [UNLABELLED]));
  if (!first) return [];
  const became = all.map((e) => (e ? becameOf(e) : "Something that quail can't read any more."));
  const text = [...became, "Don't do these again."].join('\n');
  return [{ heading: 'What an earlier try did', text, label: join(first, ...more) }];
}

const foundPieces = (job: number): Piece[] =>
  getDb()
    .prepare('SELECT heading, text, label FROM finds WHERE job = ? ORDER BY id')
    .all(job)
    .map(({ heading, text, label }) => ({
      heading: String(heading),
      text: String(text),
      label: parseLabel(String(label)),
    }));

/** What the tries before this one did and found, ready for the first message. A first try has none of it. */
export const beforeOf = ({ id }: JobRow): Piece[] => [...didPiece(id), ...foundPieces(id)];
