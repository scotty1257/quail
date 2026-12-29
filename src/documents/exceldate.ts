/**
 * Dates in a workbook. A cell holds a date as a number of days, and only the cell's number format says that it is one.
 */

/** What a number format shows of a date. `elapsed` is a length of time (`[h]:mm`), which may pass 24 hours. */
export type DateFormat = 'date' | 'time' | 'datetime' | 'elapsed';

const DAY_SECONDS = 86_400;
/** 9999-12-31, the last day Excel has, in the 1900 system and in the 1904 one. */
const LAST_DAY = { from1900: 2_958_465, from1904: 2_957_003 };

const two = (n: number) => String(n).padStart(2, '0');

/** `HH:MM`, with the seconds when there are any. */
function clock(seconds: number): string {
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
  return `${two(h)}:${two(m)}${s ? `:${two(s)}` : ''}`;
}

/**
 * Day `day` as YYYY-MM-DD. In the 1900 system day 1 is 1900-01-01, and day 60 is 1900-02-29, which never was: Excel
 * keeps the mistake of the program it had to be compatible with, so every later day is one further than it should be.
 * In the 1904 system day 0 is 1904-01-01. Undefined for a day before the first.
 */
function calendarDay(day: number, is1904: boolean): string | undefined {
  if (day < (is1904 ? 0 : 1) || day > (is1904 ? LAST_DAY.from1904 : LAST_DAY.from1900)) return undefined;
  if (!is1904 && day === 60) return '1900-02-29';
  const dayZero = is1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, day > 60 ? 30 : 31);
  return new Date(dayZero + day * DAY_SECONDS * 1000).toISOString().slice(0, 10);
}

/** The number in a cell as the date or time that `format` shows, or undefined when it can't be one. */
export function dateText(stored: number, format: DateFormat, is1904: boolean): string | undefined {
  if (!(stored >= 0 && stored < LAST_DAY.from1900 + 1)) return undefined;
  // Excel goes by 15 digits. What a sum leaves behind them must not make 45000 the moment before it.
  const serial = Number(stored.toPrecision(15));
  if (format === 'elapsed') return clock(Math.round(serial * DAY_SECONDS));
  const seconds = Math.round(serial * DAY_SECONDS);
  // A moment before midnight is still in its day. Only beside a time can both go on to the next one.
  const day = format === 'datetime' ? Math.floor(seconds / DAY_SECONDS) : Math.floor(serial);
  const time = clock(Math.min(seconds - day * DAY_SECONDS, DAY_SECONDS - 1));
  // Less than a day is a time, whatever the format: the 1900 system has no day 0.
  if (format === 'time' || (!is1904 && day === 0 && seconds > 0)) return time;
  const date = calendarDay(day, is1904);
  if (date === undefined) return undefined;
  return format === 'date' ? date : `${date} ${time}`;
}
