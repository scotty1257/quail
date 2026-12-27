import { afterEach, describe, expect, it, vi } from 'vitest';
import { calendarIntervals, nextRun, parseTiming, readAdd, WHEN_EXAMPLES } from '../src/schedule/when';

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The next run of `when` after a local time, written as a local time, in `zone`. */
function nextIn(zone: string, when: string, from: [number, number, number, number, number]): string {
  vi.stubEnv('TZ', zone);
  const timing = parseTiming(when);
  if (!timing) throw new Error(`${when} was refused`);
  const [y, mo, d, h, mi] = from;
  return nextRun(timing, new Date(y, mo - 1, d, h, mi))
    .toString()
    .slice(0, 21);
}

describe('when a schedule runs', () => {
  it.each([
    ['hourly', 'hourly'],
    ['daily 8:00', 'daily 8:00'],
    ['Weekdays 08:00', 'weekdays 8:00'],
    ['WEEKENDS  9:30', 'weekends 9:30'],
    ['mon,thu 18:00', 'mon,thu 18:00'],
    ['Thu,MON,thu 18:00', 'mon,thu 18:00'],
    ['sun 0:00', 'sun 0:00'],
    [' daily 23:59 ', 'daily 23:59'],
  ])('%s is read as %s', (typed, text) => {
    expect(parseTiming(typed)?.text).toBe(text);
  });

  it.each([
    ...['', 'daily', '8:00', 'daily 8am', 'daily 8', 'daily 25:00', 'daily 24:00', 'daily 8:60', 'daily 8:5'],
    ...['weekday 8:00', 'mon-fri 8:00', 'monday 8:00', 'mon, thu 8:00', 'mon,,thu 8:00', ',mon 8:00', 'mon,xyz 8:00'],
    ...['hourly 8:00', 'every day 8:00', 'daily 8:00 pm', 'daily 8:00:00', 'daily -8:00', 'daily 8.00', '0 8 * * *'],
  ])('%j is refused', (typed) => {
    expect(parseTiming(typed)).toBeUndefined();
  });

  it('names every form it takes in the examples', () => {
    for (const example of WHEN_EXAMPLES) expect(parseTiming(example)?.text).toBe(example);
  });
});

describe('what launchd is told', () => {
  const intervals = (when: string) => calendarIntervals(parseTiming(when) as never);

  it('gives one time for every hour and every day, and one for each day named', () => {
    expect(intervals('hourly')).toEqual([{ Minute: 0 }]);
    expect(intervals('daily 8:05')).toEqual([{ Hour: 8, Minute: 5 }]);
    expect(intervals('weekends 9:30')).toEqual([
      { Weekday: 6, Hour: 9, Minute: 30 },
      { Weekday: 0, Hour: 9, Minute: 30 },
    ]);
    expect(intervals('weekdays 8:00').map((i) => i.Weekday)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('the next run', () => {
  it.each([
    ['daily 8:00', [2026, 12, 26, 7, 59], 'Sat Dec 26 2026 08:00'],
    ['daily 8:00', [2026, 12, 26, 8, 0], 'Sun Dec 27 2026 08:00'], // it is running now
    ['weekdays 8:00', [2026, 12, 25, 9, 0], 'Mon Dec 28 2026 08:00'],
    ['weekends 9:30', [2026, 12, 26, 10, 0], 'Sun Dec 27 2026 09:30'],
    ['mon,thu 18:00', [2026, 12, 28, 18, 1], 'Thu Dec 31 2026 18:00'],
    ['mon 18:00', [2026, 12, 28, 18, 1], 'Mon Jan 04 2027 18:00'],
    ['hourly', [2026, 12, 26, 23, 1], 'Sun Dec 27 2026 00:00'],
    ['hourly', [2026, 12, 26, 23, 0], 'Sun Dec 27 2026 00:00'],
  ] as const)('of %s after %j is %s', (when, from, next) => {
    expect(nextIn('America/New_York', when, [...from])).toBe(next);
  });

  it('keeps the time on the clock when the clocks change', () => {
    // 2027: forward on 14 March, back on 7 November.
    expect(nextIn('America/New_York', 'daily 8:00', [2027, 3, 13, 9, 0])).toBe('Sun Mar 14 2027 08:00');
    expect(nextIn('America/New_York', 'daily 8:00', [2027, 11, 6, 9, 0])).toBe('Sun Nov 07 2027 08:00');
    expect(nextIn('Europe/Berlin', 'weekends 9:30', [2027, 3, 27, 10, 0])).toBe('Sun Mar 28 2027 09:30');
  });

  it('gives the hour after a time that is skipped, and the first of a time that comes twice', () => {
    expect(nextIn('America/New_York', 'daily 2:30', [2027, 3, 13, 3, 0])).toBe('Sun Mar 14 2027 03:30');
    expect(nextIn('America/New_York', 'daily 1:30', [2027, 11, 6, 2, 0])).toBe('Sun Nov 07 2027 01:30');
    expect(nextIn('America/New_York', 'hourly', [2027, 3, 14, 1, 10])).toBe('Sun Mar 14 2027 03:00');
  });

  it('is on the hour in a zone that is half an hour off', () => {
    expect(nextIn('Asia/Kolkata', 'hourly', [2026, 12, 26, 10, 10])).toBe('Sat Dec 26 2026 11:00');
  });
});

describe('what is typed after add', () => {
  it.each([
    [['weekdays 8:00', "What's on today, and what is due?"], 'weekdays 8:00', "What's on today, and what is due?"],
    [['weekdays', '8:00', 'brief', 'me'], 'weekdays 8:00', 'brief me'],
    [['hourly', 'today'], 'hourly', 'today'],
    [['weekdays 8:00 brief me'], 'weekdays 8:00', 'brief me'],
    [['"weekdays 8:00" "brief me"'], 'weekdays 8:00', 'brief me'],
    [['“mon,thu 18:00” “brief me”'], 'mon,thu 18:00', 'brief me'],
    [["'daily 8:00' brief me"], 'daily 8:00', 'brief me'],
    [['hourly "news", then "weather"'], 'hourly', '"news", then "weather"'],
    [['daily 8:00', '"news"'], 'daily 8:00', '"news"'], // the shell took its own quotes off
    [['daily 8:00', ' two\nlines '], 'daily 8:00', 'two\nlines'],
    [['daily 8:00', '/clear'], 'daily 8:00', '/clear'],
  ])('%j', (words, when, prompt) => {
    expect(readAdd(words)).toEqual({ timing: parseTiming(when), prompt });
  });

  it.each([
    [[]],
    [['weekdays 8:00']],
    [['weekdays 8:00', '  ']],
    [['hourly', '']],
    [['weekdays 8am', 'brief me']],
    [['mon-fri 8:00 brief me']],
    [['hourly 8:00', 'brief me']],
    [['hourly 8:00 brief me']],
    [['"weekdays 8:00" ""']],
    [['brief me']],
  ])('%j is refused with the examples', (words) => {
    const read = readAdd(words);
    expect('refused' in read && read.refused).toMatch(
      /hourly.*daily 8:00.*weekdays 8:00.*weekends 9:30.*mon,thu 18:00/s,
    );
  });
});
