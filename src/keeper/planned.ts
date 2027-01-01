import { WAITS_ALREADY } from '../autonomy/askagain';
import { DONE_OR_NOT } from '../autonomy/epoch';
import { TOO_LATE, waitsForLook } from '../autonomy/run';
import { readEffect } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import { type PlannedSeen, plannedSeen, savePlannedSeen, stillIn } from '../store/planned';
import { newestRow } from './news';
import type { AssistantNotice } from './types';

/**
 * What the owner hears of an act they planned for a time and that did not go out at it. They count on it, so each one
 * that failed, ran out or became a card again is told of once, whoever proposed it. What was held and how far the inbox
 * was read is one row (src/store/planned.ts), so neither a pause nor the end of a quail in between loses one.
 */

/** How late a planned act is when the owner hears that it waits for its source. */
const LATE_MS = 15 * 60_000;

const PLANNED = "SELECT id, due FROM effects WHERE state = 'held' AND not_before IS NOT NULL ORDER BY id";

/**
 * The planned acts with an end since this inbox row. One of which nobody could tell for a while whether it happened was
 * told of then, and the owner may have settled it themselves.
 */
const ENDED = `SELECT e.id, e.state, e.why, e.digest FROM inbox i JOIN effects e ON i.external = 'effect:' || e.id
WHERE i.id > ? AND i.source = 'quail' AND i.rev IN ('failed', 'expired') AND e.state = i.rev
  AND e.not_before IS NOT NULL AND e.decided IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM inbox u WHERE u.source = 'quail' AND u.external = i.external AND u.rev = 'unknown')
ORDER BY i.id`;

const CARD_LIKE = "SELECT id FROM effects WHERE state = 'waiting' AND digest = ? ORDER BY id LIMIT 1";

type Failed = Extract<AssistantNotice, { what: 'failed' }>;

const plannedNow = () =>
  getDb()
    .prepare(PLANNED)
    .all()
    .map((row) => ({ id: Number(row.id), due: Number(row.due) }));

/** The notice about one of them. One that can't be read has no title, and can only be asked for anew. */
function noticeOf(effect: number, how?: Failed['how']): Failed {
  const row = readEffect(effect);
  if (!row) return { what: 'failed', effect, how: 'unreadable' };
  return { what: 'failed', effect, title: row.shown.title, ...(how && { how }) };
}

/**
 * Notes which planned acts are held now, before anything can become of them. The first time it also says from where on
 * there is something to tell, so an update tells of nothing old.
 */
export function watchPlanned(now: number): void {
  inTransaction(() => {
    const seen = plannedSeen();
    const held = plannedNow().map(({ id }) => id);
    const next: PlannedSeen = seen
      ? { ...seen, held: [...new Set([...seen.held, ...held])] }
      : { news: newestRow(), held, late: [], again: [], known: [] };
    savePlannedSeen(next, seen, now);
  });
}

/** What to say of one that ended, or undefined when it was ended on purpose: a stop, or an answer of the owner's own. */
function noticeOfEnd({ id, state, why, digest }: Record<string, unknown>): Failed | undefined {
  const effect = Number(id);
  if (state === 'failed') return noticeOf(effect);
  if (why === TOO_LATE) return noticeOf(effect, 'over');
  if (why === DONE_OR_NOT) return noticeOf(effect, 'replaced');
  if (why !== WAITS_ALREADY) return undefined;
  // It gave way to a card just like it, which is the one to answer now.
  const like = getDb().prepare(CARD_LIKE).get(String(digest));
  return like && noticeOf(Number(like.id), 'again');
}

/** Whether it only waits for its source. Settings that can't be read are said elsewhere, and no reason to say this. */
function isLate(id: number, due: number, now: number): boolean {
  const row = readEffect(id);
  if (!row || now - due < LATE_MS) return false;
  try {
    return waitsForLook(row, now);
  } catch {
    return false;
  }
}

/**
 * What the owner is to be told of now, each once. That it was told is written first, so a notice that throws is lost
 * rather than given again at every pass. `isLooking`: the sources had their time to look since the start or a sleep, so
 * one that still waits for them is late.
 */
export function newsOfPlanned(now: number, isLooking: boolean): Failed[] {
  return inTransaction(() => {
    const seen = plannedSeen();
    if (!seen) return [];
    const ends = getDb()
      .prepare(ENDED)
      .all(seen.news)
      .filter(({ id }) => !seen.known.includes(Number(id)))
      .flatMap((row) => noticeOfEnd(row) ?? [])
      // That it can't be read was said when it was due, and of the card it gave way to, that it asks again.
      .filter(({ effect, how }) => how !== 'unreadable' || !seen.late.includes(effect))
      .filter(({ effect, how }) => how !== 'again' || ![...seen.held, ...seen.again].includes(effect));
    const back = stillIn('waiting', seen.held).map((id) => noticeOf(id, 'again'));
    const held = plannedNow();
    const late = held
      .filter(({ id, due }) => due <= now && !seen.late.includes(id))
      .filter(({ id, due }) => !readEffect(id) || (isLooking && isLate(id, due, now)))
      .map(({ id }) => noticeOf(id, 'late'));
    const idsOf = (notices: readonly Failed[]) => notices.map(({ effect }) => effect);
    const asked = [...ends.filter(({ how }) => how === 'again'), ...back];
    const next: PlannedSeen = {
      news: newestRow(),
      held: held.map(({ id }) => id),
      late: stillIn('held', [...seen.late, ...idsOf(late)]),
      again: stillIn('waiting', [...seen.again, ...idsOf(asked)]),
      known: [],
    };
    savePlannedSeen(next, seen, now);
    return [...ends, ...back, ...late];
  });
}
