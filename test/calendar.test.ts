import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agendaOf, allDayEnd, type CalendarEvent, eventLine, movedLine, repeatDates } from '../src/calendar';

const inNewYork = () => vi.stubEnv('TZ', 'America/New_York');
// Also at once: the tables of it.each make their dates while the file loads, before any beforeEach.
inNewYork();
beforeEach(inNewYork);

/** "2026-12-31 09:00" or "2026-12-31" in local time. */
function at(text: string): Date {
  const [year, month, day, hour = 0, minute = 0] = text.split(/[- :]/).map(Number);
  return new Date(year, month - 1, day, hour, minute);
}

const two = (n: number) => String(n).padStart(2, '0');
const dayText = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const stamp = (d: Date) => `${dayText(d)} ${two(d.getHours())}:${two(d.getMinutes())}`;

/** The dates of an event that repeats by `rule` from `start`, read between two days, as days. */
function days(rule: string, start: string, from: string, to: string, allDay = false): string[] | undefined {
  return repeatDates(rule, at(start), allDay, { from: at(from), to: at(to) })?.map(dayText);
}

describe('the dates a rule gives', () => {
  // 2026-01-01 is a Thursday. Each range ends before its last day.
  it.each<[string, string, string, [string, string], string[]]>([
    ['every day', 'FREQ=DAILY', '2026-01-01 09:00', ['2026-03-01', '2026-03-04'], ['03-01', '03-02', '03-03']],
    [
      'every third day, counted from the first',
      'FREQ=DAILY;INTERVAL=3',
      '2026-01-01 09:00',
      ['2026-01-05', '2026-01-14'],
      ['01-07', '01-10', '01-13'],
    ],
    [
      'every weekday, as a daily rule',
      'FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR',
      '2026-01-01 09:00',
      ['2026-01-02', '2026-01-07'],
      ['01-02', '01-05', '01-06'],
    ],
    [
      'every week on its own weekday',
      'FREQ=WEEKLY',
      '2026-01-01 09:00',
      ['2026-02-01', '2026-02-13'],
      ['02-05', '02-12'],
    ],
    [
      'every week on two days, with the prefix a file has',
      'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TH',
      '2026-01-01 09:00',
      ['2026-01-01', '2026-01-09'],
      ['01-01', '01-05', '01-08'],
    ],
    [
      'every other week from a Monday',
      'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU;WKST=MO',
      '2026-01-06 09:00',
      ['2026-01-06', '2026-02-04'],
      ['01-06', '01-11', '01-20', '01-25', '02-03'],
    ],
    [
      'every other week from a Sunday',
      'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU;WKST=SU',
      '2026-01-06 09:00',
      ['2026-01-06', '2026-02-04'],
      ['01-06', '01-18', '01-20', '02-01', '02-03'],
    ],
    [
      'weekly in some months only',
      'FREQ=WEEKLY;BYMONTH=2',
      '2026-01-01 09:00',
      ['2026-01-02', '2026-04-01'],
      ['02-05', '02-12', '02-19', '02-26'],
    ],
    ['every month', 'FREQ=MONTHLY', '2026-01-15 09:00', ['2026-02-01', '2026-04-30'], ['02-15', '03-15', '04-15']],
    [
      'the 31st, only in months that have one',
      'FREQ=MONTHLY',
      '2026-01-31 09:00',
      ['2026-01-01', '2026-08-01'],
      ['01-31', '03-31', '05-31', '07-31'],
    ],
    [
      'the last day of the month',
      'FREQ=MONTHLY;BYMONTHDAY=-1',
      '2026-01-31 09:00',
      ['2026-02-01', '2026-05-01'],
      ['02-28', '03-31', '04-30'],
    ],
    [
      'the 1st, the 15th and the day before the last',
      'FREQ=MONTHLY;BYMONTHDAY=15,1,-2',
      '2026-01-01 09:00',
      ['2026-02-01', '2026-03-02'],
      ['02-01', '02-15', '02-27', '03-01'],
    ],
    [
      'the second Tuesday',
      'FREQ=MONTHLY;BYDAY=2TU',
      '2026-01-13 09:00',
      ['2026-02-01', '2026-04-30'],
      ['02-10', '03-10', '04-14'],
    ],
    [
      'the last Friday',
      'FREQ=MONTHLY;BYDAY=-1FR',
      '2026-01-30 09:00',
      ['2026-02-01', '2026-05-30'],
      ['02-27', '03-27', '04-24', '05-29'],
    ],
    [
      'the fifth Friday, only in months that have one',
      'FREQ=MONTHLY;BYDAY=5FR',
      '2026-01-30 09:00',
      ['2026-02-01', '2026-08-01'],
      ['05-29', '07-31'],
    ],
    [
      'every Monday, as a monthly rule',
      'FREQ=MONTHLY;INTERVAL=2;BYDAY=MO',
      '2026-01-05 09:00',
      ['2026-01-20', '2026-03-17'],
      ['01-26', '03-02', '03-09', '03-16'],
    ],
    [
      'Friday the 13th',
      'FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13',
      '2026-02-13 09:00',
      ['2026-01-01', '2027-01-01'],
      ['02-13', '03-13', '11-13'],
    ],
    [
      'the last weekday of the month, as Calendar writes it',
      'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1',
      '2026-01-30 09:00',
      ['2026-02-01', '2026-06-01'],
      ['02-27', '03-31', '04-30', '05-29'],
    ],
    ['every year', 'FREQ=YEARLY', '2019-07-04 09:00', ['2026-01-01', '2028-01-01'], ['07-04', '07-04']],
    [
      '29 February, only in years that have one',
      'FREQ=YEARLY',
      '2024-02-29 09:00',
      ['2025-01-01', '2033-01-01'],
      ['02-29', '02-29'],
    ],
    [
      'every other year in two months',
      'FREQ=YEARLY;INTERVAL=2;BYMONTH=9,3',
      '2024-03-10 09:00',
      ['2025-01-01', '2027-01-01'],
      ['03-10', '09-10'],
    ],
    [
      'the fourth Thursday of November',
      'FREQ=YEARLY;BYMONTH=11;BYDAY=4TH',
      '2020-11-26 09:00',
      ['2026-01-01', '2028-01-01'],
      ['11-26', '11-25'],
    ],
    [
      'the first and the last Monday of the year',
      'FREQ=YEARLY;BYDAY=1MO,-1MO',
      '2025-01-06 09:00',
      ['2026-01-01', '2027-01-01'],
      ['01-05', '12-28'],
    ],
    [
      'a contact’s birthday without a year, which starts in 1604',
      'FREQ=YEARLY',
      '1604-05-06',
      ['2026-01-01', '2027-01-01'],
      ['05-06'],
    ],
  ])('%s', (_, rule, start, [from, to], expected) => {
    expect(days(rule, start, from, to)?.map((d) => d.slice(5))).toEqual(expected);
  });

  it('counts from the first date, also when the range begins later', () => {
    const rule = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=5';
    expect(days(rule, '2026-01-01 09:00', '2025-12-01', '2026-06-01')).toEqual([
      '2026-01-01',
      '2026-01-05',
      '2026-01-08',
      '2026-01-12',
      '2026-01-15',
    ]);
    expect(days(rule, '2026-01-01 09:00', '2026-01-13', '2026-06-01')).toEqual(['2026-01-15']);
    expect(days('FREQ=DAILY;COUNT=1', '2026-01-01 09:00', '2025-12-01', '2026-06-01')).toEqual(['2026-01-01']);
  });

  it('gives nothing before the first date', () => {
    expect(days('FREQ=MONTHLY;BYMONTHDAY=1,20', '2026-01-10 09:00', '2025-01-01', '2026-02-02')).toEqual([
      '2026-01-10',
      '2026-01-20',
      '2026-02-01',
    ]);
    expect(days('FREQ=DAILY', '2026-01-10 09:00', '2025-01-01', '2026-01-01')).toEqual([]);
  });

  // New York is five hours behind UTC in January.
  it.each<[string, string, boolean, string[]]>([
    ['a day', '20260103', false, ['01-01', '01-02', '01-03']],
    ['the moment of the last one in UTC', '20260103T140000Z', false, ['01-01', '01-02', '01-03']],
    ['a second before the last one in UTC', '20260103T135959Z', false, ['01-01', '01-02']],
    ['the end of a local day, which is the next day in UTC', '20260104T045959Z', false, ['01-01', '01-02', '01-03']],
    ['a time without a zone', '20260103T090000', false, ['01-01', '01-02', '01-03']],
    ['a time without a zone, just before the last one', '20260103T085900', false, ['01-01', '01-02']],
    ['a day, for an all-day event', '20260103', true, ['01-01', '01-02', '01-03']],
    ['midnight UTC, for an all-day event', '20260103T000000Z', true, ['01-01', '01-02', '01-03']],
    ['the last second of a local day in UTC, for an all-day event', '20260103T045959Z', true, ['01-01', '01-02']],
    ['local midnight in UTC, for an all-day event', '20260103T050000Z', true, ['01-01', '01-02', '01-03']],
    ['the end of a day without a zone, for an all-day event', '20260103T235959', true, ['01-01', '01-02', '01-03']],
  ])('ends at %s', (_, until, allDay, expected) => {
    const start = allDay ? '2026-01-01' : '2026-01-01 09:00';
    const found = days(`FREQ=DAILY;UNTIL=${until}`, start, '2026-01-01', '2026-02-01', allDay);
    expect(found?.map((d) => d.slice(5))).toEqual(expected);
  });

  it('stays at the same time on the clock when daylight saving time starts and ends', () => {
    const spring = repeatDates('FREQ=WEEKLY', at('2026-01-05 09:00'), false, {
      from: at('2026-03-01'),
      to: at('2026-03-10'),
    });
    expect(spring?.map(stamp)).toEqual(['2026-03-02 09:00', '2026-03-09 09:00']);
    expect(spring?.map((d) => d.getUTCHours())).toEqual([14, 13]);
    const autumn = repeatDates('FREQ=DAILY', at('2026-06-01 09:00'), false, {
      from: at('2026-10-31'),
      to: at('2026-11-03'),
    });
    expect(autumn?.map(stamp)).toEqual(['2026-10-31 09:00', '2026-11-01 09:00', '2026-11-02 09:00']);
  });

  it.each([
    'FREQ=HOURLY',
    'FREQ=SOMETIMES',
    'INTERVAL=2',
    '',
    'FREQ=DAILY;INTERVAL=0',
    'FREQ=DAILY;INTERVAL=two',
    'FREQ=YEARLY;INTERVAL=1000000000000',
    'FREQ=DAILY;COUNT=0',
    'FREQ=DAILY;UNTIL=tomorrow',
    'FREQ=DAILY;UNTIL=20260231',
    'FREQ=DAILY;FREQ=WEEKLY',
    'FREQ=DAILY;BYHOUR=9,17',
    'FREQ=YEARLY;BYWEEKNO=20',
    'FREQ=YEARLY;BYYEARDAY=100',
    'FREQ=WEEKLY;BYDAY=2MO',
    'FREQ=WEEKLY;BYDAY=XX',
    'FREQ=WEEKLY;BYMONTHDAY=3',
    'FREQ=MONTHLY;BYDAY=0MO',
    'FREQ=MONTHLY;BYMONTHDAY=32',
    'FREQ=MONTHLY;BYMONTHDAY=0',
    'FREQ=MONTHLY;BYMONTHDAY=--1',
    'FREQ=YEARLY;BYMONTH=-1',
    'FREQ=YEARLY;BYMONTH=13',
    'FREQ=MONTHLY;BYDAY=MO;BYSETPOS=0',
    'FREQ=MONTHLY;WKST=1',
    'RSCALE=CHINESE;FREQ=YEARLY',
    'FREQ=DAILY\nRRULE:FREQ=WEEKLY',
  ])('are not guessed at for %j', (rule) => {
    expect(days(rule, '2026-01-01 09:00', '2026-01-01', '2026-02-01')).toBeUndefined();
  });

  // Monday 9:00 in Tokyo is Sunday 19:00 in New York, and the rule still says Monday.
  it.each<[string, string, string]>([
    ['a Monday in Tokyo, a Sunday here', 'FREQ=WEEKLY;BYDAY=MO', '2026-01-04 19:00'],
    ['a Friday here, a Saturday there', 'FREQ=WEEKLY;BYDAY=SA,TU', '2026-01-02 19:00'],
    ['a Sunday in Los Angeles, a Monday in Tokyo', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=SU', '2026-01-05 10:00'],
    ['the first Monday, a Sunday here', 'FREQ=MONTHLY;BYDAY=1MO', '2026-01-04 19:00'],
    ['the 1st, the last day of the month before here', 'FREQ=MONTHLY;BYMONTHDAY=1', '2026-01-31 19:00'],
    ['New Year, New Year’s Eve here', 'FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1', '2026-12-31 10:00'],
  ])('are not guessed at when the rule was written in another time zone: %s', (_, rule, start) => {
    expect(days(rule, start, '2026-01-01', '2027-02-01')).toBeUndefined();
  });

  it('are given when the first one is off the rule by more than a time zone can make it, or lasts all day', () => {
    const week: [string, string] = ['2026-01-04', '2026-01-10'];
    expect(days('FREQ=WEEKLY;BYDAY=WE', '2026-01-04 19:00', ...week)).toEqual(['2026-01-04', '2026-01-07']);
    // An all-day event is on the same day everywhere.
    expect(days('FREQ=WEEKLY;BYDAY=MO', '2026-01-04', ...week, true)).toEqual(['2026-01-04', '2026-01-05']);
  });

  it('are found at once for a daily event from long ago', () => {
    const began = performance.now();
    for (let i = 0; i < 200; i++) days('FREQ=DAILY', '1990-01-01 09:00', '2026-01-01', '2026-01-02');
    expect(performance.now() - began).toBeLessThan(500);
  });
});

function event(over: Partial<Omit<CalendarEvent, 'start' | 'end'>> & { start: string; end: string }): CalendarEvent {
  return {
    ...{ calendarId: '1', calendar: 'Home', writable: true },
    uid: over.title ?? 'uid',
    title: 'Standup',
    place: '',
    allDay: false,
    rule: '',
    excluded: [],
    ...over,
    start: at(over.start),
    end: at(over.end),
  };
}

/** What the events come to between two days, as the lines the model reads. */
function lines(events: CalendarEvent[], from: string, to: string): string[] {
  const agenda = agendaOf(events, { from: at(from), to: at(to) });
  return [
    ...agenda.events.map(eventLine),
    ...agenda.moved.map(movedLine),
    ...agenda.unreadable.map(({ title }) => `? ${title}`),
  ].map((line) => line.replace(/\u202f/g, ' '));
}

describe('the events of some days', () => {
  it('are in order, all-day ones first, with day, start, end, title and place', () => {
    const events = [
      event({ title: 'Dentist', place: '1 Main St\nBoston', start: '2026-12-31 14:00', end: '2026-12-31 15:30' }),
      event({ title: 'Standup', start: '2026-12-31 09:00', end: '2026-12-31 09:15' }),
      event({ title: 'Payday', allDay: true, start: '2026-12-31', end: '2027-01-01' }),
      event({ title: 'Not that day', start: '2027-01-01 09:00', end: '2027-01-01 10:00' }),
    ];
    expect(lines(events, '2026-12-31', '2027-01-01')).toEqual([
      'Thu, Dec 31, all day: Payday',
      'Thu, Dec 31, 9:00 AM to 9:15 AM: Standup',
      'Thu, Dec 31, 2:00 PM to 3:30 PM: Dentist (1 Main St Boston)',
    ]);
  });

  it('include one that began earlier and runs into them, and not one that ended as they begin', () => {
    const events = [
      event({ title: 'Night shift', start: '2026-12-30 22:00', end: '2026-12-31 06:00' }),
      event({ title: 'Trip', allDay: true, start: '2026-12-29', end: '2027-01-03' }),
      event({ title: 'Late film', start: '2026-12-30 21:00', end: '2026-12-31 00:00' }),
      event({ title: 'Day before', allDay: true, start: '2026-12-30', end: '2026-12-31' }),
      event({ title: 'Midnight alarm', start: '2026-12-31 00:00', end: '2026-12-31 00:00' }),
    ];
    expect(lines(events, '2026-12-31', '2027-01-01')).toEqual([
      'Tue, Dec 29 to Sat, Jan 2, all day: Trip',
      'Wed, Dec 30, 10:00 PM to Thu, Dec 31, 6:00 AM: Night shift',
      'Thu, Dec 31, 12:00 AM: Midnight alarm',
    ]);
  });

  it('take the end of an all-day event as the next midnight or as the last second of its day', () => {
    const lastSecond = event({ title: 'A', allDay: true, start: '2026-12-31', end: '2026-12-31 23:59' });
    lastSecond.end.setSeconds(59);
    const sameMoment = event({ title: 'B', allDay: true, start: '2026-12-31', end: '2026-12-31' });
    expect(lines([lastSecond, sameMoment], '2026-12-31', '2027-01-01')).toEqual([
      'Thu, Dec 31, all day: A',
      'Thu, Dec 31, all day: B',
    ]);
    expect(lines([lastSecond, sameMoment], '2027-01-01', '2027-01-02')).toEqual([]);
  });

  // Calendar gives the end of an event either way, so times are compared by this one.
  it('have one end for an all-day event, whichever way Calendar gives it', () => {
    const trip = event({ allDay: true, start: '2026-12-31', end: '2027-01-02' });
    const lastSecond = new Date(at('2027-01-02').getTime() - 1000);
    expect(allDayEnd(trip)).toEqual(at('2027-01-02'));
    expect(allDayEnd({ ...trip, end: lastSecond })).toEqual(at('2027-01-02'));
    expect(allDayEnd({ ...trip, end: trip.start })).toEqual(at('2027-01-01'));
  });

  it('say which event each is, where it is and who is invited, and which date of a series', () => {
    const guests = [{ email: 'ana@example.com', status: 'accepted' as const }];
    const mark = 'quail://effect/0123456789abcdef';
    const events = [
      event({ uid: 'D', start: '2026-12-31 14:00', end: '2026-12-31 15:30', calendar: 'Work', writable: false, mark }),
      event({ uid: 'S', start: '2026-09-03 09:00', end: '2026-09-03 09:15', rule: 'FREQ=WEEKLY', guests }),
    ];
    const agenda = agendaOf(events, { from: at('2026-12-31'), to: at('2027-01-01') });
    expect(agenda.events).toEqual([
      {
        uid: 'S',
        date: '2026-12-31',
        ...{ calendar: 'Home', writable: true, guests },
        title: 'Standup',
        place: '',
        allDay: false,
        start: at('2026-12-31 09:00'),
        end: at('2026-12-31 09:15'),
      },
      {
        uid: 'D',
        ...{ calendar: 'Work', writable: false, mark },
        title: 'Standup',
        place: '',
        allDay: false,
        start: at('2026-12-31 14:00'),
        end: at('2026-12-31 15:30'),
      },
    ]);
  });

  it('name an event without a title, and cut a very long one', () => {
    const events = [
      event({ title: '', start: '2026-12-31 09:00', end: '2026-12-31 10:00' }),
      event({ title: 'x'.repeat(5000), start: '2026-12-31 11:00', end: '2026-12-31 12:00' }),
    ];
    const [untitled, long] = lines(events, '2026-12-31', '2027-01-01');
    expect(untitled).toBe('Thu, Dec 31, 9:00 AM to 10:00 AM: (no title)');
    expect(long).toMatch(/x…$/);
    expect(long.length).toBeLessThan(300);
  });
});

describe('an event that repeats', () => {
  const weekly = (over: Partial<CalendarEvent> = {}) => ({
    ...event({ start: '2026-09-01 09:00', end: '2026-09-01 09:30', rule: 'FREQ=WEEKLY;INTERVAL=1' }),
    ...over,
  });

  it('shows on each of its dates, months after its first', () => {
    expect(lines([weekly()], '2026-12-28', '2027-01-06')).toEqual([
      'Tue, Dec 29, 9:00 AM to 9:30 AM: Standup',
      'Tue, Jan 5, 9:00 AM to 9:30 AM: Standup',
    ]);
    expect(lines([weekly()], '2026-08-01', '2026-09-02')).toEqual(['Tue, Sep 1, 9:00 AM to 9:30 AM: Standup']);
  });

  it('runs into the range from a date before it, when it lasts several days', () => {
    const oncall = event({ title: 'On call', start: '2026-09-04 17:00', end: '2026-09-07 09:00', rule: 'FREQ=WEEKLY' });
    expect(lines([oncall], '2026-12-27', '2026-12-28')).toEqual([
      'Fri, Dec 25, 5:00 PM to Mon, Dec 28, 9:00 AM: On call',
    ]);
    const camp = event({ title: 'Camp', allDay: true, start: '2024-07-01', end: '2024-07-04', rule: 'FREQ=YEARLY' });
    expect(lines([camp], '2026-07-03', '2026-07-04')).toEqual(['Wed, Jul 1 to Fri, Jul 3, all day: Camp']);
  });

  it('ends at the same time on the clock on a night the clocks change', () => {
    const night = event({ title: 'Shift', start: '2026-02-07 22:00', end: '2026-02-08 06:00', rule: 'FREQ=WEEKLY' });
    expect(lines([night], '2026-03-08', '2026-03-09')).toEqual(['Sat, Mar 7, 10:00 PM to Sun, Mar 8, 6:00 AM: Shift']);
  });

  it('leaves out the excluded dates', () => {
    const events = [weekly({ excluded: [at('2026-12-29 09:00')] })];
    expect(lines(events, '2026-12-28', '2027-01-06')).toEqual(['Tue, Jan 5, 9:00 AM to 9:30 AM: Standup']);
  });

  // Kept in London, at 14:00 there: 9:00 in New York, and 10:00 from 8 March until the clocks change there too.
  it('leaves out an excluded date that is an hour off, as one in another time zone can be', () => {
    const call = event({ title: 'Call', start: '2026-01-06 09:00', end: '2026-01-06 09:30', rule: 'FREQ=WEEKLY' });
    call.excluded = [new Date(Date.UTC(2026, 2, 10, 14)), at('2026-03-17 11:30')];
    expect(call.excluded[0]).toEqual(at('2026-03-10 10:00'));
    expect(lines([call], '2026-03-02', '2026-03-18')).toEqual([
      'Tue, Mar 3, 9:00 AM to 9:30 AM: Call',
      'Tue, Mar 17, 9:00 AM to 9:30 AM: Call',
    ]);
  });

  // Calendar gives an all-day event's excluded dates as midnight UTC: 7 PM the day before in New York, 9 AM in Tokyo.
  it.each(['America/New_York', 'Asia/Tokyo', 'UTC'])('leaves out an all-day one’s excluded date in %s', (zone) => {
    vi.stubEnv('TZ', zone);
    const daily = event({ title: 'Diet', allDay: true, start: '2026-12-01', end: '2026-12-02', rule: 'FREQ=DAILY' });
    daily.excluded = [new Date(Date.UTC(2026, 11, 30))];
    expect(lines([daily], '2026-12-29', '2027-01-01')).toEqual([
      'Tue, Dec 29, all day: Diet',
      'Thu, Dec 31, all day: Diet',
    ]);
  });

  it('is named when its rule can’t be read, with the first date alone, which needs no rule', () => {
    const odd = weekly({ title: 'Odd', rule: 'FREQ=YEARLY;BYWEEKNO=20' });
    expect(lines([odd], '2026-12-28', '2027-01-06')).toEqual(['? Odd']);
    expect(lines([odd], '2026-09-01', '2026-09-02')).toEqual(['Tue, Sep 1, 9:00 AM to 9:30 AM: Odd', '? Odd']);
    expect(lines([odd], '2026-08-01', '2026-08-31')).toEqual([]);
  });
});

/**
 * Calendar saves a changed occurrence as an event of its own, and AppleScript doesn't say which date it was. On macOS 27
 * its uid is its own too, so all that ties it to the series is its title. A meeting listed twice is a nuisance; one that
 * is left out is missed. So a date goes only when it is sure to be the one that changed, or its time stays taken.
 */
describe('a single event beside a series with its title', () => {
  const series = (over: Partial<CalendarEvent> = {}): CalendarEvent => ({
    ...event({ uid: 'S', start: '2026-09-01 09:00', end: '2026-09-01 09:30', rule: 'FREQ=WEEKLY' }),
    ...over,
  });
  const single = (start: string, end: string, over: Partial<CalendarEvent> = {}): CalendarEvent => ({
    ...event({ uid: 'other', start, end }),
    ...over,
  });

  it('is listed with the date it may have been, and the answer says so', () => {
    const later = single('2026-12-31 14:00', '2026-12-31 14:30');
    expect(lines([series(), later], '2026-12-28', '2027-01-04')).toEqual([
      'Tue, Dec 29, 9:00 AM to 9:30 AM: Standup',
      'Thu, Dec 31, 2:00 PM to 2:30 PM: Standup',
      '"Standup" on Tue, Dec 29, 9:00 AM may have been moved to Thu, Dec 31, 2:00 PM. The Calendar app shows which.',
    ]);
  });

  it('is named also when it is outside the days asked for, and its date is in them', () => {
    const later = single('2026-12-31 14:00', '2026-12-31 14:30');
    expect(lines([later, series()], '2026-12-29', '2026-12-30')).toEqual([
      'Tue, Dec 29, 9:00 AM to 9:30 AM: Standup',
      '"Standup" on Tue, Dec 29, 9:00 AM may have been moved to Thu, Dec 31, 2:00 PM. The Calendar app shows which.',
    ]);
    expect(lines([later, series()], '2026-12-31', '2027-01-01')).toEqual(['Thu, Dec 31, 2:00 PM to 2:30 PM: Standup']);
  });

  it('does not hide the standup of that morning when it is a second one in the afternoon', () => {
    const daily = series({ rule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' });
    const second = single('2026-12-29 16:00', '2026-12-29 16:30');
    expect(lines([daily, second], '2026-12-29', '2026-12-30')).toEqual([
      'Tue, Dec 29, 9:00 AM to 9:30 AM: Standup',
      'Tue, Dec 29, 4:00 PM to 4:30 PM: Standup',
      '"Standup" on Tue, Dec 29, 9:00 AM may have been moved to Tue, Dec 29, 4:00 PM. The Calendar app shows which.',
    ]);
  });

  it('does not hide a date of either series around it, and brings one note', () => {
    const gym = (day: string, uid: string) =>
      event({ title: 'Gym', uid, start: `${day} 18:00`, end: `${day} 19:00`, rule: 'FREQ=WEEKLY' });
    const extra = event({ title: 'Gym', uid: 'X', start: '2026-12-30 17:00', end: '2026-12-30 18:00' });
    expect(lines([gym('2026-09-07', 'M'), gym('2026-09-03', 'T'), extra], '2026-12-28', '2027-01-03')).toEqual([
      'Mon, Dec 28, 6:00 PM to 7:00 PM: Gym',
      'Wed, Dec 30, 5:00 PM to 6:00 PM: Gym',
      'Thu, Dec 31, 6:00 PM to 7:00 PM: Gym',
      '"Gym" on Thu, Dec 31, 6:00 PM may have been moved to Wed, Dec 30, 5:00 PM. The Calendar app shows which.',
    ]);
  });

  it.each(['FREQ=WEEKLY', 'FREQ=MONTHLY;BYDAY=-1TU'])('does not hide the next date of %s', (rule) => {
    const early = single('2026-12-26 09:00', '2026-12-26 09:30');
    expect(lines([series({ rule }), early], '2026-12-29', '2026-12-30')).toEqual([
      'Tue, Dec 29, 9:00 AM to 9:30 AM: Standup',
      '"Standup" on Tue, Dec 29, 9:00 AM may have been moved to Sat, Dec 26, 9:00 AM. The Calendar app shows which.',
    ]);
  });

  it('is not taken for a change where Calendar split a series in two, for this and all future events', () => {
    const before = series({ rule: 'FREQ=WEEKLY;UNTIL=20261222T140000Z' });
    const after = event({ uid: 'S2', start: '2026-12-29 10:00', end: '2026-12-29 10:30', rule: 'FREQ=WEEKLY' });
    const split = [
      'Tue, Dec 22, 9:00 AM to 9:30 AM: Standup',
      'Tue, Dec 29, 10:00 AM to 10:30 AM: Standup',
      'Tue, Jan 5, 10:00 AM to 10:30 AM: Standup',
    ];
    expect(lines([before, after], '2026-12-21', '2027-01-06')).toEqual(split);
    const extra = single('2026-12-26 09:00', '2026-12-26 09:30');
    const withExtra = lines([before, after, extra], '2026-12-21', '2027-01-06');
    expect(withExtra).toEqual(expect.arrayContaining(split));
    expect(withExtra.filter((line) => line.includes('may have been moved'))).toHaveLength(1);
  });

  it('takes the place of the date with its start, which leaves no time out', () => {
    const longer = single('2026-12-29 09:00', '2026-12-29 11:00', { place: 'Room 4' });
    expect(lines([series(), longer], '2026-12-28', '2027-01-04')).toEqual([
      'Tue, Dec 29, 9:00 AM to 11:00 AM: Standup (Room 4)',
    ]);
  });

  it('takes the place of one date, the nearest, when it has the uid of the series, whatever its title', () => {
    const renamed = single('2026-12-30 16:00', '2026-12-30 18:00', { uid: 'S', title: 'Retro' });
    const twin = series({ start: at('2026-09-02 09:00'), end: at('2026-09-02 09:30') });
    expect(lines([series(), twin, renamed], '2026-12-28', '2027-01-06')).toEqual([
      'Tue, Dec 29, 9:00 AM to 9:30 AM: Standup',
      'Wed, Dec 30, 4:00 PM to 6:00 PM: Retro',
      'Tue, Jan 5, 9:00 AM to 9:30 AM: Standup',
      '"Standup" on Wed, Dec 30, 9:00 AM is taken as moved to Wed, Dec 30, 4:00 PM, so only the new time is listed.',
    ]);
  });

  it('is an event of its own when the date nearest to it was deleted', () => {
    const deleted = series({ excluded: [at('2026-12-29 09:00')] });
    const later = single('2026-12-31 14:00', '2026-12-31 14:30');
    const both = ['Thu, Dec 31, 2:00 PM to 2:30 PM: Standup', 'Tue, Jan 5, 9:00 AM to 9:30 AM: Standup'];
    expect(lines([deleted, later], '2026-12-28', '2027-01-06')).toEqual(both);
    expect(lines([deleted, { ...later, uid: 'S' }], '2026-12-28', '2027-01-06')).toEqual(both);
  });

  it.each<[string, CalendarEvent]>([
    ['another title', single('2026-12-30 14:00', '2026-12-30 14:30', { title: 'Lunch' })],
    ['another calendar', single('2026-12-30 14:00', '2026-12-30 14:30', { calendarId: '2' })],
    ['another calendar and the same start', single('2026-12-29 09:00', '2026-12-29 09:30', { calendarId: '2' })],
    ['another length', single('2026-12-29 14:00', '2026-12-29 16:00')],
  ])('brings no note when it has %s: both are listed', (_, other) => {
    const found = lines([series(), other], '2026-12-28', '2027-01-04');
    expect(found).toHaveLength(2);
    expect(found[0]).toBe('Tue, Dec 29, 9:00 AM to 9:30 AM: Standup');
  });

  it('brings no note for the date asked for when another is nearer, also one well past the range', () => {
    const ninthDay = event({
      uid: 'S',
      start: '2026-12-01 09:00',
      end: '2026-12-01 09:30',
      rule: 'FREQ=DAILY;INTERVAL=9',
    });
    const other = single('2027-01-03 09:00', '2027-01-03 09:30');
    expect(lines([ninthDay, other], '2026-12-28', '2026-12-29')).toEqual(['Mon, Dec 28, 9:00 AM to 9:30 AM: Standup']);
  });

  it('brings no note when it is more than a week away', () => {
    const oneOff = single('2026-09-10 09:00', '2026-09-10 09:30');
    expect(lines([series({ rule: 'FREQ=YEARLY' }), oneOff], '2026-09-01', '2026-09-11')).toHaveLength(2);
  });
});
