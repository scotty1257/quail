/**
 * The events of some days, worked out from what the Calendar app gives over AppleScript: a repeating event only once,
 * with the date of its first occurrence and its rule. It is pure, and knows nothing of osascript (see src/apple.ts).
 *
 * Times are the clock of this Mac, as AppleScript gives them. It doesn't give an event's own time zone, so for a series
 * set in another zone:
 * - It is an hour off in the weeks when only one of the two has changed its clocks.
 * - Its rule can name the day before or after the one it falls on here. repeatDates tells by the first date, and calls
 *   the rule unreadable. It can't tell when that date is named too: Monday to Friday in Tokyo, from a Tuesday there, is
 *   Sunday to Thursday in New York from a Monday, and is listed here on Fridays and not on Sundays.
 */

import { headText, plainLine } from './util/text';

/** One guest of an event, and what they answered. */
export interface Guest {
  /** '' for one Calendar has no address of. */
  email: string;
  status: 'accepted' | 'declined' | 'tentative' | 'unknown';
}

/** An event as Calendar keeps it. One that repeats has its rule, an RRULE of RFC 5545, and its first occurrence. */
export interface CalendarEvent {
  /** Which calendar it is in, by its place among them: only compared, never shown. Two can have the same name. */
  calendarId: string;
  /** The name of that calendar. Whoever shares it with the owner may have chosen it. */
  calendar: string;
  /** Whether the owner can change that calendar. False for one they only subscribe to. */
  writable: boolean;
  /** Who was invited. Absent when that couldn't be read, or wasn't asked for: that is no "nobody". */
  guests?: readonly Guest[];
  /** What quail wrote in its url when it made it, `quail://effect/…`. Anybody who sees it there can copy it. */
  mark?: string;
  uid: string;
  title: string;
  place: string;
  start: Date;
  end: Date;
  allDay: boolean;
  /** '' for an event that doesn't repeat. */
  rule: string;
  /** The dates of a repeating event that were deleted. */
  excluded: Date[];
}

/** From one moment up to, and without, another. */
export interface Range {
  from: Date;
  to: Date;
}

/** One time an event takes place. An all-day one ends at the midnight after its last day. */
export interface Occurrence
  extends Pick<
    CalendarEvent,
    'title' | 'place' | 'allDay' | 'start' | 'end' | 'calendar' | 'writable' | 'guests' | 'mark'
  > {
  /** The event it is of: the series' own uid for a date that is sure to have been changed, whatever uid it got then. */
  uid: string;
  /**
   * Which date of the series it is, as "2027-01-11": the one the rule gives, wherever the date stands now. Absent for an
   * event that doesn't repeat.
   */
  date?: string;
  /**
   * The uid Calendar keeps a changed date under, when that isn't `uid`. Whoever looks the event up there needs this one:
   * under the other it finds the series, with the guests and the times of that.
   */
  ownUid?: string;
}

/** A uid that ends as the names below do: with a date or a number. */
const READS_LIKE_A_NAME = /(\/\d+-\d\d-\d\d|#\d+)$/;

/**
 * The name of an event that shares its uid with no other. The sender of an invitation picks its uid, so one that reads
 * like a name quail gives is marked: it could take the name of a date otherwise.
 */
function nameOf({ uid, date }: Occurrence): string {
  if (date) return `${uid}/${date}`;
  return READS_LIKE_A_NAME.test(uid) ? `${uid}#1` : uid;
}

/**
 * One name for each event of a list, so that a change to an event can be told from another event: "S/2027-01-11" for a
 * date of a series, else the uid. No two are the same. An event keeps its name from one look at the calendar to the
 * next, but for these:
 * - Two that would have one name, such as an invitation that is in two calendars, are "X" and "X#2" by the list's order,
 *   and nothing here says which calendar each is in. When the first is over, or comes behind the second, the second is
 *   "X", though nothing about it changed. So where a name has such a number in one of two looks, the events of that
 *   uid have to be compared by what they are before one is said to have changed or to be gone.
 * - A changed date with a uid of its own has the name of the date only while it is sure to be it (changeOf). Moved to
 *   another hour it goes by its own uid, and the date the rule gives is listed again.
 * - A day is by this Mac's clock, so after a trip to another time zone an evening series can have other names.
 */
export function namesOf(events: readonly Occurrence[]): string[] {
  const given = new Map<string, number>();
  return events.map((event) => {
    const name = nameOf(event);
    const nth = (given.get(name) ?? 0) + 1;
    given.set(name, nth);
    return nth === 1 ? name : `${name}#${nth}`;
  });
}

/** A date of a series, and the single event it may have become. */
export interface Moved {
  from: Occurrence;
  to: Occurrence;
  /** Whether it is taken for certain, so that `from` is not among the events. */
  isSure: boolean;
}

export interface Agenda {
  /** What takes place in the range, in order. */
  events: Occurrence[];
  /** The dates in the range that were moved, or may have been: at most one for each single event. */
  moved: Moved[];
  /** The first date of each event whose rule can't be read, so more may be in the range. One stands for all of a title. */
  unreadable: Occurrence[];
}

const DAY_MS = 86_400_000;

/**
 * What the clock reads at `d`, as if it were UTC. Days and lengths are counted on this, where every day has 24 hours:
 * a night the clocks change must not move an event.
 */
const wallClock = (d: Date): number =>
  Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());

/** The moment the clock reads `wall`, a number from wallClock. */
function fromWallClock(wall: number): Date {
  const d = new Date(wall);
  return new Date(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds(),
  );
}

/** A calendar day as a number, from 0 for 1 January 1970. */
const dayOf = (d: Date): number => Math.floor(wallClock(d) / DAY_MS);
const dayNumber = (year: number, month: number, day: number): number => Date.UTC(year, month, day) / DAY_MS;

function dateOfDay(day: number): { year: number; month: number; date: number } {
  const d = new Date(day * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), date: d.getUTCDate() };
}

/** The day of `d` as "2027-01-11", in no language. */
export const dayName = (d: Date): string =>
  [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');

/**
 * A time as "2026-12-31 14:00:00", by this Mac's clock: how quail's own records have one (what a look-up showed, a
 * receipt, the inbox), so that the same time is the same text in each of them.
 */
export const stampOf = (d: Date): string =>
  `${dayName(d)} ${[d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')}`;

/** The time stampOf() wrote, or the midnight a day written alone begins with. Undefined for any other text. */
export function fromStamp(text: string): Date | undefined {
  const m = /^(\d{4,})-(\d\d)-(\d\d)(?: (\d\d):(\d\d):(\d\d))?$/.exec(text);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)) : undefined;
}

/** 0 for Sunday. 1 January 1970 was a Thursday. */
const weekdayOf = (day: number): number => (((day + 4) % 7) + 7) % 7;

const FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'] as const;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

interface Rule {
  frequency: (typeof FREQUENCIES)[number];
  interval: number;
  count?: number;
  /** Whether an occurrence on this day, at this moment, is past the rule's end. */
  isOver: (day: number, at: Date, allDay: boolean) => boolean;
  /** `nth` is which one of the month or year: 2 for the second, -1 for the last. */
  weekdays?: { weekday: number; nth?: number }[];
  /** -1 is the last day of the month. */
  monthDays?: number[];
  /** 0 for January. */
  months?: number[];
  /** Which of the days of each period: -1 for the last. */
  positions?: number[];
  weekStart: number;
}

/**
 * The longest INTERVAL that is read. A larger one leads to years no date can have, and those would never come to an end.
 */
const LONGEST_INTERVAL = 9999;

/** A whole number from 1 to `max`; undefined for anything else. */
function wholeNumber(text: string, max: number): number | undefined {
  const n = /^\d+$/.test(text) ? Number(text) : 0;
  return n >= 1 && n <= max ? n : undefined;
}

/** A list of numbers from 1 to `max`, or from -1 down to -`max` where the rule counts from the end. */
function numbers(text: string, max: number, fromEnd = false): number[] | undefined {
  const sign = fromEnd ? /^[+-]/ : /^\+/;
  const found = text.split(',').map((part) => {
    const n = wholeNumber(part.replace(sign, ''), max);
    return n !== undefined && part.startsWith('-') ? -n : n;
  });
  return found.every((n) => n !== undefined) ? found : undefined;
}

function weekdaysIn(text: string): Rule['weekdays'] {
  const found = text.split(',').map((part) => {
    const [, nth, name] = /^([+-]?\d{1,2})?([A-Z]{2})$/.exec(part) ?? [];
    return { weekday: WEEKDAYS.indexOf(name), nth: nth === undefined ? undefined : Number(nth) };
  });
  return found.every(({ weekday, nth }) => weekday >= 0 && nth !== 0) ? found : undefined;
}

/**
 * When a rule's UNTIL has passed. A day alone includes that day. For an all-day event so does midnight UTC, which is how
 * other programs write a day; any other time is a real moment, such as the last second of the day where it was written.
 */
function endOf(until: string): Rule['isOver'] | undefined {
  const [, y, m, d, time, hour, minute, second, utc] =
    /^(\d{4})(\d{2})(\d{2})(T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(until) ?? [];
  if (!y) return;
  const lastDay = dayNumber(+y, +m - 1, +d);
  const { month, date } = dateOfDay(lastDay);
  if (month !== +m - 1 || date !== +d) return;
  if (!time) return (day) => day > lastDay;
  const wall = lastDay * DAY_MS + (+hour * 3600 + +minute * 60 + +second) * 1000;
  const last = utc ? wall : fromWallClock(wall).getTime();
  const isMidnightUtc = time === 'T000000Z';
  return (day, at, allDay) => (allDay && isMidnightUtc ? day > lastDay : at.getTime() > last);
}

/**
 * The rule an RRULE line states, for an event that starts on `startDay`; undefined when quail can't read all of it. A
 * part it doesn't know (BYHOUR, BYWEEKNO, RSCALE) changes the dates, so it is never skipped over.
 */
function parseRule(text: string, startDay: number): Rule | undefined {
  const parts = text
    .trim()
    .replace(/^RRULE:/i, '')
    .toUpperCase()
    .split(';')
    .filter(Boolean)
    .map((part) => part.split('='));
  const given = new Map(parts.map(([key, value]) => [key, value]));
  if (given.size !== parts.length || parts.some((part) => part.length !== 2)) return;
  const frequency = FREQUENCIES.find((f) => f === given.get('FREQ'));
  if (!frequency) return;
  const rule: Rule = { frequency, interval: 1, isOver: () => false, weekStart: 1 };
  for (const [key, value] of given) if (key !== 'FREQ' && !readPart(rule, key, value)) return;
  if (frequency === 'WEEKLY' && rule.monthDays) return;
  // "The second Monday" needs a month or a year to count in.
  if ((frequency === 'DAILY' || frequency === 'WEEKLY') && rule.weekdays?.some((d) => d.nth !== undefined)) return;
  return withStart(rule, startDay);
}

/** Puts one part of an RRULE in the rule, and says whether it could be read. */
function readPart(rule: Rule, key: string, value: string): boolean {
  switch (key) {
    case 'INTERVAL': {
      const interval = wholeNumber(value, LONGEST_INTERVAL);
      if (interval) rule.interval = interval;
      return interval !== undefined;
    }
    case 'COUNT':
      rule.count = wholeNumber(value, Number.MAX_SAFE_INTEGER);
      return rule.count !== undefined;
    case 'UNTIL': {
      const isOver = endOf(value);
      if (isOver) rule.isOver = isOver;
      return isOver !== undefined;
    }
    case 'BYDAY':
      rule.weekdays = weekdaysIn(value);
      return rule.weekdays !== undefined;
    case 'BYMONTHDAY':
      rule.monthDays = numbers(value, 31, true);
      return rule.monthDays !== undefined;
    case 'BYMONTH':
      rule.months = numbers(value, 12)?.map((month) => month - 1);
      return rule.months !== undefined;
    case 'BYSETPOS':
      rule.positions = numbers(value, 366, true);
      return rule.positions !== undefined;
    case 'WKST':
      rule.weekStart = WEEKDAYS.indexOf(value);
      return rule.weekStart >= 0;
    default:
      return false;
  }
}

/** The rule with what it leaves to the first occurrence: "every month" means on that day of the month. */
function withStart(rule: Rule, startDay: number): Rule {
  const { month, date } = dateOfDay(startDay);
  if (rule.weekdays || rule.monthDays) return rule;
  if (rule.frequency === 'WEEKLY') return { ...rule, weekdays: [{ weekday: weekdayOf(startDay) }] };
  if (rule.frequency === 'MONTHLY') return { ...rule, monthDays: [date] };
  if (rule.frequency === 'YEARLY') return { ...rule, monthDays: [date], months: rule.months ?? [month] };
  return rule;
}

/** Which day, week, month or year a day is in, numbered so that the next one is one more. */
function periodOf(rule: Rule, day: number): number {
  const { year, month } = dateOfDay(day);
  switch (rule.frequency) {
    case 'DAILY':
      return day;
    case 'WEEKLY':
      return Math.floor((day + 4 - rule.weekStart) / 7);
    case 'MONTHLY':
      return year * 12 + month;
    case 'YEARLY':
      return year;
  }
}

/** The first and last day of a month, its number as periodOf has it. */
const monthSpan = (month: number): [number, number] => [
  dayNumber(Math.floor(month / 12), month % 12, 1),
  dayNumber(Math.floor(month / 12), (month % 12) + 1, 0),
];

/** The stretches of days in a period in which the rule's days are looked for: "the first Monday" is one of each. */
function spansOf(rule: Rule, period: number): [number, number][] {
  switch (rule.frequency) {
    case 'DAILY':
      return [[period, period]];
    case 'WEEKLY': {
      const first = period * 7 - 4 + rule.weekStart;
      return [[first, first + 6]];
    }
    case 'MONTHLY':
      return [monthSpan(period)];
    case 'YEARLY':
      if (!rule.months) return [[dayNumber(period, 0, 1), dayNumber(period, 11, 31)]];
      return rule.months.map((month) => monthSpan(period * 12 + month));
  }
}

/** Whether the rule names `day`, one of the days from `first` to `last`. */
function isNamed(rule: Rule, day: number, first: number, last: number): boolean {
  const { year, month, date } = dateOfDay(day);
  if (rule.months && !rule.months.includes(month)) return false;
  if (rule.monthDays) {
    const fromEnd = dateOfDay(dayNumber(year, month + 1, 0)).date - date + 1;
    if (!rule.monthDays.some((n) => n === date || n === -fromEnd)) return false;
  }
  if (!rule.weekdays) return true;
  const nth = Math.floor((day - first) / 7) + 1;
  const nthFromEnd = Math.floor((last - day) / 7) + 1;
  return rule.weekdays.some(
    (named) =>
      named.weekday === weekdayOf(day) && (named.nth === undefined || named.nth === nth || named.nth === -nthFromEnd),
  );
}

/** The days of one period, in order. */
function daysOf(rule: Rule, period: number): number[] {
  const days: number[] = [];
  for (const [first, last] of spansOf(rule, period))
    for (let day = first; day <= last; day++) if (isNamed(rule, day, first, last)) days.push(day);
  days.sort((a, b) => a - b);
  const { positions } = rule;
  return positions ? days.filter((_, i) => positions.includes(i + 1) || positions.includes(i - days.length)) : days;
}

/**
 * Whether the rule names the day before or after the first date and not that date: a sign that it was written in a time
 * zone where the event is on that other day. Monday 9:00 in Tokyo is Sunday evening in New York, and its rule says MO.
 */
function isOfAnotherZone(rule: Rule, startDay: number): boolean {
  const names = (day: number) => daysOf(rule, periodOf(rule, day)).includes(day);
  return !names(startDay) && (names(startDay - 1) || names(startDay + 1));
}

/**
 * When an event that repeats starts, for each time from the day `range` begins to the moment it ends; undefined when
 * its rule can't be read, or is of another time zone. The first occurrence counts, whether or not the rule names its day. A date that doesn't
 * exist, 31 April or 29 February in most years, is skipped, as RFC 5545 has it.
 */
export function repeatDates(text: string, start: Date, allDay: boolean, range: Range): Date[] | undefined {
  const startDay = dayOf(start);
  const rule = parseRule(text, startDay);
  // An all-day event is on the same day in every zone.
  if (!rule || (!allDay && isOfAnotherZone(rule, startDay))) return;
  const timeOfDay = wallClock(start) - startDay * DAY_MS;
  const [fromDay, toDay] = [dayOf(range.from), dayOf(range.to)];
  const dates: Date[] = [];
  /** Takes the next day of the series, and says whether there can be more. */
  const take = (day: number): boolean => {
    const at = day === startDay ? start : fromWallClock(day * DAY_MS + timeOfDay);
    if (at >= range.to || (day !== startDay && rule.isOver(day, at, allDay))) return false;
    if (day >= fromDay) dates.push(at);
    return true;
  };
  if (!take(startDay)) return dates;
  let count = 1;
  const first = periodOf(rule, startDay);
  // A rule with a COUNT has to be counted from its first date. Any other can begin at the range.
  const passed = rule.count === undefined ? Math.floor((periodOf(rule, fromDay) - first) / rule.interval) : 0;
  for (let i = Math.max(0, passed); ; i++) {
    const period = first + i * rule.interval;
    if (spansOf(rule, period).every(([begin]) => begin > toDay)) return dates;
    for (const day of daysOf(rule, period)) {
      if (day <= startDay) continue;
      if (rule.count !== undefined && ++count > rule.count) return dates;
      if (!take(day)) return dates;
    }
  }
}

/** The midnight after an all-day event's last day. Calendar gives that, or the last second of the day. */
export function allDayEnd({ start, end }: Pick<CalendarEvent, 'start' | 'end'>): Date {
  const lastDay = Math.max(dayOf(start), dayOf(new Date(end.getTime() - 1)));
  return fromWallClock((lastDay + 1) * DAY_MS);
}

const firstOccurrence = (event: CalendarEvent): Occurrence => ({
  uid: event.uid,
  calendar: event.calendar,
  writable: event.writable,
  ...(event.guests && { guests: event.guests }),
  ...(event.mark && { mark: event.mark }),
  title: event.title,
  place: event.place,
  allDay: event.allDay,
  start: event.start,
  end: event.allDay ? allDayEnd(event) : event.end,
});

/** The occurrence of a series that starts at `start`: as long as the first, on the clock. */
function occurrenceAt(first: Occurrence, start: Date): Occurrence {
  return { ...first, start, end: fromWallClock(wallClock(start) + lengthOf(first)), date: dayName(start) };
}

const lengthOf = ({ start, end }: Occurrence): number => wallClock(end) - wallClock(start);

const isIn = (range: Range, { start, end }: Occurrence): boolean =>
  start < range.to && (end > range.from || start >= range.from);

const HOUR_MS = 3_600_000;

/**
 * Whether one of the excluded dates is `start`. Calendar gives those of an all-day event, and of one without a time
 * zone, with the clock they are meant to read in UTC: 25 December is midnight UTC, the evening before in New York. Any
 * other can be an hour from `start`, for a series of a time zone that changes its clocks in another week.
 */
const isExcluded = ({ excluded, allDay }: CalendarEvent, start: Date): boolean =>
  excluded.some((date) => {
    const apart = Math.abs(date.getTime() - start.getTime());
    return date.getTime() === wallClock(start) || apart <= (allDay ? 0 : HOUR_MS);
  });

/** How far from its date an occurrence is looked for as moved. The read has to reach this far too. */
export const MOVED_WITHIN_DAYS = 7;

/** `range` and the days around it, in which a moved occurrence can stand or have stood. */
export const withMargin = (range: Range): Range => ({
  from: fromWallClock(wallClock(range.from) - MOVED_WITHIN_DAYS * DAY_MS),
  to: fromWallClock(wallClock(range.to) + MOVED_WITHIN_DAYS * DAY_MS),
});

/** An event that repeats, with its dates in and around the range, the deleted ones among them. */
interface Series {
  event: CalendarEvent;
  first: Occurrence;
  dates: Date[];
  isReadable: boolean;
}

function seriesOf(event: CalendarEvent, range: Range): Series {
  const first = firstOccurrence(event);
  // The margin of the single events and theirs again, so that the date nearest to each of them is among the dates.
  const reach = withMargin(withMargin({ from: fromWallClock(wallClock(range.from) - lengthOf(first)), to: range.to }));
  const dates = repeatDates(event.rule, event.start, event.allDay, reach);
  // The first occurrence is known without the rule.
  return { event, first, dates: dates ?? [event.start], isReadable: dates !== undefined };
}

/** The date of a series that a single event may have been. */
interface Change {
  series: Series;
  date: Date;
  single: CalendarEvent;
  isSure: boolean;
}

/**
 * Which date of which series the event `single` was, before it was changed; undefined when it seems an event of its own.
 *
 * Calendar saves a changed occurrence as a separate event, and AppleScript says neither that it is one nor whose date
 * it took. A date that is left out by mistake is a meeting missed, and one listed twice is only a nuisance, so it is
 * sure in two cases alone. The event has the uid of the series, and then it was the date nearest to it. Or it has the
 * calendar, the title and the start of a date, so that its time stays taken whichever of the two is real.
 *
 * On macOS 27 a changed occurrence seems to have a uid of its own, so most that were moved are not sure. One with the
 * calendar, the title and the length of the series may be one, and its date is listed too, with a note (movedLine).
 * None is looked for further than MOVED_WITHIN_DAYS away.
 */
function changeOf(single: CalendarEvent, all: Series[]): Change | undefined {
  const isSameUid = ({ event }: Series) => single.uid !== '' && event.uid === single.uid;
  const isSameTitle = ({ event }: Series) => single.title !== '' && event.title === single.title;
  const distance = (date: Date) => Math.abs(wallClock(date) - wallClock(single.start));
  const near = all
    .filter((series) => series.event.calendarId === single.calendarId && (isSameUid(series) || isSameTitle(series)))
    .flatMap((series) => series.dates.map((date) => ({ series, date })))
    .filter(({ date }) => distance(date) <= MOVED_WITHIN_DAYS * DAY_MS)
    .sort((a, b) => distance(a.date) - distance(b.date));
  const sure =
    near.find(({ series }) => isSameUid(series)) ?? near.find(({ date }) => date.getTime() === single.start.getTime());
  const found = sure ?? near.find(({ series }) => lengthOf(series.first) === lengthOf(firstOccurrence(single)));
  // Next to a date that was deleted, nothing is left to explain.
  if (!found || isExcluded(found.series.event, found.date)) return;
  return { ...found, single, isSure: sure !== undefined };
}

/** The single event as it is listed: one that is sure to be a date of the series goes by the name of that date. */
function changedOccurrence({ series, date, single, isSure }: Change): Occurrence {
  const event = firstOccurrence(single);
  if (!isSure) return event;
  const { uid } = series.event;
  return { ...event, uid, date: dayName(date), ...(event.uid !== uid && { ownUid: event.uid }) };
}

/** What a series comes to in the range, less the dates that were deleted and those that are sure to have changed. */
function seriesIn(series: Series, changes: Change[], range: Range): Pick<Agenda, 'events' | 'moved'> {
  const { event, first, dates } = series;
  const own = changes.filter((change) => change.series === series);
  const isChanged = (date: Date) => own.some((change) => change.isSure && change.date.getTime() === date.getTime());
  const isHere = (date: Date) => !isExcluded(event, date) && isIn(range, occurrenceAt(first, date));
  return {
    events: dates.filter((date) => isHere(date) && !isChanged(date)).map((date) => occurrenceAt(first, date)),
    moved: own
      .filter(({ date, isSure }) => isHere(date) && (isSure || !isChanged(date)))
      // One whose length or place alone changed is listed as it is now, and there is nothing to say about it.
      .filter(({ date, single }) => date.getTime() !== single.start.getTime())
      .map((change) => ({
        from: occurrenceAt(first, change.date),
        to: changedOccurrence(change),
        isSure: change.isSure,
      })),
  };
}

/** By day, an all-day event before the others of its day, then by time and title. */
function inOrder(a: Occurrence, b: Occurrence): number {
  const byDay = dayOf(a.start) - dayOf(b.start);
  const byKind = Number(b.allDay) - Number(a.allDay);
  return byDay || byKind || a.start.getTime() - b.start.getTime() || a.title.localeCompare(b.title);
}

/**
 * What takes place in `range`. `events` has every event that repeats, and those that don't from withMargin's days
 * around the range, so that an occurrence moved out of it is known too.
 */
export function agendaOf(events: CalendarEvent[], range: Range): Agenda {
  const singles = events.filter((event) => !event.rule);
  const series = events.filter((event) => event.rule).map((event) => seriesOf(event, range));
  const changes = singles.flatMap((single) => changeOf(single, series) ?? []);
  const repeated = series.map((each) => seriesIn(each, changes, range));
  const changed = new Map(changes.map((change) => [change.single, changedOccurrence(change)]));
  const once = singles
    .map((single) => changed.get(single) ?? firstOccurrence(single))
    .filter((event) => isIn(range, event));
  const unreadable = series.filter(({ isReadable, event }) => !isReadable && event.start < range.to);
  return {
    events: [...once, ...repeated.flatMap((found) => found.events)].sort(inOrder),
    moved: repeated.flatMap((found) => found.moved),
    unreadable: [...new Map(unreadable.map(({ first }) => [first.title, first])).values()],
  };
}

const DAY_FORMAT: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' };
const TIME_FORMAT: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };

const dayText = (d: Date, withYear: boolean): string =>
  d.toLocaleDateString(undefined, withYear ? { ...DAY_FORMAT, year: 'numeric' } : DAY_FORMAT);
const momentText = (d: Date, withYear: boolean): string =>
  `${dayText(d, withYear)}, ${d.toLocaleTimeString(undefined, TIME_FORMAT)}`;

/** A day with its year, "Thu, Dec 31, 2026", so that a date a year off shows. */
export const fullDay = (d: Date): string => dayText(d, true);

/** When it takes place: "Thu, Dec 31, 9:00 AM to 10:00 AM", or "Thu, Dec 31 to Sat, Jan 2, all day". */
export function timesText(
  { allDay, start, end }: Pick<Occurrence, 'allDay' | 'start' | 'end'>,
  withYear = false,
): string {
  if (allDay) {
    const lastDay = fromWallClock((dayOf(end) - 1) * DAY_MS);
    const until = dayOf(lastDay) > dayOf(start) ? ` to ${dayText(lastDay, withYear)}` : '';
    return `${dayText(start, withYear)}${until}, all day`;
  }
  const from = momentText(start, withYear);
  if (end <= start) return from;
  const isSameDay = dayOf(start) === dayOf(end);
  return `${from} to ${isSameDay ? end.toLocaleTimeString(undefined, TIME_FORMAT) : momentText(end, withYear)}`;
}

/** The most of a title or a place that is shown. A place can be a whole invitation to a video call. */
const SHOWN_CHARS = 160;

/** What someone wrote in an event, on one line. */
function shown(text: string): string {
  const line = plainLine(text);
  return line.length > SHOWN_CHARS ? `${headText(line, SHOWN_CHARS)}…` : line;
}

/** An event's title as it is shown. */
export const titleText = (title: string): string => shown(title) || '(no title)';

/** An event for the model: "Thu, Dec 31, 9:00 AM to 10:00 AM: Dentist (1 Main St)". */
export function eventLine(event: Occurrence): string {
  const place = shown(event.place);
  return `${timesText(event)}: ${titleText(event.title)}${place ? ` (${place})` : ''}`;
}

/** What is said of a date that was moved, or may have been: changeOf can't know. */
export function movedLine({ from, to, isSure }: Moved): string {
  const startText = ({ allDay, start }: Occurrence) => (allDay ? dayText(start, false) : momentText(start, false));
  const date = `"${titleText(from.title)}" on ${startText(from)}`;
  return isSure
    ? `${date} is taken as moved to ${startText(to)}, so only the new time is listed.`
    : `${date} may have been moved to ${startText(to)}. The Calendar app shows which.`;
}
