import { withdraw } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';

/** The keeper tells of a planned act by it (keeper/planned.ts). */
export const WAITS_ALREADY = 'The same is waiting for you already.';

const ASK_AGAIN = `UPDATE effects SET state = 'waiting', why = :why, due = NULL, decided = NULL, decided_by = NULL,
  decided_on = NULL, grant_id = NULL, changed = :now
WHERE id = :id AND state = 'held'`;

const WAITS_LIKE = `SELECT 1 FROM effects WHERE state = 'waiting' AND digest = (SELECT digest FROM effects WHERE id = ?)`;

const isHeld = (id: number): boolean =>
  getDb().prepare("SELECT 1 FROM effects WHERE id = ? AND state = 'held'").get(id) !== undefined;

/**
 * Makes a held row a card again, with `why` it asks. When a card just like it waits already, that one is enough, and
 * this row is taken back. False when the row is held no longer.
 */
export function askAgain(id: number, why: string, now: number): boolean {
  return inTransaction(() => {
    if (!isHeld(id)) return false;
    if (getDb().prepare(WAITS_LIKE).get(id)) return withdraw(id, WAITS_ALREADY, now);
    return getDb().prepare(ASK_AGAIN).run({ id, why, now }).changes > 0;
  });
}
