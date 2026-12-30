import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { NUMBERS } from '../autonomy/numbers';
import { keptDir } from '../paths';
import { ofLiveMission } from '../store/assistant';
import { deleteSessionsById, getDb, inTransaction } from '../store/db';

/** What is cleared away once a day: step 10 of a pass (12.3 of the assistant's core spec). */

const DAY_MS = 24 * 3_600_000;
/** How long the copies are kept that an Undo needs, and what the assistant's work cost. */
const KEPT_DAYS = 90;
const SPENDING_DAYS = 400;
/** How long a thing of the calendar keeps the number it was shown to the model with. */
const SEEN_DAYS = 30;

const daysAgo = (days: number, now: number) => now - days * DAY_MS;

/**
 * Empties the text of old mails, events and messages. The title stays, for the list of what quail did. One that a
 * mission still goes on with stays whole.
 */
export function emptyOldInbox(now: number): void {
  const old = getDb().prepare('SELECT id FROM inbox WHERE trimmed IS NULL AND got < ?');
  const empty = getDb().prepare('UPDATE inbox SET body = NULL, data = NULL, trimmed = :now WHERE id = :id');
  inTransaction(() => {
    for (const row of old.all(daysAgo(NUMBERS.keepDays, now))) {
      const id = Number(row.id);
      if (!ofLiveMission(id)) empty.run({ id, now });
    }
  });
}

/** Deletes the assistant's own old conversations, but not one that an effect came from: its card links there. */
export function deleteOldRuns(now: number): void {
  const old = getDb()
    .prepare(
      `SELECT id FROM sessions WHERE purpose IS NOT NULL AND updated < ? AND pinned_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM effects WHERE effects.session = sessions.uid)`,
    )
    .all(daysAgo(NUMBERS.keepDays, now));
  deleteSessionsById(old.map(({ id }) => String(id)));
}

/** Deletes the copies of files that nothing can be undone with any more. */
export function deleteOldCopies(now: number): void {
  let names: string[];
  try {
    names = readdirSync(keptDir());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  for (const path of names.map((name) => join(keptDir(), name)))
    if (statSync(path).mtimeMs < daysAgo(KEPT_DAYS, now)) rmSync(path, { recursive: true, force: true });
}

export function deleteOldSpending(now: number): void {
  getDb().prepare('DELETE FROM spending WHERE at < ?').run(daysAgo(SPENDING_DAYS, now));
}

/** Deletes what the tries of a job had found once it has ended. It goes with the job's end; this is for a crash. */
export function deleteOldFinds(): void {
  getDb().exec("DELETE FROM finds WHERE job NOT IN (SELECT id FROM jobs WHERE state IN ('waiting', 'running'))");
}

/**
 * Deletes the numbers of events and reminders that no model was shown for a while, but for those that an act which
 * hasn't ended names. Which argument holds one is the tool's to know, so any that is such a number counts.
 */
export function deleteOldNumbers(now: number): void {
  getDb()
    .prepare(
      `DELETE FROM seen WHERE at < ? AND id NOT IN (
         SELECT j.atom FROM effects e, json_tree(CASE WHEN json_valid(e.args) THEN e.args ELSE '{}' END) j
         WHERE e.state IN ('waiting', 'held', 'sending', 'unknown') AND j.type = 'integer')`,
    )
    .run(daysAgo(SEEN_DAYS, now));
}

/**
 * Empties what a nudge that is over said: its text and the events it was about. Its title, topic, times and what the
 * owner did with it stay, since the rules learn from them. What `said` holds is the model's judgement, no words of the
 * mail, so it stays too.
 */
export function trimOldNudges(now: number): void {
  getDb()
    .prepare(
      `UPDATE nudges SET body = '', about = NULL, trimmed = :now
       WHERE trimmed IS NULL AND state IN ('ended', 'silent') AND changed < :before`,
    )
    .run({ now, before: daysAgo(NUMBERS.keepDays, now) });
}

/** Deletes old rows of `notices`: only the day's limit and the ten minutes between two read them. */
export function deleteOldNotices(now: number): void {
  getDb().prepare('DELETE FROM notices WHERE made < ?').run(daysAgo(NUMBERS.keepDays, now));
}
