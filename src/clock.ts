/**
 * The date and time as quail shows them to the model. They live here, below the tools, so the prompt builder, the
 * start-of-day briefing and the `now` tool share one format without importing a tool module. Each takes `now` so a
 * test can pin the time.
 */

import { isTimeZone } from './interaction/card';
import { minutesAhead } from './interaction/cardwords';

const DATE: Intl.DateTimeFormatOptions = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' };
const TIME: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };

/** The date alone: stable for a whole day, so it can sit in a cacheable system prompt. */
export function todayString(now = new Date()): string {
  return now.toLocaleDateString(undefined, DATE);
}

/** The date, the time to the minute and the time zone, for the per-message `<context>` block. */
export function nowString(now = new Date()): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `${todayString(now)}, ${now.toLocaleTimeString(undefined, TIME)} (${tz})`;
}

/** The user's own time zone. Node calls it `Etc/Unknown` when TZ is empty, which no clock can be read in: then UTC. */
export function userTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isTimeZone(zone) ? zone : 'UTC';
}

/** The time of day in `timeZone`, "9:41 AM". */
export function timeOfDayIn(timeZone: string, now = new Date()): string {
  return now.toLocaleTimeString(undefined, { ...TIME, timeZone });
}

/** The date, the time and the zone as nowString writes them, read in another time zone. */
export function timeIn(timeZone: string, now = new Date()): string {
  return `${now.toLocaleDateString(undefined, { ...DATE, timeZone })}, ${timeOfDayIn(timeZone, now)} (${timeZone})`;
}

/** How many hours a clock in `timeZone` is ahead of the user's at `now`, 5.5 for a half-hour zone; behind is negative. */
export function hoursAhead(timeZone: string, now = new Date()): number {
  return minutesAhead(now.getTime(), timeZone, userTimeZone()) / 60;
}
