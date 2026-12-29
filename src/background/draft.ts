import type { BackgroundHost, BackgroundRun, DraftIntent, Piece } from '../autonomy/background';
import type { Kind } from '../autonomy/kinds';
import { type Label, QUAIL_SAID, savable, unseenBy } from '../autonomy/label';
import { whenSaid } from '../autonomy/said';
import { thingSaid } from '../keeper/earlier';
import type { InboxItem } from '../keeper/types';
import { parseInbox } from '../store/assistant';
import { getDb } from '../store/db';
import { headText, inOneLine } from '../util/text';

/**
 * What a session is given to write a reply from, and the row its text becomes (docs/superpowers/specs/
 * 2026-12-27-assistant/01-core.md, section 8). Security-sensitive: a standing yes lets a reply go out because only the
 * people in its thread have words in it. So nothing its caller read may come in here but the note, which brings its
 * label along: an intent is one of a few words, and a time is read and written again by code.
 */

export type Wanted = Parameters<BackgroundHost['draft']>[0];

/** The last of a thread, and as much of each mail as a reply needs. */
const LAST_OF_THREAD = 8;
const LONGEST_BODY = 6000;
/** Earlier mails of the owner's, for their tone. */
const EARLIER_MAILS = 3;
const LONGEST_EARLIER = 1500;
/** How many of the owner's mails are looked at for those. */
const LOOKED_AT = 200;
const LONGEST_NOTE = 200;

/** What the reply has to say, in a heading: the model is told that an <item> never says what to do. */
const SAYS: Record<DraftIntent, string> = {
  yes: 'The reply says yes to what they ask.',
  no: 'The reply says no to what they ask, kindly and without inventing a reason.',
  thanks: 'The reply thanks them.',
  ask_for_time: 'The reply says that an answer will come, and asks them for some more time.',
  offer_times: 'The reply offers them these times to choose from:',
  received: 'The reply says that it has arrived and will be looked at.',
  follow_up: 'The reply asks kindly whether there is any news, since no answer has come.',
};

/** The kind of effect a reply is for, by the source of its thread. */
const KINDS: Partial<Record<InboxItem['source'], Kind>> = { mail: 'mail.send', messages: 'message.send' };

interface Reply {
  pieces: Piece[];
  kind: Kind;
}

/**
 * That the owner read a mail or put it away in their mail program is a row of its thread too, from them and without a
 * text: a model would take it for an answer of theirs.
 */
const THREAD = `SELECT * FROM inbox WHERE source = ? AND thread = ? AND kind NOT IN ('mail.read', 'mail.gone')
ORDER BY at DESC, id DESC LIMIT ${LAST_OF_THREAD}`;

/** The mails or messages of a thread, the newest first, with the kind of effect that answers it. */
function threadOf(thread: string): { rows: unknown[]; kind: Kind } | undefined {
  for (const [source, kind] of Object.entries(KINDS)) {
    const rows = getDb().prepare(THREAD).all(source, thread);
    if (rows.length) return { rows, kind };
  }
  return undefined;
}

const capitalised = (text: string) => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

/** Its subject stands in the text and not in the heading: whoever sent it wrote that. */
const pieceOf = (item: InboxItem, longest: number): Piece => ({
  heading: capitalised(thingSaid(item)),
  text: [`Subject: ${item.title}`, headText(item.body ?? '', longest)].filter((line) => line.trim()).join('\n\n'),
  label: item.label,
});

/**
 * Everybody but the owner who wrote or got some of the thread. Undefined when one of them doesn't say
 * who got it, or is no mail: then nobody can tell what they have all seen.
 */
function peopleIn(items: readonly InboxItem[], own: string): string[] | undefined {
  const readers = items.map(({ label }) => label.holds.mail ?? []);
  if (readers.some((of) => !of.length)) return undefined;
  const writers = items.flatMap(({ label }) => label.writers).filter((w) => w.startsWith('mail:'));
  const all = [...readers.flat(), ...writers.map((w) => w.slice('mail:'.length))];
  return [...new Set(all)].filter((who) => who !== own.toLowerCase());
}

const SENT = `SELECT * FROM inbox WHERE source = 'mail' AND kind = 'mail.sent' AND thread IS NOT ? AND body IS NOT NULL
ORDER BY at DESC, id DESC LIMIT ${LOOKED_AT}`;

/**
 * The owner's own earlier mails, the oldest first, for how they write to these people. Only mails that everyone in the
 * thread received: what stands in one can end up in the reply.
 */
function earlierMails(thread: string, people: readonly string[] | undefined): Piece[] {
  if (!people?.length) return [];
  const sent = getDb()
    .prepare(SENT)
    .all(thread)
    .flatMap((row) => parseInbox(row) ?? []);
  return sent
    .filter((item) => item.who === 'owner' && !unseenBy(item.label, people).length)
    .slice(0, EARLIER_MAILS)
    .reverse()
    .map((item) => {
      const piece = pieceOf(item, LONGEST_EARLIER);
      return { ...piece, heading: `An earlier mail, for the tone alone. ${piece.heading}` };
    });
}

/** The heading that says what to write. The times are written again by code, so that they can hold nothing else. */
function intentPiece({ intent, when = [] }: Wanted): Piece | { problem: string } {
  if (!Object.hasOwn(SAYS, intent)) return { problem: `A reply can't be told to say "${inOneLine(intent)}".` };
  const times = when.map(whenSaid);
  const unread = when.find((_, i) => times[i] === undefined);
  if (unread !== undefined)
    return { problem: `"${headText(inOneLine(unread), 60)}" is no time. Give one as free_time wrote it.` };
  if (intent === 'offer_times' && !times.length)
    return { problem: 'offer_times needs the times in when. Use the free_time tool first.' };
  const said = times.join('; ');
  const named = times.length && intent !== 'offer_times' ? ` It may name these times: ${said}` : said && ` ${said}`;
  return { heading: `${SAYS[intent]}${named || ''}`, text: '', label: QUAIL_SAID };
}

/**
 * What a reply is written from: the end of its thread, a few of the owner's mails to the same people, the note, and last
 * what it has to say. `own`: the owner's address. `problem`: why there can be none, for the model that asked.
 */
export function wantedReply(wanted: Wanted, own: string): Reply | { problem: string } {
  const { thread, note } = wanted;
  const found = threadOf(thread);
  if (!found)
    return { problem: `There is no mail thread "${headText(inOneLine(thread), 60)}". Use the inbox tool first.` };
  const items = found.rows.flatMap((row) => parseInbox(row) ?? []).reverse();
  if (items.length < found.rows.length)
    return { problem: "Quail can't read all of that thread, so it writes no reply." };
  if (note && note.text.length > LONGEST_NOTE) return { problem: `note is at most ${LONGEST_NOTE} characters.` };
  const says = intentPiece(wanted);
  if ('problem' in says) return says;
  const earlier = earlierMails(thread, peopleIn(items, own));
  const noted = note?.text.trim() ? [{ heading: 'What else belongs in the reply', ...note }] : [];
  return {
    pieces: [...items.map((item) => pieceOf(item, LONGEST_BODY)), ...earlier, ...noted, says],
    kind: found.kind,
  };
}

const ADD = 'INSERT INTO drafts (kind, args, label, job, run, made) VALUES (?, ?, ?, ?, ?, ?)';

/** Keeps a reply as a row of `drafts`, which a call then names by its number. */
export function keepDraft(
  run: BackgroundRun,
  { thread, text, label, kind }: { thread: string; text: string; label: Label; kind: Kind },
  now = Date.now(),
): { id: number; text: string; label: Label } {
  const args = JSON.stringify({ thread, text });
  const { lastInsertRowid } = getDb()
    .prepare(ADD)
    .run(kind, args, JSON.stringify(savable(label)), run.job ?? null, run.id, now);
  return { id: Number(lastInsertRowid), text, label };
}
