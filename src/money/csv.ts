import { currencyIn, dateOrderOf, decimalOf, isAmount, isDate, parseCents, parseDate, withoutCurrency } from './cells';
import type { CsvMapping, Read, SkippedLine, StatementRow } from './types';

/** Reads a bank's CSV export: text in, rows out. */

interface Line {
  /** Where it starts, counted from 1. */
  line: number;
  cells: string[];
}

/** The quoted field that opens at `at`; undefined when it isn't closed before the next field or line begins. */
function quotedField(text: string, at: number, delimiter: string): { value: string; end: number } | undefined {
  let close = text.indexOf('"', at + 1);
  while (close !== -1 && text[close + 1] === '"') close = text.indexOf('"', close + 2);
  if (close === -1) return undefined;
  let end = close + 1;
  while (text[end] === ' ') end++;
  if (end < text.length && text[end] !== delimiter && text[end] !== '\n') return undefined;
  return { value: text.slice(at + 1, close).replaceAll('""', '"'), end };
}

/** Where the unquoted field that starts at `at` ends. */
function fieldEnd(text: string, at: number, delimiter: string): number {
  let end = at;
  while (end < text.length && text[end] !== delimiter && text[end] !== '\n') end++;
  return end;
}

/** Every line that isn't blank. A quote that is never closed is an ordinary character, so it can't swallow lines. */
function linesOf(text: string, delimiter: string): Line[] {
  const lines: Line[] = [];
  let cells: string[] = [];
  let line = 1;
  let start = 1;
  let at = 0;
  while (at <= text.length) {
    let opening = at;
    while (text[opening] === ' ') opening++;
    const quoted = text[opening] === '"' ? quotedField(text, opening, delimiter) : undefined;
    const end = quoted?.end ?? fieldEnd(text, at, delimiter);
    const value = quoted?.value ?? text.slice(at, end);
    if (quoted) line += value.split('\n').length - 1;
    cells.push(value.trim().replace(/\s+/g, ' '));
    if (text[end] !== delimiter) {
      if (cells.some(Boolean)) lines.push({ line: start, cells });
      cells = [];
      start = ++line;
    }
    at = end + 1;
  }
  return lines;
}

/** A date, a description and an amount take three columns. */
const MIN_COLUMNS = 3;

/** How much of a file is enough to tell its delimiter. */
const DELIMITER_SAMPLE = 65_536;

/** The delimiter that gives the most lines of one width. The comma comes last, since it is also a decimal mark. */
function delimiterOf(text: string): string {
  const sample = text.slice(0, DELIMITER_SAMPLE);
  let best = { delimiter: ',', count: 0 };
  for (const delimiter of [';', '\t', '|', ',']) {
    const counts = new Map<number, number>();
    for (const { cells } of linesOf(sample, delimiter))
      if (cells.length >= MIN_COLUMNS) counts.set(cells.length, (counts.get(cells.length) ?? 0) + 1);
    const count = Math.max(0, ...counts.values());
    if (count > best.count) best = { delimiter, count };
  }
  return best.delimiter;
}

/** Header words of English bank exports, the best first. */
const DATE_WORDS = [
  'transaction date',
  'trans date',
  'date',
  'completed date',
  'posting date',
  'posted date',
  'post date',
  'booking date',
  'value date',
];
const DESCRIPTION_WORDS = [
  'description',
  'transaction description',
  'merchant name',
  'merchant',
  'payee',
  'name',
  'narrative',
  'memo',
  'details',
  'transaction details',
  'particulars',
  'reference',
];
const AMOUNT_WORDS = ['amount', 'transaction amount', 'value'];
const DEBIT_WORDS = ['debit', 'debits', 'debit amount', 'paid out', 'money out', 'withdrawal', 'withdrawals'];
const CREDIT_WORDS = ['credit', 'credits', 'credit amount', 'paid in', 'money in', 'deposit', 'deposits'];

/** A header as the lists above write it: `Trans. Date` is `trans date`, `Paid out (£)` is `paid out`. */
const headerWord = (cell: string) =>
  withoutCurrency(cell.replace(/\([^)]*\)/g, ' '))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function isHeader(cells: string[]): boolean {
  const words = cells.map(headerWord);
  const has = (list: string[]) => words.some((word) => list.includes(word));
  return has(DATE_WORDS) && [DESCRIPTION_WORDS, AMOUNT_WORDS, DEBIT_WORDS, CREDIT_WORDS].some(has);
}

const isTransaction = ({ cells }: Line) =>
  cells.length >= MIN_COLUMNS && cells.some(isDate) && cells.some((cell) => !isDate(cell) && isAmount(cell));

/** How far down a header is looked for. */
const HEADER_WITHIN = 50;

interface Table {
  /** Empty when the file has none. */
  header: string[];
  lines: Line[];
}

/** The header by its words, else the line of words above the first transaction; what is above it is not the table. */
function tableOf(text: string): Table {
  const plain = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const lines = linesOf(plain, delimiterOf(plain));
  let at = lines.slice(0, HEADER_WITHIN).findIndex(({ cells }) => isHeader(cells));
  if (at === -1) {
    const first = lines.findIndex(isTransaction);
    if (first === -1) return { header: [], lines: [] };
    const above = lines[first - 1]?.cells.filter(Boolean) ?? [];
    if (above.length >= MIN_COLUMNS && !above.some((cell) => isDate(cell) || isAmount(cell))) at = first - 1;
  }
  return { header: lines[at]?.cells ?? [], lines: lines.slice(at + 1) };
}

/** The header line of a CSV file, by which its mapping is remembered; empty when it has none. */
export const csvHeader = (text: string): string[] => tableOf(text).header;

/** The cells of one column that hold something. */
const column = (lines: Line[], index: number) => lines.flatMap(({ cells }) => cells[index] || []);

/** How many columns the first lines have. */
const widthOf = (lines: Line[]) => Math.max(...lines.slice(0, HEADER_WITHIN).map((l) => l.cells.length));

const mostly = (cells: string[], is: (cell: string) => boolean) => cells.filter(is).length * 2 >= cells.length;

/** Words that show money coming in, whichever sign the file gives it. */
const MONEY_IN = /\b(thank you|payment received|salary|payroll|wages)\b/i;

/**
 * Whether the file writes money out as positive; undefined when it can't be told. Rows that must be money in settle
 * it. Without them it takes at least one minus, and more rows out than in.
 */
function flipOf(rows: { cents: number; description: string }[]): boolean | undefined {
  const negative = rows.filter((r) => r.cents < 0).length;
  const positive = rows.filter((r) => r.cents > 0).length;
  if (!negative) return rows.length === 0 ? false : undefined;
  const moneyIn = rows.filter((r) => r.cents !== 0 && MONEY_IN.test(r.description));
  if (moneyIn.length && moneyIn.every((r) => r.cents > 0)) return false;
  if (moneyIn.length) return moneyIn.every((r) => r.cents < 0) && positive >= negative ? true : undefined;
  return negative > positive ? false : undefined;
}

/** What the header and the cells tell about the columns. `sure` is false when a person has to look. */
function guessMapping({ header, lines }: Table): { guess: Partial<CsvMapping>; sure: boolean } {
  const words = header.map(headerWord);
  const indexes = Array.from({ length: widthOf(lines) }, (_, i) => i);
  const byWord = (list: string[], is: (cell: string) => boolean) =>
    list.map((word) => words.indexOf(word)).find((i) => i !== -1 && mostly(column(lines, i), is));
  /** The one column whose cells are all but alike, if there is exactly one. */
  const only = (is: (cell: string) => boolean, except: (number | undefined)[]) => {
    const fitting = indexes.filter((i) => {
      const cells = column(lines, i);
      return !except.includes(i) && cells.length > 0 && mostly(cells, is);
    });
    return fitting.length === 1 ? fitting[0] : undefined;
  };

  const date = byWord(DATE_WORDS, isDate) ?? only(isDate, []);
  const debit = byWord(DEBIT_WORDS, isAmount);
  const credit = byWord(CREDIT_WORDS, isAmount);
  const pair = debit !== undefined && credit !== undefined ? { debit, credit } : undefined;
  const balance = words.findIndex((word) => word.includes('balance'));
  const single = pair
    ? undefined
    : (byWord(AMOUNT_WORDS, isAmount) ?? only((cell) => !isDate(cell) && isAmount(cell), [date, balance]));
  const description =
    byWord(DESCRIPTION_WORDS, () => true) ??
    only((cell) => /\p{L}/u.test(cell) && !isDate(cell) && !isAmount(cell), [date, single, debit, credit]);

  const amounts = pair ? [pair.debit, pair.credit] : single !== undefined ? [single] : [];
  const decimal = amounts.length ? decimalOf(amounts.flatMap((i) => column(lines, i))) : undefined;
  const dateOrder = date === undefined ? undefined : dateOrderOf(column(lines, date));
  const flip =
    single === undefined || !decimal
      ? undefined
      : flipOf(
          lines.flatMap(({ cells }) => {
            const cents = parseCents(cells[single] ?? '', decimal);
            return cents === undefined ? [] : { cents, description: cells[description ?? -1] ?? '' };
          }),
        );
  const guess: Partial<CsvMapping> = {
    ...(date !== undefined && { date }),
    ...(description !== undefined && { description: [description] }),
    ...(dateOrder && { dateOrder }),
    ...(decimal && { decimal }),
    ...(pair && { amount: pair }),
    ...(single !== undefined && { amount: { column: single, flip: flip ?? false } }),
  };
  const amountIsSure = pair !== undefined || flip !== undefined;
  return { guess, sure: date !== undefined && description !== undefined && !!decimal && amountIsSure };
}

const DEBIT_CELL = /^(d|dr|db|debit|debet|withdrawal|out)$/i;
const CREDIT_CELL = /^(c|cr|credit|deposit|in)$/i;

/**
 * Refuses a file that writes every amount without a sign and says in another column which way it went. A mapping has
 * no place for that column, and without it money in and money out would be added up as one.
 */
function refuseUnsigned(lines: Line[], amountColumn: number): void {
  const amounts = column(lines, amountColumn);
  if (amounts.some((cell) => (parseCents(cell, '.') ?? parseCents(cell, ',') ?? 0) < 0)) return;
  for (let i = 0; i < widthOf(lines); i++) {
    const cells = column(lines, i);
    if (!cells.every((cell) => DEBIT_CELL.test(cell) || CREDIT_CELL.test(cell))) continue;
    if (cells.some((cell) => DEBIT_CELL.test(cell)) && cells.some((cell) => CREDIT_CELL.test(cell)))
      throw new Error(
        "This file's amounts have no plus or minus, only a column that says debit or credit, which quail can't read. " +
          "Export it from your bank's site as OFX or QFX instead.",
      );
  }
}

/** The most frequent value, the first of equals. */
function mostFrequent(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** The rows as `mapping` says. Every line that gives none is in `skipped`. */
function readRows({ header, lines }: Table, mapping: CsvMapping): Read & { kind: 'rows' } {
  const { amount, decimal } = mapping;
  const amountColumns = 'column' in amount ? [amount.column] : [amount.debit, amount.credit];

  const cents = (cell: string | undefined) => (cell ? parseCents(cell, decimal) : 0);
  // Some banks give the money-out column a minus of its own. A single minus among others there is money given back.
  const debits = 'debit' in amount ? column(lines, amount.debit).flatMap((cell) => cents(cell) || []) : [];
  const debitSign = debits.length && debits.every((c) => c < 0) ? 1 : -1;
  const centsOf = (cells: string[]): number | undefined => {
    if ('column' in amount) {
      const value = cents(cells[amount.column]);
      return value && amount.flip ? -value : value;
    }
    const [out, into] = [cents(cells[amount.debit]), cents(cells[amount.credit])];
    if (out === undefined || into === undefined || (out && into)) return undefined;
    return out ? out * debitSign : into;
  };

  const currencyColumn = header.findIndex((cell) => headerWord(cell) === 'currency');
  const headerCurrency = amountColumns.map((i) => currencyIn(header[i] ?? '')).find(Boolean);
  const currencyOf = (cells: string[]) =>
    currencyIn(cells[currencyColumn]?.toUpperCase() ?? '') ??
    amountColumns.map((i) => currencyIn(cells[i] ?? '')).find(Boolean) ??
    headerCurrency;
  const currency = mostFrequent(lines.flatMap(({ cells }) => currencyOf(cells) ?? []));

  const rowOf = (cells: string[]): StatementRow | string => {
    if (header.length && cells.slice(header.length).some(Boolean)) return 'It has more columns than the header.';
    if (!cells[mapping.date]) return 'It has no date.';
    const on = parseDate(cells[mapping.date]!, mapping.dateOrder);
    if (!on) return "Its date can't be read.";
    if (!amountColumns.some((i) => cells[i])) return 'It has no amount.';
    const value = centsOf(cells);
    if (value === undefined) return "Its amount can't be read.";
    if ((currencyOf(cells) ?? currency) !== currency) return 'It is in another currency.';
    const description = mapping.description.flatMap((i) => cells[i] || []).join(' ');
    return { on, cents: value, description: description || 'No description' };
  };

  const rows: StatementRow[] = [];
  const skipped: SkippedLine[] = [];
  for (const { line, cells } of lines) {
    const row = rowOf(cells);
    if (typeof row === 'string') skipped.push({ line, why: row });
    else rows.push(row);
  }
  return { kind: 'rows', rows, skipped, mapping, ...(currency && { currency }) };
}

/** How many lines a question shows. */
const ASK_SAMPLE = 5;

/** Reads a CSV file as `mapping` says, or as its header and cells tell; asks when they leave a doubt. */
export function readCsv(text: string, mapping?: CsvMapping): Read {
  const table = tableOf(text);
  if (!table.lines.length) return { kind: 'rows', rows: [], skipped: [] };
  const { guess, sure } = mapping ? { guess: mapping, sure: true } : guessMapping(table);
  if (guess.amount && 'column' in guess.amount) refuseUnsigned(table.lines, guess.amount.column);
  if (sure && guess.dateOrder) return readRows(table, guess as CsvMapping);
  return {
    kind: 'ask',
    about: sure ? 'dateOrder' : 'columns',
    header: table.header,
    sample: table.lines.slice(0, ASK_SAMPLE).map((l) => l.cells),
    guess,
  };
}
