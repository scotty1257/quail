import type { MethodResult } from '../../src/engine/protocol/results';
import { UPLOAD_LIMITS } from '../../src/engine/protocol/version';
import { isBalance, isDate, parseCents, parseDate, tellingDate, yearDigits } from '../../src/money/cells';
import { csvStart } from '../../src/money/csv';
import { addMonths, dayIn, monthOf } from '../../src/money/dates';
import { type CountsAs, countingIn, UNCATEGORISED } from '../../src/money/figures';
import type { Account, CsvMapping, Read, StatementRow, Transaction } from '../../src/money/types';
import type { MethodParams } from './connection';
import { dayLong, money, shownName } from './money';

/**
 * What the Money page does with a bank's file before the engine has it, and what it says of the engine's answer:
 * decoding, the parts it is sent in, the questions about its dates and columns, and the CSV file of an export. A test
 * calls these without rendering the page (views/MoneyImport.tsx, views/MoneyTransactions.tsx).
 */

export type PreviewReply = MethodResult<'money.preview'>;
export type TransactionParams = MethodParams<'money.transactions'>;
export type Question = Extract<Read, { kind: 'ask' }>;
export type DateOrder = CsvMapping['dateOrder'];

// ── the file on its way in ──────────────────────────────────────────────────

/**
 * The text of a statement: UTF-16 when it starts with its byte order mark, as spreadsheets save it; else UTF-8, or
 * Windows-1252, which many banks still write, when it is no UTF-8.
 */
export function decodeStatement(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** A character's bytes on the wire: UTF-8, or six in JSON for a control character that isn't a tab or a line's end. */
function wireBytes(code: number): number {
  if (code < 0x20) return code === 9 || code === 10 || code === 13 ? 1 : 6;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return code < 0x10000 ? 3 : 4;
}

/** The text in parts that the engine takes, each at most UPLOAD_LIMITS.partBytes and none ending inside a character. */
export function uploadParts(text: string): string[] {
  const parts: string[] = [];
  let [start, bytes] = [0, 0];
  for (let at = 0; at < text.length; ) {
    const code = text.codePointAt(at) ?? 0;
    const size = wireBytes(code);
    if (bytes + size > UPLOAD_LIMITS.partBytes) {
      parts.push(text.slice(start, at));
      [start, bytes] = [at, 0];
    }
    bytes += size;
    at += code > 0xffff ? 2 : 1;
  }
  return [...parts, text.slice(start)];
}

export const TOO_LARGE_TEXT = `This file is too large. A statement can be at most ${UPLOAD_LIMITS.bytes / 1024 ** 2} MiB. Export a shorter period from your bank, then try again.`;

/** Why a file's text can't go to the engine, if anything: too much of it, or no text at all (a PDF, a spreadsheet). */
export function unreadable(text: string): string | undefined {
  if (text.length > UPLOAD_LIMITS.bytes || new TextEncoder().encode(text).byteLength > UPLOAD_LIMITS.bytes)
    return TOO_LARGE_TEXT;
  return text.includes('\0')
    ? 'This file isn’t a statement Quail can read. Export one from your bank as CSV, OFX or QFX.'
    : undefined;
}

// ── the questions ───────────────────────────────────────────────────────────

/** One way to read the file's dates: what comes first, and what that makes of a date in it. */
export interface OrderChoice {
  order: DateOrder;
  label: string;
  reading?: string;
}

const ORDERS: readonly { order: DateOrder; label: string }[] = [
  { order: 'dmy', label: 'The day' },
  { order: 'mdy', label: 'The month' },
  { order: 'ymd', label: 'The year' },
];

/**
 * The orders to choose from, each with a date of the file read that way: the one that they read most differently. The
 * year is offered only where a date can start with it.
 */
export function orderChoices(cells: readonly string[]): OrderChoice[] {
  const example = tellingDate(cells);
  const readingOf = (order: DateOrder): string | undefined => {
    if (example === undefined) return undefined;
    const on = parseDate(example, order);
    return on ? `${example} is ${dayLong(on)}` : `${example} would be no date`;
  };
  return ORDERS.filter(
    ({ order }) => order !== 'ymd' || example === undefined || parseDate(example, 'ymd') !== undefined,
  ).map((choice) => {
    const reading = readingOf(choice.order);
    return { ...choice, ...(reading && { reading }) };
  });
}

/** Whether these dates read differently by the order, or there is none to tell by. */
export const orderMatters = (cells: readonly string[]): boolean =>
  cells.some((cell) => yearDigits(cell) !== undefined) || !cells.some(isDate);

/** One way that the file can write purchases, and what that makes of a row in it. */
export interface SignChoice {
  flip: boolean;
  label: string;
  reading?: string;
}

/** Both ways, each with the first row of the sample that has an amount, once the columns say which that is. */
export function signChoices(
  sample: readonly string[][],
  columns: { amount?: number; description?: number; decimal?: '.' | ',' },
  currency: string | undefined,
): SignChoice[] {
  const { amount, description, decimal } = columns;
  const rows = sample.flatMap((cells) => {
    const about = (description !== undefined && cells[description]) || 'This row';
    const cents = amount === undefined || !decimal ? undefined : parseCents(cells[amount] ?? '', decimal);
    return cents && !isBalance(about) ? { about, cents } : [];
  });
  const row = rows[0];
  const readingOf = (flip: boolean): string | undefined =>
    row &&
    currency &&
    `${shownName(row.about)}: ${money(Math.abs(row.cents), currency)} ${row.cents < 0 !== flip ? 'out' : 'in'}`;
  return [
    { flip: false, label: 'With a minus' },
    { flip: true, label: 'As positive amounts' },
  ].map((choice) => {
    const reading = readingOf(choice.flip);
    return { ...choice, ...(reading && { reading }) };
  });
}

/** Whether how purchases are written is all that is left to ask about the columns, but for the order of the dates. */
export const asksOnlySign = ({ about, sign, guess }: Question): boolean =>
  about === 'columns' &&
  sign === true &&
  guess.date !== undefined &&
  guess.description !== undefined &&
  guess.decimal !== undefined &&
  guess.amount !== undefined;

/** The cells of one column in a question's sample. */
export const sampleColumn = ({ sample }: Pick<Question, 'sample'>, column: number | undefined): string[] =>
  column === undefined ? [] : sample.flatMap((cells) => cells[column] || []);

/** A column by its header, or by its place, from 1, when it has none. */
export const columnName = (header: readonly string[], column: number): string =>
  header[column] ? `“${header[column]}”` : `Column ${column + 1}`;

/** How much of a file is read to show its start: what csv.ts looks at to tell the delimiter, and some lines more. */
const HEADER_CHARS = 100_000;

/** The header of a CSV file, empty without one, and its first lines, as the engine finds them: to choose columns by. */
export function statementStart(text: string): Pick<Question, 'header' | 'sample'> {
  const start = text.length > HEADER_CHARS ? text.slice(0, text.lastIndexOf('\n', HEADER_CHARS) + 1) : text;
  try {
    return csvStart(start);
  } catch {
    return { header: [], sample: [] };
  }
}

// ── the preview ─────────────────────────────────────────────────────────────

const ORDER_WORDS: Record<DateOrder, string> = {
  dmy: 'with the day first',
  mdy: 'with the month first',
  ymd: 'with the year first',
};

/** How each column was read, as pairs of what it is and where it is. */
export function mappingLines(mapping: CsvMapping, header: readonly string[]): [string, string][] {
  const { amount } = mapping;
  const name = (column: number) => columnName(header, column);
  const amounts: [string, string][] =
    'column' in amount
      ? [
          [
            'Amount',
            `${name(amount.column)}, ${amount.flip ? 'with the signs turned round: the file writes purchases as positive' : 'with the signs as they are in the file'}`,
          ],
        ]
      : [
          ['Money out', name(amount.debit)],
          ['Money in', name(amount.credit)],
        ];
  return [
    ['Date', `${name(mapping.date)}, ${ORDER_WORDS[mapping.dateOrder]}`],
    ['Description', mapping.description.map(name).join(' and ')],
    ...amounts,
    ['Decimals', mapping.decimal === ',' ? 'After a comma' : 'After a point'],
  ];
}

/** What went out and what came in, with how many rows each. Amounts of zero are neither. */
export function rowTotals(rows: readonly StatementRow[]): Record<'in' | 'out', { cents: number; count: number }> {
  const totals = { out: { cents: 0, count: 0 }, in: { cents: 0, count: 0 } };
  for (const { cents } of rows) {
    if (cents === 0) continue;
    const way = totals[cents < 0 ? 'out' : 'in'];
    way.cents += Math.abs(cents);
    way.count += 1;
  }
  return totals;
}

/** How many transactions the file has, and how many lines were left out, with those the reply had no room for. */
export const previewCounts = ({ fresh, known, skipped, leftOut }: PreviewReply): { rows: number; skipped: number } => ({
  rows: fresh + known,
  skipped: skipped.length + (leftOut?.skipped ?? 0),
});

// ── transactions ────────────────────────────────────────────────────────────

/** Accepting suggestions, as the edits to ask for: one for each category, since an edit gives its rows one. */
export function acceptedEdits(rows: readonly Transaction[]): { category: string; ids: number[] }[] {
  const byCategory = new Map<string, number[]>();
  for (const { id, category, suggested } of rows)
    if (suggested && category) byCategory.set(category, [...(byCategory.get(category) ?? []), id]);
  return [...byCategory].map(([category, ids]) => ({ category, ids }));
}

/** What the Transactions tab looks for. */
export interface Search {
  words: string;
  accountId?: number;
  /** A category, or UNCATEGORISED for those without one. */
  category?: string;
  month?: string;
}

/** A search as `money.transactions` takes it. */
export function filterOf({ words, accountId, category, month }: Search): Omit<TransactionParams, 'before'> {
  const q = words.trim();
  return {
    ...(q && { q }),
    ...(accountId !== undefined && { accountId }),
    ...(category !== undefined && { category: category === UNCATEGORISED ? null : category }),
    ...(month !== undefined && { from: dayIn(month, 1), to: dayIn(month, 31) }),
  };
}

/** The months to choose from, newest first: from the first record to today's, and the one chosen wherever it is. */
export function monthChoices(knownFrom: string | undefined, today: string, chosen?: string): string[] {
  const months: string[] = [];
  const first = monthOf(knownFrom ?? today);
  for (let month = monthOf(today); month >= first; month = addMonths(month, -1)) months.push(month);
  return chosen === undefined || months.includes(chosen) ? months : [...months, chosen].sort().reverse();
}

/** What makes a spreadsheet run a cell as a formula, at its start. A bank's description can hold anything. */
const FORMULA = /^[=+\-@\t\r]/;

/** Text as a cell: with a quote mark before what would run as a formula, which a spreadsheet then shows as text. */
function textCell(text: string): string {
  const safe = FORMULA.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** An amount as a plain number, which every spreadsheet reads: no thousands, a point, and a minus for money out. */
function amountCell(cents: number): string {
  const size = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.floor(size / 100)}.${String(size % 100).padStart(2, '0')}`;
}

const COUNTS_AS: Record<CountsAs, string> = { in: 'Money in', out: 'Money out', neither: 'Nothing' };

/**
 * Transactions as a CSV file, each with the name of its account, and with what it counts as on the page, so that a
 * spreadsheet can add up the same figures.
 */
export function transactionsCsv(rows: Transaction[], accounts: readonly Account[]): string {
  const countsAs = countingIn(accounts);
  const names = new Map(accounts.map(({ id, name }) => [id, name]));
  const lines = rows.map((t) =>
    [
      t.on,
      ...[names.get(t.accountId) ?? '', t.description, t.merchant, t.category ?? ''].map(textCell),
      t.suggested ? 'yes' : '',
      t.transferId === undefined ? '' : 'yes',
      COUNTS_AS[countsAs(t)],
      textCell(t.note ?? ''),
      amountCell(t.cents),
    ].join(','),
  );
  const head = 'Date,Account,Description,Merchant,Category,Suggested,Own transfer,Counts as,Note,Amount';
  return [head, ...lines, ''].join('\r\n');
}
