import { withdraw } from '../store/assistant';
import { EMPTIED, NO_ARGS, THROWN_AWAY } from '../store/assistant-schema';
import { deleteSessionsById, getDb, inTransaction } from '../store/db';
import { dropNudge } from '../store/nudges';
import { plainLine } from '../util/text';

/**
 * Clears away what quail made of mails it is to have no more (unread.ts): the lines, their notifications, the cards that
 * went nowhere, the drafts, and the conversations of the looks that read them. What was sent or done keeps its receipt.
 * Security-sensitive: what stays here is text the owner was told is gone. A look that runs meanwhile still has it in
 * memory, in this process or another, so its job is marked, and the look clears up after itself (look.ts).
 */

/** In place of what a look said. On a job that isn't over it also says that the look has to clear up after itself. */
const FORGOTTEN = 'Quail threw away what this had read.';
/** What the owner reads on a card that goes because of it. */
export const NOT_THIS_PERSON = "You said quail shouldn't read their mail.";
/** The title of a line whose mail nobody names any more. */
const NO_TITLE = "Mail quail doesn't read";

const json = (ids: readonly unknown[]): string => JSON.stringify(ids);
const among = (name: string) => `(SELECT value FROM json_each(:${name}))`;

/** The cards of these looks that the owner has not said yes to, which go. Theirs is another's to judge (unread.ts). */
const UNDECIDED = `SELECT id FROM effects WHERE (job IN ${among('looks')} OR cause IN ${among('causes')})
  AND (state = 'waiting' OR (state = 'held' AND decided_by = 'grant'))`;

/** Those that ended and never did anything. One that failed stays: the owner may want to ask for it again. */
const CAME_TO_NOTHING = `SELECT id, json_extract(shown, '$.title') AS title FROM effects
  WHERE (job IN ${among('looks')} OR cause IN ${among('causes')}) AND state IN ('expired', 'declined', 'edited', 'stopped')
    AND json_valid(shown)`;

function emptyCards(looks: string, causes: string): void {
  const db = getDb();
  const cards = db.prepare(CAME_TO_NOTHING).all({ looks, causes });
  const ids = json(cards.map(({ id }) => id));
  const titles = json(cards.map(({ title }) => title));
  db.prepare(`UPDATE effects SET args = :none, shown = :shown WHERE id IN ${among('ids')}`).run({
    none: NO_ARGS,
    shown: EMPTIED,
    ids,
  });
  db.prepare(
    `UPDATE inbox SET title = :title WHERE source = 'quail' AND external IN (SELECT 'effect:' || value FROM json_each(:ids))`,
  ).run({ title: THROWN_AWAY, ids });
  // A notification that cards wait has the title of one of them, and not its number.
  db.prepare(
    `UPDATE notices SET notice = json_remove(notice, '$.title') WHERE json_valid(notice)
       AND (json_extract(notice, '$.effect') IN ${among('ids')}
         OR (json_extract(notice, '$.what') = 'waiting' AND json_extract(notice, '$.title') IN ${among('titles')}))`,
  ).run({ ids, titles });
}

function emptyLines(lines: string, title: string, now: number): void {
  const db = getDb();
  db.prepare(
    `UPDATE nudges SET title = :title, body = '', about = NULL, trimmed = :now WHERE id IN ${among('lines')}`,
  ).run({ lines, title, now });
  db.prepare(
    `UPDATE notices SET notice = json_set(notice, '$.title', :title, '$.text', '')
     WHERE json_valid(notice) AND json_extract(notice, '$.nudge') IN ${among('lines')}`,
  ).run({ lines, title });
}

/** Deletes the conversations, finds and drafts of looks, and what they said at their end. */
function emptyLooks(looks: string): void {
  const db = getDb();
  const sessions = db
    .prepare(
      `SELECT s.id FROM sessions s JOIN runs r ON r.session = s.uid
       WHERE s.purpose IS NOT NULL AND r.job IN ${among('looks')}`,
    )
    .all({ looks });
  deleteSessionsById(sessions.map(({ id }) => String(id)));
  db.prepare(`DELETE FROM finds WHERE job IN ${among('looks')}`).run({ looks });
  // What still waits, or has begun, is performed from its draft.
  db.prepare(
    `DELETE FROM drafts WHERE job IN ${among('looks')} AND id NOT IN (
       SELECT json_extract(args, '$.draft') FROM effects
       WHERE state IN ('waiting', 'held', 'sending', 'unknown', 'failed') AND json_valid(args)
         AND json_extract(args, '$.draft') IS NOT NULL)`,
  ).run({ looks });
  db.prepare(`UPDATE runs SET said = NULL, problem = NULL WHERE job IN ${among('looks')}`).run({ looks });
  // One that nobody has begun has nothing to clear away.
  db.prepare(
    `UPDATE jobs SET said = :said WHERE id IN ${among('looks')} AND NOT (state = 'waiting' AND tries = 0)`,
  ).run({ looks, said: FORGOTTEN });
}

/** Ends these lines with their cards, and empties them and all that these looks left, by the ids of their jobs. */
export function throwAway(
  o: {
    looks: readonly number[];
    lines: readonly number[];
    /** Jobs that are no looks, such as a mission's step: what they read goes, and their cards are theirs to end. */
    read?: readonly number[];
    title?: string;
  },
  now: number,
): void {
  inTransaction(() => {
    const db = getDb();
    const [looks, lines] = [json(o.looks), json(o.lines)];
    for (const id of o.lines) dropNudge(id, NOT_THIS_PERSON, now);
    const causes = json(
      db
        .prepare(`SELECT cause FROM nudges WHERE cause IS NOT NULL AND id IN ${among('lines')}`)
        .all({ lines })
        .map(({ cause }) => cause),
    );
    for (const { id } of db.prepare(UNDECIDED).all({ looks, causes })) withdraw(Number(id), NOT_THIS_PERSON, now);
    emptyCards(looks, causes);
    emptyLines(lines, plainLine(o.title ?? NO_TITLE), now);
    emptyLooks(json([...o.looks, ...(o.read ?? [])]));
  });
}

/** Whether the owner had quail forget what a look read, since it began or since a try that was cut off. */
export const isForgotten = (job: number | undefined): boolean =>
  job !== undefined &&
  getDb().prepare('SELECT 1 FROM jobs WHERE id = ? AND said = ?').get(job, FORGOTTEN) !== undefined;

/** Clears away what a look still wrote after that. */
export function clearLook(job: number, now: number): void {
  const lines = getDb()
    .prepare('SELECT n.id FROM nudges n JOIN runs r ON r.id = n.run WHERE r.job = ?')
    .all(job)
    .map(({ id }) => Number(id));
  throwAway({ looks: [job], lines }, now);
}

/** A try that begins anew reads only what is there now. */
export const beginAnew = (job: number): void =>
  void getDb().prepare('UPDATE jobs SET said = NULL WHERE id = ? AND said = ?').run(job, FORGOTTEN);

/** Whether quail still has the text of a mail it has in memory. */
export const hasText = (inbox: number): boolean =>
  getDb().prepare('SELECT 1 FROM inbox WHERE id = ? AND trimmed IS NULL').get(inbox) !== undefined;
