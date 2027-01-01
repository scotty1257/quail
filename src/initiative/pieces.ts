import type { Piece } from '../autonomy/background';
import { join, QUAIL_SAID } from '../autonomy/label';
import { MONTHS } from '../autonomy/said';
import { thingSaid } from '../keeper/earlier';
import type { InboxItem, Job } from '../keeper/types';
import { mailIn } from '../mail/data';
import { parseInbox } from '../store/assistant';
import { getDb } from '../store/db';
import { correspondent, type Nudge, nudgesAbout, type Want } from '../store/nudges';
import { headText, inOneLine, plainLine } from '../util/text';
import { isFromAddress, senderOf } from './sender';
import { wishesFor } from './sort';
import type { Tone } from './weigh';

/**
 * The first message of a look into a conversation (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md,
 * 5.2): the new mails, what came before them, the wishes they may meet, what code knows, and what an earlier try did.
 * Security-sensitive: every piece has the label of whose words are in it, what code says stands in pieces of its own
 * under QUAIL_SAID, and nothing a stranger wrote is in a heading but an address that is one.
 */

/** What came before in the thread: the last few, and no more than a long mail. */
const EARLIER_MAILS = 6;
const LONGEST_EARLIER = 8000;
/** The most of one new mail, as the inbox tool shows one. */
const LONGEST_MAIL = 6000;
/** A mail meets one wish at most, and a few are enough to choose from. */
const MOST_WISHES = 3;

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const two = (n: number) => String(n).padStart(2, '0');

/** "Monday 28 December, 09:13", on this Mac's clock. */
export function nowSaid(at: number): string {
  const d = new Date(at);
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The heading of a wish's piece, by which tell() knows the wishes the model was given. Code writes it, never a mail. */
export const wishHeading = (id: number): string => `Wish ${id}`;

/** The wishes a run was given, by their number: only those, so a model can't name one it was never shown. */
export function wishesIn(pieces: readonly Piece[]): number[] {
  return pieces.flatMap(({ heading }) => {
    const m = /^Wish (\d+)$/.exec(heading);
    return m ? [Number(m[1])] : [];
  });
}

const capitalised = (text: string) => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

/** One mail as the model reads it. Its subject and thread stand in the text: whoever sent it wrote those. */
function mailPiece(item: InboxItem, longest: number): Piece {
  const thread = item.thread ? `Thread: ${JSON.stringify(headText(inOneLine(item.thread), 200))}` : '';
  const text = [thread, `Subject: ${item.title}`, headText(item.body ?? '', longest)].filter((part) => part.trim());
  return { heading: `#${item.id}: ${capitalised(thingSaid(item))}`, text: text.join('\n\n'), label: item.label };
}

/** The mails of the thread before the first new one, oldest first. */
const BEFORE = `SELECT * FROM inbox WHERE source = 'mail' AND thread = :thread AND id < :id
  AND kind IN ('mail.new', 'mail.old', 'mail.sent') ORDER BY id DESC LIMIT ${EARLIER_MAILS}`;

/** What came before, as much as fits: the newest of those first in, so a long old mail is the one that is cut. */
function earlierPiece(first: InboxItem): Piece[] {
  if (!first.thread) return [];
  const rows = getDb().prepare(BEFORE).all({ thread: first.thread, id: first.id });
  const items = rows.flatMap((row) => parseInbox(row) ?? []);
  const kept: { item: InboxItem; text: string }[] = [];
  let left = LONGEST_EARLIER;
  for (const item of items) {
    if (left <= 0) break;
    const text = `${capitalised(thingSaid(item))}:\nSubject: ${item.title}\n${headText(item.body ?? '', left)}`;
    left -= text.length;
    kept.unshift({ item, text });
  }
  const [one, ...more] = kept.map(({ item }) => item.label);
  if (!one) return [];
  return [
    {
      heading: 'Earlier in this conversation',
      text: kept.map(({ text }) => text).join('\n\n'),
      label: join(one, ...more),
    },
  ];
}

/** The wishes a mail of this sender may meet, each with the label of the owner's words in it. */
function wishPieces(newest: InboxItem, wishes: readonly Want[], tones: readonly Tone[]): Piece[] {
  const sender = senderOf(newest, tones);
  if (!sender) return [];
  const fitting = new Set(wishesFor(wishes, sender).map(({ id }) => id));
  return wishes
    .filter(({ id }) => fitting.has(id))
    .slice(0, MOST_WISHES)
    .map(({ id, words, label }) => ({
      heading: wishHeading(id),
      text: `Your owner asked to be told: ${plainLine(words)}`,
      label,
    }));
}

/** What code can stand behind about who wrote the newest mail. Only a proven address says whom the owner knows. */
function senderLine(newest: InboxItem): string {
  if (newest.kind === 'mail.sent') return 'Your owner wrote the newest mail, and nobody has answered it.';
  const data = mailIn.safeParse(newest.data).data;
  if (!data?.proven) return 'Nothing proves who sent the newest mail.';
  if (!isFromAddress(newest, data)) {
    const domain = data.from.slice(data.from.lastIndexOf('@') + 1);
    return `Its mail server proves only that the newest mail comes from ${domain}, not who there wrote it.`;
  }
  const known = correspondent(data.from);
  if (!known) return 'Your owner has not written to them before.';
  const last = new Date(known.last);
  const times = known.written === 1 ? 'once' : `${known.written} times`;
  return `Your owner has written to them ${times}, last on ${last.getDate()} ${MONTHS[last.getMonth()]}.`;
}

/** The newest open nudge of the topic that a model wrote: the look that comes now takes its place. */
const toldBefore = (topic: string): Nudge | undefined =>
  nudgesAbout(topic)
    .filter((n) => n.said.by === 'model' && ['new', 'ready', 'shown'].includes(n.state))
    .at(-1);

/** What quail was about to tell, with the label of what it said. Code writes the sentence around it. */
function toldPiece(topic: string): Piece[] {
  const before = toldBefore(topic);
  if (!before) return [];
  return [
    {
      heading:
        'You were about to tell your owner this. What you tell now takes its place. If it still holds, tell it again.',
      text: plainLine(before.title),
      label: before.label,
    },
  ];
}

/**
 * The pieces of a look, in the order of 5.2: the new mails, what came before, a wish, what code knows, what quail was
 * about to say, and what an earlier try did and found (job.before). `mails` are the job's new mails, oldest first.
 * `pressed`: the buttons the owner pressed for this look.
 */
export function piecesFor(
  job: Pick<Job, 'ref' | 'before'>,
  mails: readonly InboxItem[],
  o: { now: number; wishes: readonly Want[]; tones: readonly Tone[]; pressed?: readonly string[] },
): Piece[] {
  const [first] = mails;
  const newest = mails.at(-1);
  if (!first || !newest) return [...job.before];
  const facts = [
    senderLine(newest),
    `It is ${nowSaid(o.now)}.`,
    ...new Set((o.pressed ?? []).map((button) => `Your owner pressed "${button}".`)),
  ];
  return [
    ...mails.map((item) => mailPiece(item, LONGEST_MAIL)),
    ...earlierPiece(first),
    ...wishPieces(newest, o.wishes, o.tones),
    { heading: 'What quail knows', text: facts.join('\n'), label: QUAIL_SAID },
    ...toldPiece(job.ref),
    ...job.before,
  ];
}
