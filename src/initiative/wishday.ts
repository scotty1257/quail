import { MONTHS } from '../autonomy/said';

/**
 * The day in the owner's words after /tell-me-when, as far as code can read it: a small model names one that isn't in
 * them, or miscounts one that is, and the owner is then told of the wrong day. Pure. English only, as the words for
 * "at once" are; what isn't read here counts as no day, and then the card has none.
 */

const DAY_MS = 24 * 3_600_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const NUMBERS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

/** A day on the calendar, counted from 1970: no clock and no time zone in it. */
type Day = number;
const dayOf = (year: number, month: number, date: number): Day => Date.UTC(year, month, date) / DAY_MS;
const partsOf = (day: Day) => {
  const d = new Date(day * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), date: d.getUTCDate(), weekday: d.getUTCDay() };
};

/** Whether a day is the one that some words mean. */
type Means = (day: Day) => boolean;
interface Found {
  index: number;
  means: Means;
}
/** One way to say a day. */
type Reader = (words: string, today: Day) => Found[];

const MONTH = `(${MONTHS.map((m) => `${m}|${m.slice(0, 3)}`).join('|')}|sept)\\b\\.?`;
const monthOf = (name: string): number =>
  MONTHS.findIndex((m) => m.toLowerCase().startsWith(name.slice(0, 3).toLowerCase()));

const find = (words: string, pattern: string, means: (m: RegExpMatchArray) => Means): Found[] =>
  [...words.matchAll(new RegExp(pattern, 'gi'))].map((m) => ({ index: m.index, means: means(m) }));

const isOn =
  (month: number, date: number): Means =>
  (day) =>
    partsOf(day).month === month && partsOf(day).date === date;

/** "8 January", "January 8th", "8/1" either way round, "2027-01-08". */
const byDate: Reader = (words) => [
  ...find(words, `\\b(\\d{1,2})(?:st|nd|rd|th)?\\.?\\s*(?:of\\s+)?${MONTH}`, (m) => isOn(monthOf(m[2]), +m[1])),
  ...find(words, `\\b${MONTH}\\s*(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\b`, (m) => isOn(monthOf(m[1]), +m[2])),
  ...find(words, '\\b(\\d{4})-(\\d{1,2})-(\\d{1,2})\\b', (m) => (day) => day === dayOf(+m[1], +m[2] - 1, +m[3])),
  ...find(words, '(?<![\\d./-])(\\d{1,2})[./](\\d{1,2})(?:[./]\\d{2,4})?(?![\\d/])', (m) => {
    const [a, b] = [+m[1], +m[2]];
    return (day) => isOn(b - 1, a)(day) || isOn(a - 1, b)(day);
  }),
];

/** The next day with this number, or one of next month when the words say so. */
const isNumber =
  (date: number, words: string, today: Day): Means =>
  (day) =>
    partsOf(day).date === date && (day - today < 31 || /\bnext month\b/i.test(words));

/** "by the 15th", "before the 15". */
const byDeadline: Reader = (words, today) =>
  find(
    words,
    '\\b(?:by|before|until|till|on)\\s+(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*(?:[:.]\\d|am\\b|pm\\b|o\\W?clock))',
    (m) => isNumber(+m[1], words, today),
  );

const byOrdinal: Reader = (words, today) =>
  find(words, '\\b(\\d{1,2})(?:st|nd|rd|th)\\b', (m) => isNumber(+m[1], words, today));

/** "Friday": this one or the one after. */
const byWeekday: Reader = (words, today) =>
  find(words, `\\b(${WEEKDAYS.map((d) => `${d}|${d.slice(0, 3)}`).join('|')}|tues|thurs?)\\b`, (m) => {
    const weekday = WEEKDAYS.findIndex((d) => d.startsWith(m[1].slice(0, 3).toLowerCase()));
    return (day) => partsOf(day).weekday === weekday && day - today < 14;
  });

const countOf = (said: string): number =>
  /^\d+$/.test(said) ? +said : /^an?$/i.test(said) ? 1 : NUMBERS.indexOf(said.toLowerCase()) + 1;

/** "today", "within two weeks", "next week", "the end of the month". */
const byDistance: Reader = (words, today) => {
  const { year, month, weekday } = partsOf(today);
  const sunday = today + ((7 - weekday) % 7);
  const last = (months: number): Day => dayOf(year, month + months + 1, 0);
  const within =
    (from: Day, to: Day): Means =>
    (day) =>
      day >= from && day <= to;
  const say = (pattern: string, means: Means) => find(words, pattern, () => means);
  return [
    ...say('\\b(?:today|tonight)\\b', within(today, today)),
    ...say('(?<!\\bafter\\s+)\\btomorrow\\b', within(today + 1, today + 1)),
    ...say('\\bday after tomorrow\\b', within(today + 2, today + 2)),
    ...find(
      words,
      `\\b(?:in|within)\\s+(?:the\\s+next\\s+)?(\\d{1,2}|an?|${NUMBERS.join('|')})\\s+(day|week)s?\\b`,
      (m) => {
        const days = countOf(m[1]) * (m[2].toLowerCase() === 'week' ? 7 : 1);
        return within(today + days, today + days);
      },
    ),
    ...say('\\bthis week\\b', within(today, sunday)),
    ...say('\\bnext week\\b', within(sunday + 1, sunday + 7)),
    ...say('\\bweekend\\b', within(sunday - 1, sunday + 7)),
    ...say('\\bend of (?:the|this) month\\b', within(last(0), last(0))),
    ...say('\\bthis month\\b', within(today, last(0))),
    ...say('\\bnext month\\b', within(last(0) + 1, last(1))),
    ...say('\\b(?:end of (?:the|this) year|this year|new year)\\b', within(dayOf(year, 11, 31), dayOf(year, 12, 1))),
  ];
};

/** "in January", "the end of January". "May" is a word of its own, so only after one that makes it a month. */
const byMonth: Reader = (words) =>
  find(words, `\\b(end of|in|by|before|until|during|mid|early|late)[\\s-]+${MONTH}(?!\\s*\\d)`, (m) => (day) => {
    const isLast = partsOf(day + 1).date === 1;
    return partsOf(day).month === monthOf(m[2]) && (m[1].toLowerCase() !== 'end of' || isLast);
  });

/** The surest way to say a day first: in "the 5th invoice, by 8 January" only the date is the day. */
const READERS: readonly Reader[] = [byDate, byDeadline, byWeekday, byDistance, byMonth, byOrdinal];

/** "before the 15th" may be the 14th. */
const isBefore = (words: string, index: number): boolean =>
  /\b(?:before|earlier than|ahead of)\s+(?:the\s+)?$/i.test(words.slice(0, index)) ||
  /^before\b/i.test(words.slice(index));

/**
 * How the day a model read fits the words: `none` when they have no day, `other` when they have one and this isn't it.
 * `by` is YYYY-MM-DD; anything else is no day that fits.
 */
export function dayFits(words: string, by: string, now: number): 'same' | 'other' | 'none' {
  const clock = new Date(now);
  const today = dayOf(clock.getFullYear(), clock.getMonth(), clock.getDate());
  const found = READERS.map((read) => read(words, today)).find((some) => some.length);
  if (!found) return 'none';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(by);
  if (!m) return 'other';
  const day = dayOf(+m[1], +m[2] - 1, +m[3]);
  const fits = ({ index, means }: Found) => means(day) || (isBefore(words, index) && means(day + 1));
  return found.some(fits) ? 'same' : 'other';
}
