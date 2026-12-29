import type { CsvMapping } from './types';

/** Reading one amount or one date of a statement. Whatever can't be read for certain is undefined, never a guess. */

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

/** The signs that stand for one currency. `$` and `¥` are shared, so they only rule others out. */
const SIGNS: Record<string, string> = { '£': 'GBP', '€': 'EUR', '₹': 'INR' };

/** The currency sign in `text`. */
export const signIn = (text: string): string | undefined => text.match(/\p{Sc}/u)?.[0];

/** The currency that `text` names for certain, by its code or its sign. */
export function currencyIn(text: string): string | undefined {
  const code = text.match(/\b[A-Z]{3}\b/g)?.find((word) => CURRENCIES.has(word));
  return code ?? SIGNS[signIn(text) ?? ''];
}

/** Whether amounts in `currency` can carry the sign: `$` fits USD and CAD, but not GBP. */
export function signFits(sign: string, currency: string): boolean {
  const format = new Intl.NumberFormat('en', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' });
  return format.formatToParts(0).some((part) => part.type === 'currency' && part.value.includes(sign));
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

/** The marks the amounts of a file use for decimals: none when they hold no mark, two when they contradict. */
export function decimalsIn(cells: string[]): Set<'.' | ','> {
  const found = cells.flatMap((cell) => decimalOfCell(cell) ?? []);
  const sure = found.filter((d) => d.sure);
  return new Set((sure.length ? sure : found).map((d) => d.mark));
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
 * its four-digit year or names its month reads the same whatever the order.
 */
export function parseDate(cell: string, order: CsvMapping['dateOrder']): string | undefined {
  const text = withoutTime(cell);
  let m = /^(\d{4})([-/.]?)(\d{1,2})\2(\d{1,2})$/.exec(text);
  if (m) return m[2] || text.length === 8 ? calendarDay(Number(m[1]), Number(m[3]), Number(m[4])) : undefined;
  if ((m = /^(\d{1,2})[-\s/.]?(\p{L}+)[-\s/.,]*(\d{4}|\d\d)$/u.exec(text)))
    return calendarDay(fullYear(m[3]!), monthOf(m[2]!), Number(m[1]));
  if ((m = /^(\p{L}+)[-\s/.]*(\d{1,2})[-\s/,]+(\d{4}|\d\d)$/u.exec(text)))
    return calendarDay(fullYear(m[3]!), monthOf(m[1]!), Number(m[2]));
  if (!(m = NUMERIC_DATE.exec(text))) return undefined;
  if (order === 'ymd') {
    if (m[1]!.length !== 2 || m[4]!.length !== 2) return undefined;
    return calendarDay(fullYear(m[1]!), Number(m[3]), Number(m[4]));
  }
  const [day, month] = order === 'dmy' ? [m[1], m[3]] : [m[3], m[1]];
  return calendarDay(fullYear(m[4]!), Number(month), Number(day));
}

const YEAR_FIRST = /^\d{4}([-/.])\d{1,2}\1\d{1,2}$/;

/** Whether the cell is written as a date, be it an impossible one. */
export const isDate = (cell: string): boolean =>
  NUMERIC_DATE.test(withoutTime(cell)) || YEAR_FIRST.test(withoutTime(cell)) || parseDate(cell, 'ymd') !== undefined;

type DateOrder = CsvMapping['dateOrder'];

/** How many digits the year has, 2 or 4, in a date like 03/04/26 that depends on the order; undefined for others. */
export const yearDigits = (cell: string): number | undefined => NUMERIC_DATE.exec(withoutTime(cell))?.[4]?.length;

/** The orders in which every date of a file is a real one, be it 0, 1 or more; undefined when no date depends on it. */
export function dateOrdersIn(cells: string[]): Set<DateOrder> | undefined {
  let orders: DateOrder[] | undefined;
  for (const cell of cells) {
    if (!NUMERIC_DATE.test(withoutTime(cell))) continue;
    const fits = (order: DateOrder) => parseDate(cell, order) !== undefined;
    // One that is real in no order is a mistake of its own, and says nothing about the others.
    if ((['dmy', 'mdy', 'ymd'] as const).some(fits)) orders = (orders ?? ['dmy', 'mdy', 'ymd']).filter(fits);
  }
  return orders && new Set(orders);
}

/**
 * The order the dates of a file are written in; undefined when they leave it open. Two-digit years never settle it as
 * year-first: before 2032 such a file reads day-first as well, so only a mistyped date can seem to.
 */
export function dateOrderOf(cells: string[]): DateOrder | undefined {
  const orders = dateOrdersIn(cells);
  if (!orders) return 'ymd';
  const [only] = orders;
  return orders.size === 1 && only !== 'ymd' ? only : undefined;
}

const MONTH = '(?:jan|feb|mar|apr|may|june?|july?|aug|sept?|oct|nov|dec)[a-z]*';
const DAY = `(?:\\d{1,2} ${MONTH}(?: \\d{2,4})?|${MONTH} \\d{1,2}(?:,? \\d{4})?|\\d{1,4}[-/.]\\d{1,2}(?:[-/.]\\d{1,4})?)`;
const WHICH =
  '(?:(?:opening|closing|beginning|ending|starting|previous|final|statement|available|current|ledger|account) )*';
const CARRIED = '(?:(?:brought|carried) (?:forward|down|fwd)|forward|[bc]/(?:f|d|fwd))';

/** A whole description that states a balance, with the day or the amount it may add: `Closing balance 30 Apr`. */
const BALANCE = new RegExp(
  `^(?:${WHICH}bal(?:ance)?(?: ${CARRIED})?|(?:brought|carried) (?:forward|down)|[bc]/(?:f|d|fwd))` +
    `(?: (?:as (?:of|at|on) |on |at )?${DAY})?(?: \\p{Sc}?[\\d.,]+[.,]\\d\\d)?$`,
  'iu',
);

/**
 * Whether the text names a balance between the transactions, which is no money in or out. The whole of it has to: NEW
 * BALANCE is a shop, and a balance transfer moves money.
 */
export const isBalance = (text: string): boolean => BALANCE.test(text);

export const BALANCE_ROW = 'It is a balance, not a transaction.';
