import { getDb } from './db';

/**
 * A schedule (src/schedule/): when it runs, what it asks, and how its last run went. Its table is in db.ts. The number
 * is the row's id and what the owner calls it by: AUTOINCREMENT keeps SQLite from giving one out twice, so a number
 * that was read in a list means that schedule or none.
 */
export interface Schedule {
  id: number;
  /** When it runs, as Timing.text writes it. */
  timing: string;
  prompt: string;
  created: number;
  /** When the last run began, ms since the epoch; null before the first. */
  started: number | null;
  /** When that run ended; null while it goes on, and for one that stopped without a word. */
  ended: number | null;
  /** Why it failed; null when it didn't. */
  failure: string | null;
  /** The conversation it saved. */
  session: string | null;
}

const COLUMNS = 'id, timing, prompt, created, started, ended, failure, session';

/**
 * Saves a schedule and returns its number: one no schedule has had, and higher than `above`, the highest one launchd
 * has a file for. That can be higher than any here when the database was started anew.
 */
export function addSchedule(o: { timing: string; prompt: string; above: number }): number {
  const { lastInsertRowid } = getDb()
    .prepare(
      `INSERT INTO schedules (id, timing, prompt, created)
       VALUES (max(coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'schedules'), 0), ?) + 1, ?, ?, ?)`,
    )
    .run(o.above, o.timing, o.prompt, Date.now());
  return Number(lastInsertRowid);
}

/** Every schedule, in the order they were made. */
export const listSchedules = (): Schedule[] =>
  getDb().prepare(`SELECT ${COLUMNS} FROM schedules ORDER BY id`).all() as unknown as Schedule[];

export const scheduleById = (id: number): Schedule | undefined =>
  getDb().prepare(`SELECT ${COLUMNS} FROM schedules WHERE id = ?`).get(id) as unknown as Schedule | undefined;

/** Whether there was one to delete. */
export const deleteSchedule = (id: number): boolean =>
  getDb().prepare('DELETE FROM schedules WHERE id = ?').run(id).changes > 0;

/**
 * Whether a schedule was removed from this database, and not lost with another one. The numbers given out so far don't
 * say: a new database starts above the highest that launchd has a file for, so the lost ones are below that.
 */
export const wasRemoved = (id: number): boolean =>
  getDb().prepare('SELECT 1 FROM deleted_schedules WHERE id = ?').get(id) !== undefined;

/** A run begins: what the one before it came to is no longer the last. */
export function noteStarted(id: number, at = Date.now()): void {
  getDb()
    .prepare('UPDATE schedules SET started = ?, ended = NULL, failure = NULL, session = NULL WHERE id = ?')
    .run(at, id);
}

/** A run has ended. False when its schedule was removed meanwhile. */
export function noteEnded(id: number, run: { failure?: string; session?: string }, at = Date.now()): boolean {
  const { changes } = getDb()
    .prepare('UPDATE schedules SET ended = ?, failure = ?, session = ? WHERE id = ?')
    .run(at, run.failure ?? null, run.session ?? null, id);
  return changes > 0;
}
