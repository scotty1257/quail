import { MONTHS } from '../autonomy/said';

/**
 * The day in the owner's words after /tell-me-when, as far as code can read it: a small model names one that isn't in
 * them, or miscounts one that is, and the owner is then told of the wrong day. Pure. English only, as the words for
 * "at once" are; what isn't read here counts as no day, and then the card says so.
 */

const DAY_MS = 24 * 3_600_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const NUMBERS = [
  ...['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'],
  ...['eleven', 'twelve', 'thirteen', 'fourteen'],
];

/** A day on the calendar, counted from 1970: no clock and no time zone in it. */
type Day = number;
const dayOf = (year: number, month: number, date: number): Day => Date.UTC(year, month, date) / DAY_MS;
/** Today on this Mac's clock. */
function todayOf(now: number): Day {
  const clock = new Date(now);
  return dayOf(clock.getFullYear(), clock.getMonth(), clock.getDate());
}
const partsOf = (day: Day) => {
  const d = new Date(day * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), date: d.getUTCDate(), weekday: d.getUTCDay() };
};

/** Whether a day is the one that some words mean. */
type Means = (day: Day) => boolean;
interface Found {
  index: number;
  end: number;
  means: Means;
  /** What else has to hold when nothing beside it says more: "Friday" is a near one, "Friday 29 January" that one. */
  alone?: Means;
  /** It can be read two ways, or is no day at all in "signed by 30 people": code alone never takes it. */
  isOpen?: boolean;
}
/** One way to say a day. */
type Reader = (words: string, today: Day) => Found[];

const MONTH_NAMES = `${MONTHS.map((m) => `${m}|${m.slice(0, 3)}`).join('|')}|sept`;
const MONTH = `(${MONTH_NAMES})\\b\\.?`;
const monthOf = (name: string): number =>
  MONTHS.findIndex((m) => m.toLowerCase().startsWith(name.slice(0, 3).toLowerCase()));

const find = (
  words: string,
  pattern: string,
  means: (m: RegExpMatchArray) => Means,
  more: { alone?: Means; isOpen?: (m: RegExpMatchArray) => boolean } = {},
): Found[] =>
  [...words.matchAll(new RegExp(pattern, 'gi'))].map((m) => ({
    ...{ index: m.index, end: m.index + m[0].length, means: means(m) },
    ...(more.alone && { alone: more.alone }),
    ...(more.isOpen?.(m) && { isOpen: true }),
  }));

/** One date, of any year unless the words name it: 2027, or 27. */
const isOn =
  (month: number, date: number, year?: string): Means =>
  (day) => {
    const on = partsOf(day);
    return on.month === month && on.date === date && (!year || on.year === (+year < 100 ? 2000 + +year : +year));
  };
/** The year after a date. */
const YEAR = '(?:,?\\s+(20\\d\\d)\\b)?';

/** Whether "3/4" has two readings, "15.10" may be a time, or "30.15" is no date. */
function isOpenDate([text, first, second, year]: RegExpMatchArray): boolean {
  const [a, b] = [+first, +second];
  if (text.includes('.')) return b > 12 || (!year && a < 24 && second.length === 2);
  return a !== b && a <= 12 === b <= 12;
}

/** "8 January", "January 8th", "8/1" either way round, "2027-01-08". */
const byDate: Reader = (words) => [
  ...find(words, `\\b(\\d{1,2})(?:st|nd|rd|th)?\\.?\\s*(?:of\\s+)?${MONTH}${YEAR}`, (m) =>
    isOn(monthOf(m[2]), +m[1], m[3]),
  ),
  ...find(words, `\\b${MONTH}\\s*(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\b${YEAR}`, (m) =>
    isOn(monthOf(m[1]), +m[2], m[3]),
  ),
  ...find(words, '\\b(\\d{4})-(\\d{1,2})-(\\d{1,2})\\b', (m) => (day) => day === dayOf(+m[1], +m[2] - 1, +m[3])),
  // Not "3.50" or "12.5 euros".
  ...find(
    words,
    '(?<![\\d./-])(0?[1-9]|[12]\\d|3[01])[./](0?[1-9]|[12]\\d|3[01])(?:[./](\\d{4}|\\d{2}))?(?![\\d/])(?!\\s*(?:euros?|eur|dollars?|usd|pounds?|gbp|kr|sek|%|[€$£]))',
    (m) => {
      const [a, b] = [+m[1], +m[2]];
      return (day) => isOn(b - 1, a, m[3])(day) || isOn(a - 1, b, m[3])(day);
    },
    { isOpen: isOpenDate },
  ),
];

const isNumber =
  (date: number): Means =>
  (day) =>
    partsOf(day).date === date;
/** The next one with this number, or one of next month when the words say so. */
const isNear =
  (words: string, today: Day): Means =>
  (day) =>
    day - today < 31 || /\bnext month\b/i.test(words);

/** "by the 15th", "before the 15". */
const byDeadline: Reader = (words, today) =>
  find(
    words,
    '\\b(?:by|before|until|till|on)\\s+(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*(?:[:.]\\d|am\\b|pm\\b|o\\W?clock))',
    (m) => isNumber(+m[1]),
    { alone: isNear(words, today), isOpen: (m) => /\d$/.test(m[0]) },
  );

const byOrdinal: Reader = (words, today) =>
  find(words, '\\b(\\d{1,2})(?:st|nd|rd|th)\\b', (m) => isNumber(+m[1]), {
    ...{ alone: isNear(words, today), isOpen: () => true },
  });

/** "Friday": this one or the one after. "Next Friday" is either, and "Sun" may be a name. */
const byWeekday: Reader = (words, today) =>
  find(
    words,
    `\\b(?:next\\s+)?(${WEEKDAYS.map((d) => `${d}|${d.slice(0, 3)}`).join('|')}|tues|thurs?)\\b`,
    (m) => {
      const weekday = WEEKDAYS.findIndex((d) => d.startsWith(m[1].slice(0, 3).toLowerCase()));
      return (day) => partsOf(day).weekday === weekday;
    },
    { alone: (day) => day - today < 14, isOpen: (m) => /^(?:next|sun$|sat$|wed$)/i.test(m[0]) },
  );

const countOf = (said: string): number =>
  /^\d+$/.test(said) ? +said : /^an?$/i.test(said) ? 1 : NUMBERS.indexOf(said.toLowerCase()) + 1;

const COUNT = `(\\d{1,3}|an?|${NUMBERS.join('|')})`;

/** "today", "within two weeks", "next week", "the end of the month". */
const byDistance: Reader = (words, today) => {
  const { year, month, date, weekday } = partsOf(today);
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
    ...find(words, `\\b(?:in|within)\\s+(?:the\\s+next\\s+)?${COUNT}\\s+(day|week|fortnight)s?\\b`, (m) => {
      const days =
        countOf(m[1]) * { day: 1, week: 7, fortnight: 14 }[m[2].toLowerCase() as 'day' | 'week' | 'fortnight'];
      return within(today + days, today + days);
    }),
    ...find(words, `\\b(?:in|within)\\s+(?:the\\s+next\\s+)?${COUNT}\\s+hours?\\b`, (m) => {
      const days = countOf(m[1]) / 24;
      return within(today + Math.floor(days), today + Math.ceil(days));
    }),
    ...find(words, `\\b(?:in|within)\\s+(?:the\\s+next\\s+)?${COUNT}\\s+months?\\b`, (m) => {
      const months = countOf(m[1]);
      const then = Math.min(dayOf(year, month + months, date), last(months));
      return within(then, then);
    }),
    ...say('\\bend of (?:(?:the|this) )?day\\b', within(today, today)),
    // Some end theirs on Friday.
    ...say('\\bend of (?:(?:the|this) )?week\\b', within(Math.max(today, sunday - 2), sunday)),
    ...say('\\bend of next week\\b', within(sunday + 5, sunday + 7)),
    ...say('\\bend of next month\\b', within(last(1), last(1))),
    ...say('\\bend of (?:(?:the|this) )?year\\b', within(dayOf(year, 11, 31), dayOf(year, 11, 31))),
    ...say('\\bthis week\\b', within(today, sunday)),
    ...say('\\bnext week\\b', within(sunday + 1, sunday + 7)),
    ...say('\\bweekend\\b', within(sunday - 1, sunday + 7)),
    ...say('\\b(?:end of (?:(?:the|this) )?month|month[- ]end)\\b', within(last(0), last(0))),
    ...say('\\bthis month\\b', within(today, last(0))),
    ...say('\\bnext month\\b', within(last(0) + 1, last(1))),
    ...say('\\b(?:this year|new year)\\b', within(dayOf(year, 11, 31), dayOf(year, 12, 1))),
    ...say('\\b(?:christmas|xmas)\\b', within(dayOf(year, 11, 24), dayOf(year, 11, 25))),
  ];
};

/** "in January", "the end of January". "May" is a word of its own, so only after one that makes it a month. */
const byMonth: Reader = (words) =>
  find(
    words,
    `\\b(end of|in|by|before|until|during|mid|early|late)[\\s-]+${MONTH}(?!\\s*\\d{1,2}\\b)`,
    (m) => (day) => {
      const isLast = partsOf(day + 1).date === 1;
      return partsOf(day).month === monthOf(m[2]) && (m[1].toLowerCase() !== 'end of' || isLast);
    },
  );

/** The surest way to say a day first: in "the 5th invoice, by 8 January" only the date is the day. */
const READERS: readonly Reader[] = [byDate, byDeadline, byWeekday, byDistance, byMonth, byOrdinal];

/** All the days in some words, each part of them read one way: the surest. */
function daysIn(words: string, today: Day): (Found & { reader: number })[] {
  const found: (Found & { reader: number })[] = [];
  READERS.forEach((read, reader) => {
    for (const one of read(words, today))
      if (!found.some((other) => one.index < other.end && other.index < one.end)) found.push({ ...one, reader });
  });
  return found.sort((a, b) => a.index - b.index);
}

/** What may stand between two parts of one day: "Friday the 8th", "Friday, 29 January". */
const SAME_DAY = /^[\s,]*(?:(?:the|of|on)\s+)*$/i;
/** The day that every part of it means: "Friday the 8th". */
const allOf =
  (parts: readonly Found[]): Means =>
  (day) =>
    parts.every(({ means, alone }) => means(day) && (parts.length > 1 || !alone || alone(day)));
const DEADLINE = /\b(?:by|before|until|till|within|(?:no|not) later than|earlier than|ahead of)\b/gi;
const BEFORE = /^(?:before|earlier|ahead)/i;

/**
 * Whether a day is the one in the words; undefined when they have none. What follows "by" or "before" is the day, and
 * every part of it has to fit; "before the 15th" may be the 14th. Without such a word it is the surest day there is.
 */
function dayIn(words: string, today: Day): Means | undefined {
  for (const { 0: word, index } of [...words.matchAll(DEADLINE)].reverse()) {
    const tail = words.slice(index);
    const [first, ...more] = daysIn(tail, today);
    if (!first) continue;
    const parts = [first];
    for (const one of more) {
      if (!SAME_DAY.test(tail.slice(parts[parts.length - 1].end, one.index))) break;
      parts.push(one);
    }
    const isIt = allOf(parts);
    return BEFORE.test(word) ? (day) => isIt(day) || isIt(day + 1) : isIt;
  }
  const found = daysIn(words, today);
  const surest = Math.min(...found.map(({ reader }) => reader));
  const meant = found.filter(({ reader }) => reader === surest);
  return meant.length ? (day) => meant.some(({ means, alone }) => means(day) && (!alone || alone(day))) : undefined;
}

/**
 * How the day a model read fits the words: `none` when they have no day, `other` when they have one and this isn't it.
 * `by` is YYYY-MM-DD; anything else is no day that fits.
 */
export function dayFits(words: string, by: string, now: number): 'same' | 'other' | 'none' {
  const isIt = dayIn(words, todayOf(now));
  if (!isIt) return 'none';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(by);
  return m && isIt(dayOf(+m[1], +m[2] - 1, +m[3])) ? 'same' : 'other';
}

/** What may stand between "by" and its day: "by 5 pm on Friday". Not for "before", which would then mean that day. */
const TO_DAY = /^\s*(?:the\s+|this\s+)?$/i;
const TO_TIME = /^\s*(?:\d{1,2}(?:[:.]\d\d)?\s*(?:am|pm|o\W?clock)?|noon)\s+(?:on\s+)?$/i;
/** What follows a day that stands for itself: "before the 2nd reminder" and "by the Friday meeting" are no such day. */
const ENDS =
  /^\s*(?:$|[^\s\p{L}\d]|(?:and|or|but|at|in|so|as|because|since|if|please|from|with|to|about|on|for|of|when|which|that|then|otherwise|I|it|he|she|we|they)\b)/iu;
const AT_LATEST = /^[\s,]*at (?:the )?latest\b/i;
/** "Don't tell me until Friday", "not before Friday": no day it has to come by. */
const NOT_UNTIL = /(?:\b(?:not|never|no|nothing|cannot|dont)\b|n['’]t\b)[^.;,]*$/i;

/** A day in the words that code is sure of. */
export interface SureDay {
  /** YYYY-MM-DD. None when there is no such day within a year: "30 February", "8 January" of a year gone by. */
  by?: string;
  /** It is said as the last day: "by Friday", and not "my appointment on Friday". */
  isLast: boolean;
}

/** How a deadline word stands to the day at `start`: right before it, not at all, or `open`: it is there, but not about this day for sure. */
function deadlineOf(words: string, start: number, end: number): { isLast: boolean; isBefore: boolean } | 'open' {
  const all = [...words.matchAll(DEADLINE)].filter(({ index }) => index < end);
  const last = all[all.length - 1];
  const isLatest = AT_LATEST.test(words.slice(end));
  if (!last) return { isLast: isLatest, isBefore: false };
  const isBefore = BEFORE.test(last[0]);
  const after = last.index + last[0].length;
  const gap = words.slice(after, Math.max(after, start));
  if (/^(?:before|until|till)$/i.test(last[0]) && NOT_UNTIL.test(words.slice(0, last.index))) return 'open';
  if (!TO_DAY.test(gap) && (isBefore || !TO_TIME.test(gap)))
    return isLatest ? { isLast: true, isBefore: false } : 'open';
  // "by the 15th" holds its own "by". "The end of the month" is no such noun.
  const isNoun = /\bthe\s+(?:\S+\s*)?$/i.test(words.slice(last.index, start < after ? end : start));
  return isNoun && !/^(?:end|day after)\b/i.test(words.slice(start)) && !ENDS.test(words.slice(end))
    ? 'open'
    : { isLast: true, isBefore };
}

/**
 * The one day in the words, when they have just one and it has one meaning. Undefined when they have none, two, or one
 * that is a span ("next week") or can be read two ways ("3/4", "next Friday"): then a model chooses, and dayFits checks.
 */
export function sureDay(words: string, now: number): SureDay | undefined {
  const today = todayOf(now);
  const groups: Found[][] = [];
  for (const one of daysIn(words, today)) {
    const group = groups[groups.length - 1];
    if (group && SAME_DAY.test(words.slice(group[group.length - 1].end, one.index))) group.push(one);
    else groups.push([one]);
  }
  // "The 2nd reminder, by Friday": a number beside a day is a number.
  const days = groups.filter((group) => groups.length === 1 || group.length > 1 || !isBareNumber(words, group[0]));
  const [parts] = days;
  if (!parts || days.length > 1 || (parts.length === 1 && parts[0].isOpen)) return undefined;
  const end = parts[parts.length - 1].end;
  const said = deadlineOf(words, parts[0].index, end);
  if (said === 'open') return undefined;
  const meant = Array.from({ length: 365 }, (_, i) => today + i).filter(allOf(parts));
  // "Friday" is the next one, but said on a Friday it may be today.
  const isNext = meant.length === 2 && meant[1] - meant[0] === 7 && meant[0] !== today;
  if (meant.length > 1 && !isNext) return undefined;
  const day = meant.length ? meant[0] - (said.isBefore ? 1 : 0) : undefined;
  return { isLast: said.isLast, ...(day !== undefined && { by: nameOf(day) }) };
}

/** YYYY-MM-DD. */
const nameOf = (day: Day): string => new Date(day * DAY_MS).toISOString().slice(0, 10);
const isBareNumber = (words: string, { index, end }: Found): boolean =>
  /^\d{1,2}(?:st|nd|rd|th)$/i.test(words.slice(index, end));

/** Whether words say by when, without a day that code is sure of: "by next week", "before 3/4". */
export function hasOpenDeadline(words: string, now: number): boolean {
  const today = todayOf(now);
  return daysIn(words, today).some(({ index, end }) => {
    const said = deadlineOf(words, index, end);
    return said !== 'open' && said.isLast;
  });
}

const DAY_WORD = new RegExp(`^\\d{1,2}\\.(?:${MONTH_NAMES})(?:[./-]?\\d{2,4})?$`, 'i');
/** Whether a word with a dot in it is a day, "8.jan" or "31.Dec.2026", and not the domain that it looks like. */
export const isDayWord = (word: string): boolean => DAY_WORD.test(word);
