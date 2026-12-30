import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Json } from '../src/autonomy/digest';
import { QUAIL_SAID } from '../src/autonomy/label';
import { fromStamp } from '../src/calendar';
import {
  acceptedOf,
  agendaDiff,
  agendaNow,
  type CalendarSeen,
  type Guest,
  isBusyAt,
  isStill,
  type Meeting,
  nextSoon,
  openReminders,
  type RemindersSeen,
  remindersDiff,
  soonRows,
} from '../src/keeper/agenda';
import { configPath } from '../src/paths';
import { addToInbox } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { realTempDir } from './helpers';

/** What the calendar was, what it is, and what that says: the part of the calendar source that needs no Calendar. */

// Also here, not only before each test: the times below are made while the file loads.
vi.stubEnv('TZ', 'Europe/Stockholm');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A time of a day in December 2026, on this Mac's clock. */
const on = (day: number, hour = 0, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const NOW = on(28, 12);

type Seen = Omit<Meeting, 'rev'>;
/** A visit to the dentist on Tuesday at 14:00, unless it says otherwise. */
const dentist = (over: Partial<Seen> = {}): Seen => {
  const start = over.start ?? on(29, 14);
  return {
    ...{ external: 'D', title: 'Dentist', place: 'Kungsgatan 12', start, end: start + HOUR },
    ...{ allDay: false, accepted: true, people: [], free: false },
    ...over,
  };
};

beforeEach(() => {
  vi.stubEnv('TZ', 'Europe/Stockholm');
  vi.stubEnv('QUAIL_DB', join(realTempDir('agenda'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('agenda-config'));
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

/** What a look has of an event whose guests it couldn't read. */
const unread: Partial<Seen> = { accepted: undefined, people: undefined, guestsUnread: true };

/** Looks one after the other, a minute apart. Gives the window after each, and all rows as the inbox took them. */
function looks(...all: readonly (readonly Seen[])[]) {
  let window: Meeting[] = [];
  const windows: Meeting[][] = [];
  const rows = all.flatMap((seen, i) => {
    const looked = NOW + i * MINUTE;
    const found = agendaDiff(window, seen, looked, looked);
    window = found.window;
    windows.push(window);
    // The inbox takes a name once, so a row that shared its name with another would be lost.
    return found.rows.filter((row) => addToInbox({ ...row, label: QUAIL_SAID }, looked));
  });
  return { windows, window, rows, kinds: rows.map(({ kind }) => kind) };
}

const names = (window: readonly Meeting[]) => window.map(({ external }) => external);
const dataOf = (row: { data?: Json }) => row.data as { now: Meeting | null; was: Meeting | null; start?: string };

describe('what differs between two looks', () => {
  it('is a row for each move, also back to where it was', () => {
    const [a, b] = [dentist(), dentist({ start: on(29, 15) })];
    const { rows, kinds } = looks([a], [b], [a], [b]);
    expect(kinds).toEqual(['event.new', 'event.changed', 'event.changed', 'event.changed']);
    expect(rows.map((row) => dataOf(row).now?.start)).toEqual([a.start, b.start, a.start, b.start]);
    expect(rows.map((row) => dataOf(row).was?.start)).toEqual([undefined, a.start, b.start, a.start]);
  });

  it('is a row for one that is new, gone, and there again', () => {
    const { rows, kinds, window } = looks([dentist()], [], [dentist()]);
    expect(kinds).toEqual(['event.new', 'event.gone', 'event.new']);
    expect(dataOf(rows[1])).toMatchObject({ now: null, was: { title: 'Dentist' } });
    expect(rows[1]).toMatchObject({ source: 'calendar', external: 'D', title: 'Dentist', at: NOW + MINUTE });
    expect(window).toHaveLength(1);
  });

  it('gives an event a new rev with each change and none without, so what was said of it ends', () => {
    const { windows } = looks(
      [dentist()],
      [dentist()],
      [dentist({ place: 'Drottninggatan 3' })],
      [dentist({ place: 'Drottninggatan 5' })],
    );
    const revs = windows.map(([{ rev }]) => rev);
    expect(revs).toEqual([NOW, NOW, NOW + 2 * MINUTE, NOW + 3 * MINUTE].map(String));
    const now = (i: number) => new Map(windows[i].map((m) => [m.external, m]));
    const saidThen = { events: [{ external: 'D', rev: revs[2] }] };
    expect(isStill(saidThen, now(2))).toBe(true);
    expect(isStill(saidThen, now(3))).toBe(false);
  });

  it.each<[string, Partial<Seen>]>([
    ['title', { title: 'Dentist, Dr. Lind' }],
    ['length', { end: on(29, 16) }],
    ['day without a time', { allDay: true }],
    ['answer', { accepted: false }],
    ['guests', { people: ['ana@example.com'] }],
    ['time that is shown as free', { free: true }],
  ])('sees another %s', (_, over) => {
    expect(looks([dentist()], [dentist(over)]).kinds).toEqual(['event.new', 'event.changed']);
  });

  it('is nothing for an event that is over, and a row for one that was taken out while it went on', () => {
    const one = dentist({ start: NOW - HOUR, end: NOW + MINUTE });
    expect(looks([one], []).kinds).toEqual(['event.new']);
    expect(looks([{ ...one, external: 'E', end: NOW + 2 * MINUTE }], []).kinds).toEqual(['event.new', 'event.gone']);
  });

  it('has the start in the form of a receipt beside the milliseconds', () => {
    const { rows } = looks(
      [dentist()],
      [dentist({ start: on(30, 9, 30) })],
      [dentist({ start: on(31), allDay: true })],
    );
    expect(rows.map((row) => dataOf(row).start)).toEqual([
      '2026-12-29 14:00:00',
      '2026-12-30 09:30:00',
      '2026-12-31 00:00:00',
    ]);
    for (const row of rows) expect(fromStamp(dataOf(row).start ?? '')?.getTime()).toBe(dataOf(row).now?.start);
  });

  const ana = { accepted: true, people: ['ana@example.com'] };

  it('takes guests that couldn’t be read this time for no change, unless something else changed', () => {
    const same = looks([dentist({ people: ['ana@example.com'] })], [dentist(unread)]);
    expect(same.kinds).toEqual(['event.new']);
    expect(same.window[0]).toMatchObject({ accepted: true, people: ['ana@example.com'], rev: String(NOW) });

    // Whoever invited the owner can write another place in it, so an answer to the old one doesn't stand for it.
    const other = looks([dentist({ external: 'E' })], [dentist({ external: 'E', ...unread, place: 'Elsewhere 1' })]);
    expect(other.kinds).toEqual(['event.new', 'event.changed']);
    expect(other.window[0].accepted).toBeUndefined();
  });

  it('takes guests that could be read only now for no change either', () => {
    const { kinds, window } = looks([dentist(unread)], [dentist(ana)]);
    expect(kinds).toEqual(['event.new']);
    expect(window[0]).toMatchObject({ ...ana, rev: String(NOW) });
  });

  it('is one row for a move that was seen without the guests, and what is said of it stands when they are read', () => {
    const moved = { start: on(29, 15) };
    const { kinds, window } = looks(
      [dentist(ana)],
      [dentist({ ...moved, ...unread })],
      [dentist({ ...moved, ...ana })],
    );
    expect(kinds).toEqual(['event.new', 'event.changed']);
    expect(window[0]).toMatchObject({ ...ana, rev: String(NOW + MINUTE) });
  });

  it.each<[string, Partial<Seen>, Partial<Seen>]>([
    ['the first, when who comes was known', { ...ana, accepted: undefined }, ana],
    [
      'the first, when a guest has no address',
      { accepted: undefined, people: undefined },
      { accepted: false, people: undefined },
    ],
    ['another, when a guest has no address', { people: undefined }, { accepted: false, people: undefined }],
  ])('is a row for the owner’s answer: %s', (_, before, after) => {
    expect(looks([dentist(before)], [dentist(after)]).kinds).toEqual(['event.new', 'event.changed']);
  });
});

// namesOf() of src/calendar.ts numbers two events with one uid by the order of the list, whichever calendar they are in.
describe('two events with one uid', () => {
  const at = (hour: number, external: string, over: Partial<Seen> = {}) =>
    dentist({ external, start: on(28, hour), ...over });

  it('keep their names when the first is taken out', () => {
    const { rows, windows } = looks([at(14, 'X'), at(16, 'X#2')], [at(16, 'X')], [at(16, 'X')]);
    expect(rows.map(({ kind, external }) => [kind, external])).toEqual([
      ['event.new', 'X'],
      ['event.new', 'X#2'],
      ['event.gone', 'X'],
    ]);
    expect(windows.slice(1).map(names)).toEqual([['X#2'], ['X#2']]);
    expect(windows[2][0].rev).toBe(windows[0][1].rev);
  });

  it('are no news when the first is over, or only their order is another', () => {
    const first = at(11, 'X', { end: NOW + MINUTE });
    expect(looks([first, at(16, 'X#2')], [at(16, 'X')]).kinds).toEqual(['event.new', 'event.new']);
    const [y, z] = [at(14, 'Y'), at(16, 'Y#2')];
    expect(
      looks(
        [y, z],
        [
          { ...z, external: 'Y' },
          { ...y, external: 'Y#2' },
        ],
      ).kinds,
    ).toEqual(['event.new', 'event.new']);
  });

  it('say which of them moved, also when that put it behind the other', () => {
    const { rows } = looks([at(14, 'X'), at(16, 'X#2')], [at(16, 'X'), at(17, 'X#2')]);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ kind: 'event.changed', external: 'X' });
    expect(dataOf(rows[2])).toMatchObject({ was: { start: on(28, 14) }, now: { start: on(28, 17) } });
  });

  it('never take one that is over for one that moved while another could have', () => {
    const { rows } = looks(
      [at(11, 'X', { end: NOW + MINUTE }), at(14, 'X#2')],
      [at(12, 'X', { start: on(28, 12, 10) })],
    );
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ kind: 'event.changed', external: 'X#2' });
  });

  it('are told apart by their titles before their times', () => {
    const { rows } = looks(
      [at(14, 'X', { title: 'One' }), at(16, 'X#2', { title: 'Two' })],
      [at(15, 'X', { title: 'Two' }), at(18, 'X#2', { title: 'One' })],
    );
    const moves = rows.slice(2).map((row) => [row.external, dataOf(row).was?.title, dataOf(row).now?.title]);
    expect(moves).toEqual([
      ['X#2', 'Two', 'Two'],
      ['X', 'One', 'One'],
    ]);
  });

  it('keep their names when the first is taken out just when the guests can’t be read', () => {
    const elsewhere = { place: 'Elsewhere 1' };
    const { rows, window } = looks([at(14, 'X'), at(14, 'X#2', elsewhere)], [at(14, 'X', { ...elsewhere, ...unread })]);
    expect(rows.slice(2).map(({ kind, external }) => [kind, external])).toEqual([['event.gone', 'X']]);
    expect(names(window)).toEqual(['X#2']);
  });

  describe('that differ in their guests alone', () => {
    // The owner's own, and the one in a calendar that somebody shares with them.
    const ana = ['ana@example.com'];
    const [own, shared] = [at(14, 'X', { people: ana }), at(14, 'X#2', unread)];
    const answers = (window: readonly Meeting[]) =>
      Object.fromEntries(window.map(({ external, accepted, people }) => [external, [accepted, people]]));

    it.each<[string, Seen]>([
      ['the owner said yes to', own],
      ['has a guest without an address', { ...own, accepted: undefined, people: undefined }],
    ])('keep their names when one that %s is taken out, though the other’s guests can never be read', (_, first) => {
      const { rows, window } = looks([first, shared], [{ ...shared, external: 'X' }], [{ ...shared, external: 'X' }]);
      expect(rows.slice(2).map(({ kind, external }) => [kind, external])).toEqual([['event.gone', 'X']]);
      expect(answers(window)).toEqual({ 'X#2': [undefined, undefined] });
    });

    it.each<[string, boolean | undefined]>([
      ['yes', true],
      ['no', false],
    ])('keep each its answer when Calendar gives them in another order: %s', (_, accepted) => {
      const answered = { ...own, accepted };
      const { kinds, window } = looks(
        [answered, shared],
        [
          { ...shared, external: 'X' },
          { ...answered, external: 'X#2' },
        ],
      );
      expect(kinds).toEqual(['event.new', 'event.new']);
      expect(answers(window)).toEqual({ X: [accepted, ana], 'X#2': [undefined, undefined] });
    });

    const moved = { start: on(28, 17), end: on(28, 18) };
    const read = at(14, 'X#2', { accepted: undefined, people: ana });
    const rowsOf = (rows: readonly { external: string; data?: Json }[]) =>
      Object.fromEntries(rows.map((row) => [row.external, [dataOf(row).was?.accepted, dataOf(row).now?.accepted]]));

    it.each<[string, Seen, boolean]>([
      ['guests can never be read', shared, true],
      ['guests can be read', read, true],
      ['guests can be read, while the owner says no to their own', read, false],
    ])('keep their names when both move at once and the other’s %s', (_, other, accepted) => {
      const now = [
        { ...own, ...moved, accepted },
        { ...other, ...moved },
      ];
      const { rows } = looks([own, other], now);
      expect(rowsOf(rows.slice(2))).toEqual({ X: [true, accepted], 'X#2': [undefined, undefined] });
    });

    it('keep their names when both move at once and Calendar gives them in another order', () => {
      const { rows } = looks(
        [own, shared],
        [
          { ...shared, ...moved, external: 'X' },
          { ...own, ...moved, external: 'X#2' },
        ],
      );
      expect(rowsOf(rows.slice(2))).toEqual({ X: [true, true], 'X#2': [undefined, undefined] });
    });

    it('don’t say the owner’s own is gone when it moved and the other was taken out', () => {
      const { rows } = looks([own, shared], [{ ...own, ...moved }]);
      expect(rows.slice(2).map(({ kind, external }) => [kind, external])).toEqual([
        ['event.changed', 'X'],
        ['event.gone', 'X#2'],
      ]);
    });

    it.each<[string, boolean | undefined]>([
      ['didn’t answer', undefined],
      ['said no to', false],
    ])('aren’t taken for the one the owner said yes to while it may be one they %s', (_, accepted) => {
      const { windows, kinds } = looks(
        [own, { ...read, accepted }],
        [at(14, 'X', unread)],
        [{ ...own, external: 'X' }],
      );
      expect(windows[1].map((m) => m.accepted)).toEqual([accepted]);
      expect(windows[2].map((m) => m.accepted)).toEqual([true]);
      expect(kinds.slice(2)).toEqual(['event.gone', 'event.changed']);
    });
  });

  it('give a third one the name that is free', () => {
    const { window } = looks([at(14, 'X'), at(16, 'X#2')], [at(16, 'X')], [at(15, 'X'), at(16, 'X#2')]);
    expect(names(window)).toEqual(['X', 'X#2']);
    expect(window.map(({ start }) => start)).toEqual([on(28, 15), on(28, 16)]);
  });

  it('leaves a uid alone that reads like such a name', () => {
    // namesOf() ends one of those with #1.
    const { kinds, windows } = looks([at(14, 'X#2#1'), at(15, 'X')], [at(15, 'X')]);
    expect(kinds).toEqual(['event.new', 'event.new', 'event.gone']);
    expect(windows.map(names)).toEqual([['X#2#1', 'X'], ['X']]);
  });

  it('makes a row only for what is really another, in any order and number', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const list = () =>
      Array.from({ length: random(4) }, (_, i) =>
        at(14 + random(4), i ? `X#${i + 1}` : 'X', { place: `${random(2)}` }),
      );
    const says = ({ external: _, ...m }: Seen) => JSON.stringify(m);
    for (let i = 0; i < 2_000; i++) {
      const [before, after] = [list(), list()];
      const { window: was } = agendaDiff([], before, NOW, NOW);
      const { window, rows } = agendaDiff(was, after, NOW + 1, NOW + 1);
      const left = before.map(says);
      const same = after.filter((m) => left.includes(says(m)) && left.splice(left.indexOf(says(m)), 1));
      expect(window.map(({ rev: _, ...m }) => says(m))).toEqual(after.map(says));
      expect(new Set(names(window)).size).toBe(window.length);
      expect(rows).toHaveLength(Math.max(before.length, after.length) - same.length);
    }
  });
});

describe('whether the owner is part of an event', () => {
  const guest = (email: string, status: Guest['status']): Guest => ({ email, status });
  const own = ['me@example.com', 'me@work.example'];

  it.each<[string, readonly Guest[] | undefined, boolean, boolean | undefined]>([
    ['one they made for themselves', [], true, true],
    ['one they said yes to', [guest('ana@example.com', 'accepted'), guest('Me@Work.example', 'accepted')], true, true],
    ['one they said no to', [guest('me@example.com', 'declined')], true, false],
    ['one they haven’t answered', [guest('me@example.com', 'unknown')], true, undefined],
    ['one they may come to', [guest('me@example.com', 'tentative')], true, undefined],
    ['one with guests, but not them', [guest('eve@evil.example', 'accepted')], true, undefined],
    ['one whose guests couldn’t be read', undefined, true, undefined],
    ['one of a calendar they only subscribe to', [], false, undefined],
  ])('is known for %s', (_, guests, writable, expected) => {
    expect(acceptedOf(guests, own, writable)).toBe(expected);
  });
});

describe('a meeting that goes on', () => {
  const meeting = (over: Partial<Seen> = {}): Meeting => ({
    ...dentist({ start: NOW - MINUTE, people: ['ana@example.com'], ...over }),
    rev: '1',
  });

  it('is one with others that the owner said yes to', () => {
    expect(isBusyAt([meeting()], NOW)).toBe(true);
    expect(isBusyAt([meeting({ people: undefined })], NOW)).toBe(true);
    expect(isBusyAt([meeting({ end: NOW - MINUTE + 4 * HOUR })], NOW)).toBe(true);
    expect(isBusyAt([meeting({ start: NOW })], NOW)).toBe(true);
  });

  it.each<[string, Partial<Seen>]>([
    ['that hasn’t begun', { start: NOW + 1 }],
    ['that is over', { end: NOW }],
    ['nobody else comes to', { people: [] }],
    ['the owner hasn’t answered', { accepted: undefined }],
    ['the owner declined', { accepted: false }],
    ['of a whole day', { allDay: true }],
    ['shown as free', { free: true }],
    ['of more than four hours', { end: NOW + 4 * HOUR }],
  ])('is none %s', (_, over) => {
    expect(isBusyAt([meeting(over)], NOW)).toBe(false);
  });
});

describe('an event that is soon', () => {
  const window = (...all: Seen[]): Meeting[] => all.map((m) => ({ ...m, rev: '7' }));
  const soon = (after: number, upTo: number, ...all: Seen[]) =>
    soonRows(window(...all), after, upTo).map(({ rev, at, kind }) => [kind, rev, at]);

  it('is told the evening before, an hour before and a quarter of an hour before, each once', () => {
    const [evening, hour, quarter] = [on(28, 18), on(29, 13), on(29, 13, 45)];
    expect(soon(NOW, evening - 1, dentist())).toEqual([]);
    expect(soon(NOW, evening, dentist())).toEqual([['event.soon', '7|evening', evening]]);
    expect(soon(evening, hour, dentist())).toEqual([['event.soon', '7|hour', hour]]);
    expect(soon(hour, quarter, dentist())).toEqual([['event.soon', '7|quarter', quarter]]);
    expect(soon(quarter, on(29, 14, 30), dentist())).toEqual([]);
    expect(soonRows(window(dentist()), NOW, evening)[0]).toMatchObject({
      ...{ source: 'calendar', external: 'D', title: 'Dentist' },
      data: { now: { external: 'D' }, was: null, start: '2026-12-29 14:00:00', soon: 'evening' },
    });
  });

  it('is told late, with the time it was meant for, but not once it is over', () => {
    const early = dentist({ external: 'E', start: on(29, 8) });
    expect(soon(NOW, on(29, 13, 50), dentist(), early)).toEqual([
      ['event.soon', '7|evening', on(28, 18)],
      ['event.soon', '7|hour', on(29, 13)],
      ['event.soon', '7|quarter', on(29, 13, 45)],
    ]);
  });

  it('is only told the evening before when it lasts all day', () => {
    const day = dentist({ allDay: true, start: on(29), end: on(30) });
    expect(soon(NOW, on(29, 12), day)).toEqual([['event.soon', '7|evening', on(28, 18)]]);
  });

  it('says when the next one is', () => {
    const all = window(dentist(), dentist({ external: 'E', start: on(28, 13, 10) }));
    expect(nextSoon(all, NOW)).toBe(on(28, 12, 10));
    expect(nextSoon(all, on(28, 12, 10))).toBe(on(28, 12, 55));
    expect(nextSoon(all, on(29, 13, 45))).toBeUndefined();
    expect(nextSoon([], NOW)).toBeUndefined();
  });
});

/** Writes the row of a source as the keeper does. */
const keeps = (name: 'calendar' | 'reminders', cursor: unknown, state = 'ok') =>
  getDb()
    .prepare('INSERT OR REPLACE INTO sources (name, state, cursor, looked, changed) VALUES (?, ?, ?, 1, 1)')
    .run(name, state, typeof cursor === 'string' ? cursor : JSON.stringify(cursor));

function settings(text: string) {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), text);
}
const ON = '[assistant]\non = true\n[sources]\ncalendar = true\nreminders = true\n';

describe('the calendar as quail last saw it', () => {
  const window: Meeting[] = [
    { ...dentist(), rev: '1' },
    { ...dentist({ external: 'E', start: on(30, 9), ...unread }), rev: '2' },
  ];
  const seen: CalendarSeen = {
    looked: NOW,
    until: NOW + 60 * 24 * HOUR,
    zone: 'Europe/Stockholm',
    own: [],
    ...{ lost: 0, unreadable: [], held: [] },
    window,
  };
  const always = { from: 0, to: Number.MAX_SAFE_INTEGER };

  beforeEach(() => settings(ON));

  it('is there with the time of that look', () => {
    keeps('calendar', seen);
    expect(agendaNow(always)).toEqual({ looked: NOW, meetings: window });
  });

  it('has only what takes place in the range that is asked for', () => {
    keeps('calendar', seen);
    const found = (from: number, to: number) => agendaNow({ from, to })?.meetings.map(({ external }) => external);
    expect(found(on(29, 14, 59), on(30, 9))).toEqual(['D']);
    expect(found(on(29, 15), on(30, 9, 1))).toEqual(['E']);
    expect(found(on(29, 15), on(30, 9))).toEqual([]);
  });

  it('isn’t known when it was never read, and is empty only when it was', () => {
    expect(agendaNow(always)).toBeUndefined();
    keeps('calendar', { ...seen, window: [] });
    expect(agendaNow(always)?.meetings).toEqual([]);
  });

  it.each([
    ['its switch is off', '[assistant]\non = true\n'],
    ['the assistant is off', '[sources]\ncalendar = true\n'],
    ['the settings can’t be read', `${ON}[`],
  ])('isn’t known while %s', (_, text) => {
    keeps('calendar', seen);
    settings(text);
    expect(agendaNow(always)).toBeUndefined();
  });

  it.each(['denied', 'failed'])('isn’t known while reading it is %s', (state) => {
    keeps('calendar', seen, state);
    expect(agendaNow(always)).toBeUndefined();
  });

  it.each(['starting', 'limited'])('is still known while the source is %s', (state) => {
    keeps('calendar', seen, state);
    expect(agendaNow(always)?.meetings).toHaveLength(2);
  });

  // One that is left out would count as gone.
  it.each<[string, unknown]>([
    ['one event', { ...seen, window: [window[0], { ...window[1], start: 'soon' }] }],
    ['the time of the look', { ...seen, looked: undefined }],
    ['all of it', '{"looked":'],
  ])('isn’t known when %s can’t be read', (_, cursor) => {
    keeps('calendar', cursor);
    expect(agendaNow(always)).toBeUndefined();
  });
});

describe('the open reminders', () => {
  const milk = { external: 'r1', title: 'Milk', list: 'Groceries' };
  const rent = { external: 'r2', title: 'Rent', list: 'Home', due: on(31, 9) };

  it('differ by a row for one that is new, changed, or no longer open', () => {
    const first = remindersDiff([], [milk, rent], NOW);
    expect(first.rows.map(({ kind }) => kind)).toEqual(['reminder.new', 'reminder.new']);
    const moved = { ...rent, due: on(31, 10) };
    const second = remindersDiff(first.open, [moved], NOW + 1);
    expect(second.rows).toMatchObject([
      {
        ...{ source: 'reminders', kind: 'reminder.changed', external: 'r2', rev: String(NOW + 1), title: 'Rent' },
        data: { now: { due: on(31, 10) }, was: { due: on(31, 9) }, due: '2026-12-31 10:00:00' },
      },
      { kind: 'reminder.gone', external: 'r1', title: 'Milk', data: { now: null, was: { list: 'Groceries' } } },
    ]);
    const third = remindersDiff(second.open, [moved], NOW + 2);
    expect(third).toEqual({ open: second.open, rows: [] });
  });

  it.each<[string, object]>([
    ['title', { title: 'Oat milk' }],
    ['list', { list: 'Home' }],
    ['time', { due: on(29, 9) }],
  ])('have a row for another %s', (_, over) => {
    const { open } = remindersDiff([], [milk], NOW);
    expect(remindersDiff(open, [{ ...milk, ...over }], NOW + 1).rows).toMatchObject([{ kind: 'reminder.changed' }]);
  });

  it('are those of the last look, and none while quail doesn’t look', () => {
    const { open } = remindersDiff([], [milk, rent], NOW);
    const seen: RemindersSeen = { looked: NOW, open };
    expect(openReminders()).toEqual([]);
    settings(ON);
    expect(openReminders()).toEqual([]);
    keeps('reminders', seen);
    expect(openReminders()).toEqual([
      { external: 'r1', title: 'Milk' },
      { external: 'r2', title: 'Rent', due: on(31, 9) },
    ]);
    settings('[assistant]\non = true\n');
    expect(openReminders()).toEqual([]);
  });
});
