/**
 * Dates in a workbook. A cell holds a date as a number of days, and only the cell's number format says that it is one.
 */

/** What a number format shows of a date. `elapsed` is a length of time (`[h]:mm`), which may pass 24 hours. */
export type DateFormat = 'date' | 'time' | 'datetime' | 'elapsed';

/**
 * The formats every workbook has without writing them down, by their number. 27 to 36 and 50 to 58 are from the East
 * Asian versions of Excel. Some of those are times in one language and dates in another; dateText tells them apart.
 */
function builtinFormat(id: number): DateFormat | undefined {
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return 'date';
  if ((id >= 18 && id <= 21) || id === 45 || id === 47) return 'time';
  if (id === 22) return 'datetime';
  return id === 46 ? 'elapsed' : undefined;
}

/** The parts of a format code that are shown as they are or say no more than a colour, a language or a condition. */
const NOT_CODES = /"[^"]*"|\\.|_.|\*.|\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi;

/** What a format code (`dd/mm/yyyy;@`) shows of a date, or undefined when it shows a number or text. */
export function formatOfCode(code: string): DateFormat | undefined {
  const codes = code.replace(NOT_CODES, '').split(';')[0].toLowerCase();
  if (/^\s*general\s*$/.test(codes)) return undefined;
  if (/\[[hms]+\]/.test(codes)) return 'elapsed';
  const time = /[hs]/.test(codes);
  // An m beside hours or seconds is minutes: only with a day or a year is it a date too.
  const date = /[dy]/.test(codes) || (!time && codes.includes('m'));
  if (date) return time ? 'datetime' : 'date';
  return time ? 'time' : undefined;
}

/** What the number format `id` shows of a date; `code` is what the workbook says it is, if it says. */
export const dateFormat = (id: number, code: string | undefined): DateFormat | undefined =>
  code === undefined ? builtinFormat(id) : formatOfCode(code);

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
export function dateText(serial: number, format: DateFormat, is1904: boolean): string | undefined {
  if (!(serial >= 0 && serial <= LAST_DAY.from1900 + 1)) return undefined;
  const seconds = Math.round(serial * DAY_SECONDS);
  if (format === 'elapsed') return clock(seconds);
  const time = clock(seconds % DAY_SECONDS);
  // Less than a day is a time, whatever the format: the 1900 system has no day 0.
  if (format === 'time' || (!is1904 && seconds > 0 && seconds < DAY_SECONDS)) return time;
  const day = calendarDay(Math.floor(seconds / DAY_SECONDS), is1904);
  if (day === undefined) return undefined;
  return format === 'date' ? day : `${day} ${time}`;
}
