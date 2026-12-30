import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readAgenda } from '../src/apple';
import { type Agenda, agendaOf, type CalendarEvent, namesOf, type Range } from '../src/calendar';

beforeEach(() => {
  vi.stubEnv('TZ', 'America/New_York');
});

/** A day of January 2027, at an hour. The 4th is a Monday. */
const january = (day: number, hour = 0, minute = 0): Date => new Date(2027, 0, day, hour, minute);

/** An hour of therapy on Monday 4 January at 14:00, unless it says otherwise. */
const event = (over: Partial<CalendarEvent> = {}): CalendarEvent => ({
  ...{ calendarId: '1', calendar: 'Home', writable: true },
  uid: 'S',
  title: 'Therapy',
  place: 'K 12',
  start: january(4, 14),
  end: january(4, 15),
  allDay: false,
  rule: '',
  excluded: [],
  ...over,
});

const everyMonday = event({ rule: 'FREQ=WEEKLY' });
const allMonth: Range = { from: january(1), to: january(32) };
const mondays = ['S/2027-01-04', 'S/2027-01-11', 'S/2027-01-18', 'S/2027-01-25'];

const agendaWith = (...events: CalendarEvent[]): Agenda => agendaOf([everyMonday, ...events], allMonth);
const namesWith = (...events: CalendarEvent[]): string[] => namesOf(agendaWith(...events).events);

/** What the list has under a name. */
function named(agenda: Agenda, name: string) {
  return agenda.events[namesOf(agenda.events).indexOf(name)];
}

describe('the name of an event', () => {
  it('is its uid, and for a date of a series the uid of the series with that day', () => {
    expect(namesWith()).toEqual(mondays);
    for (const uid of ['D', 'S/2027-01-11#2@example.com'])
      expect(namesOf(agendaOf([event({ uid })], allMonth).events)).toEqual([uid]);
  });

  it('is the same whichever days are asked for', () => {
    const moved = event({ start: january(13, 10), end: january(13, 11) });
    const { events } = agendaOf([everyMonday, moved], { from: january(12), to: january(20) });
    // The date that moved is named by the 11th, which isn't among these days.
    expect(namesOf(events)).toEqual(['S/2027-01-11', 'S/2027-01-18']);
  });

  it('has the day of this Mac’s clock, also late in the evening', () => {
    const late = event({ start: january(4, 23, 30), end: january(5, 0, 30), rule: 'FREQ=WEEKLY' });
    expect(namesOf(agendaOf([late], allMonth).events)).toEqual(mondays);
  });

  it('is that of its day for an all-day series, also when a date became an appointment', () => {
    const fair = event({ allDay: true, start: january(4), end: january(5), rule: 'FREQ=WEEKLY' });
    const hour = event({ start: january(11, 9), end: january(11, 10) });
    expect(namesOf(agendaOf([fair, hour], allMonth).events)).toEqual(mondays);
  });
});

describe('a date of a series that was changed', () => {
  // Calendar saves it as an event of its own, on macOS 27 with a uid of its own too.
  it.each(['S', 'other'])('keeps its name when its place alone changed, with the uid %j', (uid) => {
    const agenda = agendaWith(event({ uid, place: 'O 3', start: january(11, 14), end: january(11, 15) }));
    expect(namesOf(agenda.events)).toEqual(mondays);
    expect(named(agenda, 'S/2027-01-11').place).toBe('O 3');
    expect(agenda.moved).toEqual([]);
  });

  it('says the uid Calendar keeps it under, when that isn’t the one of the series', () => {
    const kept = (uid: string) => {
      const agenda = agendaWith(event({ uid, place: 'O 3', start: january(11, 14), end: january(11, 15) }));
      return agenda.events.map(({ ownUid }) => ownUid);
    };
    expect(kept('other')).toEqual([undefined, 'other', undefined, undefined]);
    expect(kept('S')).toEqual([undefined, undefined, undefined, undefined]);
  });

  it.each(['S', 'other'])('keeps its name when its length alone changed, with the uid %j', (uid) => {
    const agenda = agendaWith(event({ uid, start: january(11, 14), end: january(11, 17) }));
    expect(namesOf(agenda.events)).toEqual(mondays);
    expect(named(agenda, 'S/2027-01-11').end).toEqual(january(11, 17));
  });

  it('keeps its name when it is sure to have moved, also to another day and with another title', () => {
    const agenda = agendaWith(event({ title: 'Review', start: january(13, 10), end: january(13, 11) }));
    expect(namesOf(agenda.events)).toEqual(mondays);
    expect(named(agenda, 'S/2027-01-11')).toMatchObject({ title: 'Review', start: january(13, 10) });
  });

  it('is under the same name in what is said of the move', () => {
    const agenda = agendaWith(event({ start: january(13, 10), end: january(13, 11) }));
    expect(agenda.moved).toHaveLength(1);
    const [{ from, to, isSure }] = agenda.moved;
    expect(isSure).toBe(true);
    expect(namesOf([from])).toEqual(['S/2027-01-11']);
    expect(to).toEqual(named(agenda, 'S/2027-01-11'));
  });

  it('keeps both names when it isn’t sure to have moved, since both events are listed', () => {
    const maybe = event({ uid: 'other', start: january(12, 10), end: january(12, 11) });
    const agenda = agendaWith(maybe);
    expect(namesOf(agenda.events)).toEqual(['S/2027-01-04', 'S/2027-01-11', 'other', 'S/2027-01-18', 'S/2027-01-25']);
    expect(agenda.moved).toMatchObject([{ from: { uid: 'S', date: '2027-01-11' }, isSure: false }]);
    expect(agenda.moved[0].to).toEqual(named(agenda, 'other'));
    expect(agenda.moved[0].to.date).toBeUndefined();
    expect(agenda.moved[0].to.ownUid).toBeUndefined();
  });

  it('goes by its own uid once it is moved from the hour that made it sure', () => {
    const changed = (hour: number) => event({ uid: 'other', start: january(11, hour), end: january(11, hour + 1) });
    expect(namesWith(changed(14))).toEqual(mondays);
    expect(namesWith(changed(16))).toEqual([...mondays.slice(0, 2), 'other', ...mondays.slice(2)]);
  });
});

describe('two events with one uid', () => {
  it('have two names when each is in a calendar of its own', () => {
    const names = namesWith(event({ uid: 'X', title: 'x' }), event({ uid: 'X', title: 'x', calendar: '2' }));
    expect(names).toEqual(['S/2027-01-04', 'X', 'X#2', ...mondays.slice(1)]);
  });

  it('have two names for each date when they are series', () => {
    const names = namesWith({ ...everyMonday, calendar: '2' });
    expect(names).toEqual(mondays.flatMap((name) => [name, `${name}#2`]));
  });

  // What a reader of two looks has to know: the event in calendar 2 is the same in all three.
  it('pass the name on when the first is over, or comes behind the other', () => {
    const at = (hour: number, calendar: string) =>
      event({ uid: 'X', calendar, title: calendar, start: january(4, hour), end: january(4, hour + 1) });
    const looked = (from: Date, ...events: CalendarEvent[]) => {
      const agenda = agendaOf(events, { ...allMonth, from });
      return namesOf(agenda.events).map((name, i) => `${name} in ${agenda.events[i].title}`);
    };
    const [first, second] = [at(10, '1'), at(14, '2')];
    expect(looked(january(4, 9), first, second)).toEqual(['X in 1', 'X#2 in 2']);
    expect(looked(january(4, 12), first, second)).toEqual(['X in 2']);
    expect(looked(january(4, 9), at(16, '1'), second)).toEqual(['X in 2', 'X#2 in 1']);
  });
});

// Whoever sends an invitation picks its uid.
describe('a uid that reads like a name quail gives', () => {
  it('never takes the name of a date, also when it comes first', () => {
    const posing = event({ uid: 'S/2027-01-11', title: 'Posing', start: january(11, 9), end: january(11, 10) });
    const agenda = agendaWith(posing);
    expect(named(agenda, 'S/2027-01-11').title).toBe('Therapy');
    expect(named(agenda, 'S/2027-01-11#1').title).toBe('Posing');
    // Nor when the date itself was deleted.
    const { events } = agendaOf([{ ...everyMonday, excluded: [january(11, 14)] }, posing], allMonth);
    expect(namesOf(events)).toEqual(['S/2027-01-04', 'S/2027-01-11#1', 'S/2027-01-18', 'S/2027-01-25']);
  });

  it('leaves no two events of a list with one name', () => {
    const [monday] = agendaWith().events;
    const uids = ['X', 'X#1', 'X#2', 'X#1#1', 'X#2#1', 'X/2027-01-11', 'X/2027-01-11#1', 'X/2027-01-11#2', ''];
    const some = uids.flatMap((uid) => [undefined, '2027-01-11'].map((date) => ({ ...monday, uid, date })));
    const lists = some.flatMap((a) => some.flatMap((b) => some.map((c) => [a, b, c])));
    const shared = lists.filter((events) => new Set(namesOf(events)).size < events.length);
    expect(shared).toEqual([]);
    // Each once: none has to give way to another, so none goes by what else is in the list.
    expect(namesOf(some)).toEqual(some.flatMap((event) => namesOf([event])));
  });
});

describe('the agenda read from the Calendar app', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quail-calendar-names-'));
  const osascript = join(dir, 'osascript');
  writeFileSync(osascript, '#!/bin/sh\nprintf %s "$FAKE_CALENDAR"');
  chmodSync(osascript, 0o755);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * An event as the script prints it: its calendar with the name and whether it can be changed, uid, all day, start,
   * end, rule, excluded dates, guests, quail's mark, title, place.
   */
  const printed = (
    uid: string,
    start: string,
    end: string,
    rule: string,
    place: string,
    more: Printed = {},
  ): string => {
    const { calendar = '1', name = 'Home', writable = '1', guests = '?', mark = '' } = more;
    return [calendar, name, writable, uid, '0', start, end, rule, '', guests, mark, 'Therapy', place].join('\u001f');
  };
  type Printed = { calendar?: string; name?: string; writable?: string; guests?: string; mark?: string };
  const noon = ['2027,1,4,43200', '2027,1,4,46800', '', 'K 12'] as const;

  it('has the names in every look, whatever changed in between', async () => {
    vi.stubEnv('QUAIL_OSASCRIPT_BIN', osascript);
    const series = printed('S', '2027,1,4,50400', '2027,1,4,54000', 'FREQ=WEEKLY', 'K 12');
    const look = async (...events: string[]) => {
      vi.stubEnv('FAKE_CALENDAR', [series, ...events].join('\u001e'));
      return readAgenda(allMonth, { timeout: 10_000 });
    };
    const first = await look();
    const second = await look(printed('other', '2027,1,11,50400', '2027,1,11,54000', '', 'O 3'));
    expect(namesOf(first.events)).toEqual(mondays);
    expect(namesOf(second.events)).toEqual(mondays);
    expect([first, second].map((agenda) => named(agenda, 'S/2027-01-11').place)).toEqual(['K 12', 'O 3']);
    expect(second.lost).toBe(0);
  });

  it('has the calendar of each event, and never takes two of one name for the same', async () => {
    vi.stubEnv('QUAIL_OSASCRIPT_BIN', osascript);
    const series = printed('S', '2027,1,4,50400', '2027,1,4,54000', 'FREQ=WEEKLY', 'K 12');
    const other = { calendar: '2', writable: '0' };
    // What a changed date of the series would look like, but for being in another calendar.
    const same = printed('other', '2027,1,11,50400', '2027,1,11,54000', '', 'O 3', other);
    vi.stubEnv('FAKE_CALENDAR', [series, same].join('\u001e'));
    const { events } = await readAgenda(allMonth, { timeout: 10_000 });
    expect(namesOf(events).sort()).toEqual([...mondays, 'other']);
    const placeOf = (uid: string) => events.filter((e) => e.uid === uid).map((e) => [e.calendar, e.writable]);
    expect(placeOf('S')).toEqual(Array(4).fill(['Home', true]));
    expect(placeOf('other')).toEqual([['Home', false]]);
  });

  it('has the guests of an event with their answers, and none where they couldn’t be read', async () => {
    vi.stubEnv('QUAIL_OSASCRIPT_BIN', osascript);
    const guest = (...parts: string[]) => parts.join('\u001c');
    const all = [
      ...[guest('Ana@Example.com', 'accepted'), guest('bob@example.com', '«constant ****E6dp»')],
      ...[guest('eve@example.com', 'tentative'), guest('', 'unknown'), guest('dana@example.com', 'needs action')],
    ];
    const guestsOf = async (guests: string) => {
      vi.stubEnv('FAKE_CALENDAR', printed('D', ...noon, { guests, mark: 'quail://effect/0123456789abcdef' }));
      const [found] = (await readAgenda(allMonth, { timeout: 10_000, guests: true })).events;
      expect(found.mark).toBe('quail://effect/0123456789abcdef');
      return found.guests;
    };
    expect(await guestsOf(all.join('\u001d'))).toEqual([
      { email: 'ana@example.com', status: 'accepted' },
      { email: 'bob@example.com', status: 'declined' },
      { email: 'eve@example.com', status: 'tentative' },
      { email: '', status: 'unknown' },
      { email: 'dana@example.com', status: 'unknown' },
    ]);
    expect(await guestsOf('')).toEqual([]);
    expect(await guestsOf('?')).toBeUndefined();
  });
});
