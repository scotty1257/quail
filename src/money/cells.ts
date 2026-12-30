import { type CsvMapping, MAX_CENTS, STATEMENT_TEXT_CHARS } from './types';

/** Reading one amount or one date of a statement. Whatever can't be read for certain is undefined, never a guess. */

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

/** Whether it is the three-letter code of a currency, in capitals. */
export const isCurrency = (code: string): boolean => CURRENCIES.has(code);

/** The currency sign in `text`. */
export const signIn = (text: string): string | undefined => text.match(/\p{Sc}/u)?.[0];

/** The currency whose code is in `text`. */
export const currencyIn = (text: string): string | undefined =>
  text.match(/\b[A-Z]{3}\b/g)?.find((word) => CURRENCIES.has(word));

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

/** Whether quail can't keep the amount: added up, amounts past this would no longer be exact. */
export const isTooLarge = (cents: number): boolean => Math.abs(cents) > MAX_CENTS;

/** Why a row with such an amount is left out. */
export const TOO_LARGE = 'Its amount is more than quail can keep.';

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

/** How well a cell tells the orders apart: by how many ways they read it, and then by how many give a date. */
function tellingOf(cell: string): number {
  const readings = new Set((['dmy', 'mdy', 'ymd'] as const).map((order) => parseDate(cell, order)));
  return readings.size * 4 + [...readings].filter(Boolean).length;
}

/**
 * The cell whose date differs most by the order, the first of them, to ask about the order with: 05/05/2026 reads the
 * same day first and month first. Undefined when no date depends on it.
 */
export function tellingDate(cells: readonly string[]): string | undefined {
  let best: { cell: string; telling: number } | undefined;
  for (const cell of cells) {
    if (yearDigits(cell) === undefined) continue;
    const telling = tellingOf(cell);
    if (!best || telling > best.telling) best = { cell, telling };
  }
  return best?.cell;
}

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

/** Whether the cell says nothing: `-` and `n/a` are ways to leave it empty. */
export const isBlank = (cell: string): boolean => !/[\p{L}\p{N}\p{Sc}]/u.test(cell) || /^n\/a$/i.test(cell.trim());

/** A number with at most a word of three letters on either side, once currency codes and `US$` are gone. */
const MARKED_NUMBER = /^(?=.*\d)[-−+(]?(\p{L}{0,3})[-−+\d.,'’\s]+[)]?\s?(\p{L}{0,3})[-−)]?$/u;

/**
 * Whether the cell is a number and no more, be it one that `parseCents` doesn't read: `US$0.50`, `1.50 DR` and `0.5012`
 * are. A date isn't, nor is a day such as `24 Apr`.
 */
export function isNumber(cell: string): boolean {
  if (isDate(cell)) return false;
  const [match, before = '', after = ''] =
    MARKED_NUMBER.exec(withoutCurrency(cell.replace(/(?<!\p{L})\p{L}{1,2}(?=\p{Sc})/gu, '')).trim()) ?? [];
  return match !== undefined && !monthOf(before) && !monthOf(after);
}

/** Whether the cell is text that a person would write, and not a number, a date or a dash. */
export const isText = (cell: string): boolean =>
  /\p{L}/u.test(cell) && !isBlank(cell) && !isDate(cell) && !isNumber(cell);

/** What a balance line starts with, whatever comes after it. */
const BALANCE_START =
  /^(?:(?:opening|closing|beginning|ending|starting|previous) bal(?:ance)?|bal(?:ance)? (?:(?:brought|carried) (?:forward|down|fwd)|[bc]\/(?:f|d|fwd)))\b/i;

/** What names a balance; `b/f` is short for brought forward. */
const BALANCE_NAME = /\b(?:bal(?:ance)?|(?:brought|carried) (?:forward|down|fwd)|[bc]\/(?:f|d|fwd))\b/i;

/** The words that only say which balance it is, and of when. */
const BALANCE_WORDS = new Set(
  (
    'balance bal your the account statement ledger available current opening closing beginning ending starting ' +
    'previous last next final total brought carried forward fwd down as of at on from to for page'
  ).split(' '),
);

const isBalanceWord = (word: string) =>
  BALANCE_WORDS.has(word.toLowerCase()) || monthOf(word) > 0 || CURRENCIES.has(word.toUpperCase());

/** The words of a text without the letters of `b/f`, `30th`, `94.00 CR` and `US$`. */
const plainWords = (text: string) =>
  text
    .replace(/\b[bc]\/(?:f|d|fwd)\b/gi, ' ')
    .replace(/(\d) ?(?:st|nd|rd|th|cr|dr)\b/gi, '$1 ')
    .replace(/(?<!\p{L})\p{L}{1,2}(?=\p{Sc})/gu, ' ')
    .match(/\p{L}+/gu) ?? [];

/**
 * Whether the text names a balance between the transactions, which is no money in or out: it starts as such a line
 * does, or it names a balance and has no word that is about anything else. NEW BALANCE is a shop, and a balance
 * transfer moves money.
 */
export const isBalance = (text: string): boolean =>
  BALANCE_START.test(text) || (BALANCE_NAME.test(text) && plainWords(text).every(isBalanceWord));

export const BALANCE_ROW = 'It is a balance, not a transaction.';

/** The text as it is kept: at most STATEMENT_TEXT_CHARS characters, none of them cut in two. */
export function cutText(text: string): string {
  if (text.length <= STATEMENT_TEXT_CHARS) return text;
  // A character is at most two units of a string.
  const characters = [...text.slice(0, 2 * STATEMENT_TEXT_CHARS)];
  return characters.slice(0, STATEMENT_TEXT_CHARS).join('').trimEnd();
}
