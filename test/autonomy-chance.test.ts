import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Span, untilOf } from '../src/autonomy/chance';
import { OWNER_SAID } from '../src/autonomy/label';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { realTempDir } from './helpers';

/*
 * From when on a thing is no use. A yes that was still offered has to be one that can be carried out, so these go all the
 * way to the claim, half a minute into 14:00 on 27 December.
 */

const at = (day: number, hour = 0, minute = 0, second = 0) => new Date(2026, 11, day, hour, minute, second);
const NOW = at(27, 14, 0, 30).getTime();

const timed = (day: number, hour: number, minute = 0, lasts = 60): Span => ({
  start: at(day, hour, minute),
  end: at(day, hour, minute + lasts),
  allDay: false,
});
const wholeDay = (day: number): Span => ({ start: at(day), end: at(day + 1), allDay: true });

beforeEach(() => vi.stubEnv('QUAIL_DB', join(realTempDir('chance'), 'quail.db')));
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

let count = 0;
/** Whether what the owner says yes to now, with this end to its use, is still done. */
function isDone(until: number): boolean {
  count++;
  const shown = { title: `Add an event ${count}`, rows: [] };
  const row = store.proposeRow(
    { kind: 'event.add', scope: 'calendar:Quail', recipients: [], shown, until },
    {
      ...{ tool: 'reminders', args: {}, key: `key ${count}`, cause: `call:${count}`, model: 'ornith', origin: 'chat' },
      ...{ control: OWNER_SAID, content: OWNER_SAID, state: 'held', by: 'owner', due: NOW },
    },
    NOW,
  );
  return getDb().prepare(store.CLAIM).run({ id: row.id, now: NOW }).changes === 1;
}

describe('a yes in time', () => {
  it.each<[string, Span, Span?]>([
    ['adds an event of this very minute', timed(27, 14)],
    ['adds an all-day event for today', wholeDay(27)],
    ['moves an appointment that was missed', timed(28, 10), timed(26, 10)],
    ['makes a running meeting longer', timed(27, 13, 0, 120), timed(27, 13)],
    ['moves a day that has passed to today', wholeDay(27), wholeDay(25)],
    // The end of a whole day may be given as that day itself.
    ['changes an all-day event of today', { ...wholeDay(27), end: at(27) }, wholeDay(27)],
  ])('%s', (_, to, old) => expect(isDone(untilOf(to, old))).toBe(true));
});

describe('a yes too late', () => {
  it.each<[string, Span, Span?]>([
    ['adds nothing a minute after it began', timed(27, 13, 59)],
    ['adds no all-day event for yesterday', wholeDay(26)],
    ['moves nothing to a time that has passed', timed(27, 13, 30), timed(27, 10)],
    ['makes no meeting end before now', timed(27, 13, 0, 50), timed(27, 13)],
    ['moves no day to one that has passed', wholeDay(26), wholeDay(26)],
  ])('%s', (_, to, old) => expect(isDone(untilOf(to, old))).toBe(false));
});

it('counts a day until its midnight, also when the clocks change on it', () => {
  vi.stubEnv('TZ', 'Europe/Stockholm');
  const day = new Date(2026, 9, 25);
  const next = new Date(2026, 9, 26);
  expect(untilOf({ start: day, end: next, allDay: true })).toBe(next.getTime());
  expect(next.getTime() - day.getTime()).toBe(25 * 3_600_000);
});
