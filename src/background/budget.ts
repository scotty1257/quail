import { NUMBERS } from '../autonomy/numbers';
import { getDb } from '../store/db';
import { formatUsd, type RequestCost } from '../util/cost';

/** What work without the owner may cost in a day (docs/superpowers/specs/2026-12-27-assistant/01-core.md, 10.5). */

/** What the money is for. `look`: quail had an idea. `answer`: a person or the owner waits. `sort`: which mail matters. */
export type Use = 'sort' | 'answer' | 'look';

export interface Day {
  /** Dollars since midnight, from `spending`. */
  spent: number;
  /** Requests whose price the provider didn't say. */
  unknown: number;
  /** The setting: assistant.spendPerDay. */
  most: number;
}

/** Whether work of this use may start on a hosted model. Looks stop first, so sorting and answers get the last of it. */
export function mayStart(use: Use, d: Day): boolean {
  const left = d.most - d.spent - d.unknown * NUMBERS.usd.unknown;
  return left > (use === 'look' ? Math.min(NUMBERS.usd.kept, d.most / 4) : 0);
}

/** Live voice has a limit of its own (live.spendPerDay): an hour of talk must not take the mail's money. */
const SPENT = `SELECT coalesce(sum(usd), 0) AS spent, coalesce(sum(unknown), 0) AS unknown
  FROM (SELECT usd, usd IS NULL AS unknown FROM spending WHERE at >= ? AND what <> 'live')`;

/** What work without the owner cost since midnight on this Mac's clock. `most`: assistant.spendPerDay. */
export function dayNow(most: number, now = Date.now()): Day {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  return { ...(getDb().prepare(SPENT).get(midnight) as { spent: number; unknown: number }), most };
}

/** What the owner reads when a run didn't start, or ended, over the day's money. */
export const limitSaid = (most: number): string =>
  `Today's limit of ${formatUsd(most)} for the assistant is used up. It starts again at midnight.`;

const ADD = 'INSERT INTO spending (at, run, what, model, usd) VALUES (?, ?, ?, ?, ?)';

/**
 * Keeps what a request cost. One to a model on this Mac has no cost at all, and gets no row: an empty price stands for
 * "the provider didn't say" and counts as NUMBERS.usd.unknown. A cost that is known in part is two rows, one of each.
 */
export function noteSpent(o: { run?: string; what: string; model: string; cost: RequestCost }, now = Date.now()): void {
  const { costUsd, costUnknown } = o.cost;
  const rows = [...(costUsd === undefined ? [] : [costUsd]), ...(costUnknown ? [null] : [])];
  // Sorting belongs to no run.
  for (const usd of rows)
    getDb()
      .prepare(ADD)
      .run(now, o.run ?? null, o.what, o.model, usd);
}
