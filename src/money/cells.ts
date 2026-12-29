import type { CsvMapping } from './types';

/** Reading one amount or one date of a statement. Whatever can't be read for certain is undefined, never a guess. */

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

/** The signs that stand for one currency only: `$` and `¥` don't. */
const SIGNS: Record<string, string> = { '£': 'GBP', '€': 'EUR', '₹': 'INR' };

/** The currency `text` names, by its code or its sign. */
export function currencyIn(text: string): string | undefined {
  const code = text.match(/\b[A-Z]{3}\b/g)?.find((word) => CURRENCIES.has(word));
  return code ?? SIGNS[text.match(/[£€₹]/)?.[0] ?? ''];
}

/** `text` without currency codes and signs. */
export const withoutCurrency = (text: string): string =>
  text.replace(/\p{Sc}/gu, '').replace(/\b[A-Z]{3}\b/g, (word) => (CURRENCIES.has(word) ? '' : word));

/** Whole and decimal digits, with thousands in groups of three behind one and the same mark. */
const NUMBER = {
  '.': /^(\d{1,3}(?:([,'’\s])\d{3})(?:\2\d{3})*|\d*)(?:\.(\d+))?$/,
  ',': /^(\d{1,3}(?:([.'’\s])\d{3})(?:\2\d{3})*|\d*)(?:,(\d+))?$/,
};

/**
 * An amount in cents: `(12.50)`, `-12.50` and `12.50-` are negative, and a currency sign or code is passed over.
 * Undefined for anything else, for a fraction of a cent, and for more than a number holds exactly.
 */
export function parseCents(text: string, decimal: '.' | ','): number | undefined {
  let rest = withoutCurrency(text).trim();
  let negative = false;
  const signed = /^\((.*)\)$/.exec(rest) ?? /^[-−](.*)$/.exec(rest) ?? /^(.*)[-−]$/.exec(rest);
  if (signed) {
    negative = true;
    rest = signed[1]!.trim();
  } else if (rest.startsWith('+')) rest = rest.slice(1).trim();
  const [, whole = '', , fraction = ''] = NUMBER[decimal].exec(rest) ?? [];
  if (!(whole || fraction) || /[1-9]/.test(fraction.slice(2))) return undefined;
  const cents = Number(whole.replace(/\D/g, '')) * 100 + Number(fraction.slice(0, 2).padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) return undefined;
  return negative && cents !== 0 ? -cents : cents;
}

export const isAmount = (cell: string): boolean =>
  parseCents(cell, '.') !== undefined || parseCents(cell, ',') !== undefined;

/** Which mark one amount uses for decimals; `sure` is false for `1,234`, which only looks like thousands. */
function decimalOfCell(cell: string): { mark: '.' | ','; sure: boolean } | undefined {
  const [, before, mark, after] = /^(.*)([.,])(.*)$/.exec(cell.replace(/[^\d.,]/g, '')) ?? [];
  if (before === undefined || after === undefined) return undefined;
  const [own, other] = mark === '.' ? (['.', ','] as const) : ([',', '.'] as const);
  if (before.includes(other)) return { mark: own, sure: true };
  if (before.includes(own)) return { mark: other, sure: true };
  if (after.length !== 3 || /^0*$/.test(before)) return { mark: own, sure: true };
  return { mark: other, sure: false };
}

/** Which mark the amounts of a file use for decimals; undefined when they contradict each other. */
export function decimalOf(cells: string[]): '.' | ',' | undefined {
  const found = cells.flatMap((cell) => decimalOfCell(cell) ?? []);
  const sure = found.filter((d) => d.sure);
  const marks = new Set((sure.length ? sure : found).map((d) => d.mark));
  if (marks.size > 1) return undefined;
  return [...marks][0] ?? '.';
}

/** `YYYY-MM-DD`, or undefined for a day the calendar doesn't have. */
export function calendarDay(year: number, month: number, day: number): string | undefined {
  // In UTC throughout, so no time zone can move it.
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return date.toISOString().slice(0, 10);
}

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

const monthOf = (name: string) =>
  name.length < 3 ? 0 : MONTHS.findIndex((month) => month.startsWith(name.toLowerCase())) + 1;

const fullYear = (year: string) => Number(year) + (year.length === 2 ? 2000 : 0);

const NUMERIC_DATE = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d\d)$/;

const withoutTime = (cell: string) => cell.trim().replace(/[T\s]+\d{1,2}:\d\d.*$/, '');

/**
 * The date of a cell; a time after it is ignored. `order` matters only to a date like 03/04/2026: one that starts with
 * its year or names its month reads the same whatever the order.
 */
export function parseDate(cell: string, order: CsvMapping['dateOrder']): string | undefined {
  const text = withoutTime(cell);
  let m = /^(\d{4})([-/.]?)(\d{1,2})\2(\d{1,2})$/.exec(text);
  if (m) return m[2] || text.length === 8 ? calendarDay(Number(m[1]), Number(m[3]), Number(m[4])) : undefined;
  if ((m = /^(\d{1,2})[-\s/.]?(\p{L}+)[-\s/.,]*(\d{4}|\d\d)$/u.exec(text)))
    return calendarDay(fullYear(m[3]!), monthOf(m[2]!), Number(m[1]));
  if ((m = /^(\p{L}+)[-\s/.]*(\d{1,2})[-\s/,]+(\d{4}|\d\d)$/u.exec(text)))
    return calendarDay(fullYear(m[3]!), monthOf(m[1]!), Number(m[2]));
  if (order === 'ymd' || !(m = NUMERIC_DATE.exec(text))) return undefined;
  const [day, month] = order === 'dmy' ? [m[1], m[3]] : [m[3], m[1]];
  return calendarDay(fullYear(m[4]!), Number(month), Number(day));
}

const YEAR_FIRST = /^\d{4}([-/.])\d{1,2}\1\d{1,2}$/;

/** Whether the cell is written as a date, be it an impossible one. */
export const isDate = (cell: string): boolean =>
  NUMERIC_DATE.test(withoutTime(cell)) || YEAR_FIRST.test(withoutTime(cell)) || parseDate(cell, 'ymd') !== undefined;

/** The order the dates of a file are written in; undefined when they leave it open or contradict each other. */
export function dateOrderOf(cells: string[]): CsvMapping['dateOrder'] | undefined {
  let open = false;
  const settled = new Set<'dmy' | 'mdy'>();
  for (const cell of cells) {
    if (!NUMERIC_DATE.test(withoutTime(cell))) continue;
    const dayFirst = parseDate(cell, 'dmy') !== undefined;
    const monthFirst = parseDate(cell, 'mdy') !== undefined;
    if (dayFirst && monthFirst) open = true;
    else if (dayFirst) settled.add('dmy');
    else if (monthFirst) settled.add('mdy');
  }
  if (settled.size === 1) return [...settled][0];
  return open || settled.size ? undefined : 'ymd';
}
