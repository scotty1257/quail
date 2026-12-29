import { countOf } from '../util/count';
import { nameInOneLine } from '../util/text';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** Written out here, since the names from toLocaleString() follow the language of the Mac. */
export const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const WHEN = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2})?)?$/;
const two = (n: number) => String(n).padStart(2, '0');

/**
 * "Thursday 31 December 2026, 14:00" for "2026-12-31 14:00", and without the time for a date alone. For what a card
 * shows: the digest covers it, so it must be the same text in the app, a terminal and the web server, whatever their
 * language and time zone are. toLocaleString() is not. Undefined for a time that does not exist.
 */
export function whenSaid(when: string): string | undefined {
  const m = WHEN.exec(when.trim());
  if (!m) return undefined;
  const [year, month, day, hour, minute] = [+m[1], +m[2], +m[3], +(m[4] ?? 0), +(m[5] ?? 0)];
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day || hour > 23 || minute > 59) return undefined;
  const date = `${DAYS[d.getUTCDay()]} ${day} ${MONTHS[month - 1]} ${year}`;
  return m[4] === undefined ? date : `${date}, ${two(hour)}:${two(minute)}`;
}

/** "45 minutes", "1 hour 30 minutes", "2 days". */
export function minutesSaid(minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) return countOf(minutes / 1440, 'day');
  const [h, m] = [Math.floor(minutes / 60), minutes % 60];
  return [h ? countOf(h, 'hour') : '', m || !h ? countOf(m, 'minute') : ''].filter(Boolean).join(' ');
}

/** How long a held effect waits: "10 minutes", "90 seconds". */
export const waitSaid = (ms: number): string =>
  ms % 60_000 === 0 ? minutesSaid(ms / 60_000) : countOf(Math.round(ms / 1000), 'second');

/**
 * "14:32" for a time of today, "14:32 on 27 December" for another day, by this Mac's clock. For what is said now, and
 * never for a card, which has to read the same everywhere (whenSaid).
 */
export function clockSaid(at: number, now: number): string {
  const [then, today] = [new Date(at), new Date(now)];
  const time = `${two(then.getHours())}:${two(then.getMinutes())}`;
  return then.toDateString() === today.toDateString()
    ? time
    : `${time} on ${then.getDate()} ${MONTHS[then.getMonth()]}`;
}

/** The time left on a held effect, for the page's clock: "9:42", "0:07". Never below 0:00. */
export function leftSaid(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/**
 * What comes of an act that has no end yet, also when it was stopped halfway. The keeper looks after it while it works.
 * With the assistant off or paused only an engine does, from five minutes after its start until none is left
 * (settleOnceStarted in src/engine/assistant.ts), so it stays as it is until the app is opened again.
 */
export const LOOKS_LATER =
  "Quail checks by itself how this ended, some minutes after the longest this can take, and asks you if it can't tell. While the assistant is off or paused, it does that only once you have opened the Quail app again.";

/**
 * Whether a name has something in it that nobody sees, or that turns or breaks its line: it can't be shown as it is. What
 * joins an emoji or a word, and the narrow space macOS puts in a screenshot's name, are no such things.
 */
export const hasHidden = (name: string): boolean => nameInOneLine(name) !== name;
