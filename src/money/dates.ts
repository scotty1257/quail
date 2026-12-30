/**
 * Sums on `YYYY-MM-DD` days and `YYYY-MM` months. Days are counted in UTC, so neither a time zone nor a clock change
 * can move one; only localDay reads the clock's zone. This module imports nothing, so the browser page can use it too.
 */

const DAY_MS = 86_400_000;

/** The day it is on this machine at a moment in ms. */
export function localDay(at: number): string {
  const date = new Date(at);
  return dayOf(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS);
}

/** The day as a number that goes up by one a day. */
export const dayNumber = (on: string): number =>
  Date.UTC(Number(on.slice(0, 4)), Number(on.slice(5, 7)) - 1, Number(on.slice(8, 10))) / DAY_MS;

/** The day that dayNumber gave `n` for. */
export const dayOf = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10);

/** Whether the text is a day the calendar has, from 1900 on. */
export const isDay = (text: string): boolean =>
  /^(?:19|[2-9]\d)\d\d-\d\d-\d\d$/.test(text) && dayOf(dayNumber(text)) === text;

/** Whether the text is a month, from 1900 on. */
export const isMonth = (text: string): boolean => /^(?:19|[2-9]\d)\d\d-(?:0[1-9]|1[0-2])$/.test(text);

export const addDays = (on: string, days: number): string => dayOf(dayNumber(on) + days);

export const monthOf = (on: string): string => on.slice(0, 7);

export function addMonths(month: string, months: number): string {
  const count = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + months;
  return `${String(Math.floor(count / 12)).padStart(4, '0')}-${String((count % 12) + 1).padStart(2, '0')}`;
}

/** How many days the month has. */
export const daysIn = (month: string): number =>
  new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();

/** A day of a month, or the month's last one when it is shorter. */
export const dayIn = (month: string, day: number): string =>
  `${month}-${String(Math.min(day, daysIn(month))).padStart(2, '0')}`;

/** Which day of its month a day is, from 1. */
export const dayOfMonth = (on: string): number => Number(on.slice(8, 10));

/** Sorts what has a day, oldest first. */
export const byDay = (a: { on: string }, b: { on: string }): number => (a.on < b.on ? -1 : a.on > b.on ? 1 : 0);
