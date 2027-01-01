import { z } from 'zod';
import { putStateRow, stateRows } from './assistant';
import { jsonOf } from './columns';
import { getDb, inTransaction } from './db';

/**
 * What the owner was told of acts that were to go out at a set time (`not_before`): one row of `assistant_state`. An act
 * that becomes a card again loses its `due` and its `decided`, so its own row can't say that somebody counted on it.
 */

const NAME = 'told:planned';
const IDS = z.array(z.int());
const SEEN = jsonOf(z.object({ news: z.int(), held: IDS, late: IDS, again: IDS, known: IDS }));

export interface PlannedSeen {
  /** The newest inbox row that was looked at, for the ends that have one. */
  news: number;
  /** The planned acts that were held: one that is a card now has come back. */
  held: number[];
  /** The held ones whose owner was told that they are late, or can't be read. */
  late: number[];
  /** The cards that came back, and whose owner knows that. */
  again: number[];
  /** The ones that ended under the owner's own press, which has told them. */
  known: number[];
}

/** Undefined before the first keeper, and when the row can't be read: both begin anew and tell of nothing old. */
export const plannedSeen = (): PlannedSeen | undefined => SEEN.safeParse(stateRows([NAME]).get(NAME)?.value).data;

/** Writes it when it is another than `before`: the keeper asks every few seconds. */
export function savePlannedSeen(seen: PlannedSeen, before: PlannedSeen | undefined, now: number): void {
  const value = JSON.stringify(seen);
  if (value !== JSON.stringify(before)) putStateRow(NAME, value, now);
}

const stateOf = (id: number): unknown => getDb().prepare('SELECT state FROM effects WHERE id = ?').get(id)?.state;

/** Which of these are still in this state. */
export const stillIn = (state: 'waiting' | 'held', ids: readonly number[]): number[] =>
  [...new Set(ids)].filter((id) => stateOf(id) === state);

/** Notes that what just came of a planned act is the answer to the owner's own press, so no notice says it again. */
export function ownerKnowsOf(id: number, now: number): void {
  inTransaction(() => {
    const seen = plannedSeen();
    if (!seen) return;
    const state = stateOf(id);
    const held = seen.held.filter((other) => other !== id);
    if (state === 'waiting') savePlannedSeen({ ...seen, held, again: [...seen.again, id] }, seen, now);
    if (state === 'failed' || state === 'expired')
      savePlannedSeen({ ...seen, held, known: [...seen.known, id] }, seen, now);
  });
}

/** The planned acts that wait as cards again, told of or not yet: the owner counts on them. */
export function cardsThatCameBack(): number[] {
  const { held = [], again = [] } = plannedSeen() ?? {};
  return stillIn('waiting', [...held, ...again]);
}
