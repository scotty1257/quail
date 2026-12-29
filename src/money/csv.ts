import {
  BALANCE_ROW,
  currencyIn,
  dateOrderOf,
  dateOrdersIn,
  decimalsIn,
  isAmount,
  isBalance,
  isDate,
  parseCents,
  parseDate,
  signFits,
  signIn,
  withoutCurrency,
} from './cells';
import type { AccountKind, CsvMapping, Read, SkippedLine, StatementRow } from './types';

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
  /** Lines with more or fewer cells than the others, as an unquoted comma makes: their cells may have shifted. */
  misfits: Line[];
}

/**
 * How many cells a line has: as many as the header, unless more transactions share another number, since some banks end
 * every line but the header in a comma, or leave out an empty end. That number is the fewest there is: a shifted cell
 * can only make a line longer.
 */
function cellsPerLine(header: string[], lines: Line[]): number {
  const widths = lines.filter(isTransaction).map(({ cells }) => cells.length);
  const fewest = widths.reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY);
  if (!header.length) return fewest;
  const count = (width: number) => widths.filter((w) => w === width).length;
  return count(fewest) > Math.max(1, count(header.length)) ? fewest : header.length;
}

/** The header by its words, else the line of words above the first transaction; what is above it is not the table. */
function tableOf(text: string): Table {
  const plain = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const lines = linesOf(plain, delimiterOf(plain));
  let at = lines.slice(0, HEADER_WITHIN).findIndex(({ cells }) => isHeader(cells));
  if (at === -1) {
    const first = lines.findIndex(isTransaction);
    if (first === -1) return { header: [], lines: [], misfits: [] };
    const above = lines[first - 1]?.cells.filter(Boolean) ?? [];
    if (above.length >= MIN_COLUMNS && !above.some((cell) => isDate(cell) || isAmount(cell))) at = first - 1;
  }
  const header = lines[at]?.cells ?? [];
  const below = lines.slice(at + 1);
  const width = cellsPerLine(header, below);
  return {
    header,
    lines: below.filter(({ cells }) => cells.length === width),
    misfits: below.filter(({ cells }) => cells.length !== width),
  };
}

/** The header line of a CSV file, by which its mapping is remembered; empty when it has none. */
export const csvHeader = (text: string): string[] => tableOf(text).header;

/** The cells of one column that hold something. */
const column = (lines: Line[], index: number) => lines.flatMap(({ cells }) => cells[index] || []);

/** How many columns the first lines have. */
const widthOf = (lines: Line[]) => Math.max(...lines.slice(0, HEADER_WITHIN).map((l) => l.cells.length));

const mostly = (cells: string[], is: (cell: string) => boolean) => cells.filter(is).length * 2 >= cells.length;

/** What else is known besides the text of a CSV file. */
export interface CsvHints {
  /** Bank accounts write money out with a minus; cards do it either way. */
  kind?: AccountKind;
  /** How an earlier file with the same header was read. It is asked about again when this one's cells go against it. */
  remembered?: CsvMapping;
}

const PAY = /\b(salary|payroll|wages)\b/i;
const CARD_PAYMENT = /\b(payment\b.*\bthank you|thank you\b.*\bpayment|payment received)\b/i;

interface Signed {
  cents: number;
  description: string;
}

const isBankKind = (kind: AccountKind | undefined) => kind !== undefined && kind !== 'card' && kind !== 'loan';

/**
 * Whether the file writes money out as positive, going by rows that must be money in; undefined when there are none or
 * they disagree. A payment to a card is money in on the card's statement only.
 */
function flipByRows(rows: Signed[], kind: AccountKind | undefined): boolean | undefined {
  const isMoneyIn = (text: string) => PAY.test(text) || (!isBankKind(kind) && CARD_PAYMENT.test(text));
  const flips = new Set(rows.filter((r) => r.cents !== 0 && isMoneyIn(r.description)).map((r) => r.cents < 0));
  return flips.size === 1 ? [...flips][0] : undefined;
}

/**
 * Whether the file writes money out as positive; undefined when a person has to say. It is never settled by which sign
 * is more frequent, and not without a single minus, since the file may then leave the signs out.
 */
function flipOf(rows: Signed[], kind: AccountKind | undefined): boolean | undefined {
  if (!rows.some((r) => r.cents < 0)) return rows.length === 0 ? false : undefined;
  const byRows = flipByRows(rows, kind);
  if (isBankKind(kind)) return byRows ? undefined : false;
  if (byRows !== undefined) return byRows;
  const oneSign = !rows.some((r) => r.cents > 0);
  return oneSign && kind === undefined ? false : undefined;
}

/** The amounts of one column with their descriptions, as the file signs them. */
const signedRows = (lines: Line[], amount: number, decimal: '.' | ',', description: number[]): Signed[] =>
  lines.flatMap(({ cells }) => {
    const cents = parseCents(cells[amount] ?? '', decimal);
    return cents === undefined ? [] : { cents, description: description.map((i) => cells[i] ?? '').join(' ') };
  });

const amountColumnsOf = ({ amount }: CsvMapping) =>
  'column' in amount ? [amount.column] : [amount.debit, amount.credit];

/**
 * A question when the cells go against the remembered mapping, with what they tell instead as the guess; undefined
 * when it still fits.
 */
function doubtOf(table: Table, remembered: CsvMapping, kind: AccountKind | undefined): Read | undefined {
  const { dateOrder, decimal, amount, ...rest } = remembered;
  const dates = column(table.lines, remembered.date);
  const dateFits = dateOrdersIn(dates)?.has(dateOrder) ?? true;
  const marks = decimalsIn(amountColumnsOf(remembered).flatMap((i) => column(table.lines, i)));
  const decimalFits = marks.size === 0 || (marks.size === 1 && marks.has(decimal));
  const flip =
    'column' in amount
      ? flipByRows(signedRows(table.lines, amount.column, decimal, remembered.description), kind)
      : undefined;
  const flipFits = !('column' in amount) || flip === undefined || flip === amount.flip;
  if (dateFits && decimalFits && flipFits) return undefined;
  const order = dateFits ? dateOrder : dateOrderOf(dates);
  const mark = decimalFits ? decimal : marks.size === 1 ? [...marks][0] : undefined;
  return ask(table, decimalFits && flipFits ? 'dateOrder' : 'columns', {
    ...rest,
    ...(order && { dateOrder: order }),
    ...(mark && { decimal: mark }),
    amount: 'column' in amount && !flipFits ? { ...amount, flip: !amount.flip } : amount,
  });
}

/** What the header and the cells tell about the columns. `sure` is false when a person has to look. */
function guessMapping(
  { header, lines }: Table,
  kind: AccountKind | undefined,
): { guess: Partial<CsvMapping>; sure: boolean } {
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
  const marks = decimalsIn(amounts.flatMap((i) => column(lines, i)));
  const decimal = amounts.length && marks.size < 2 ? ([...marks][0] ?? '.') : undefined;
  const dateOrder = date === undefined ? undefined : dateOrderOf(column(lines, date));
  const flip =
    single === undefined || !decimal
      ? undefined
      : flipOf(signedRows(lines, single, decimal, description === undefined ? [] : [description]), kind);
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

const FEE = /(^| )(fees?|commission|charges?)$/;

const MISFIT = 'It has more or fewer columns than the others.';

/** The rows as `mapping` says. Every line that gives none is in `skipped`. */
function readRows({ header, lines, misfits }: Table, mapping: CsvMapping): Read & { kind: 'rows' } {
  const { amount, decimal } = mapping;
  const amountColumns = amountColumnsOf(mapping);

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
  const amountHeader = amountColumns.map((i) => header[i] ?? '').join(' ');
  /** A currency's code, a sign that several share, or undefined when the row names none. */
  const currencyOf = (cells: string[]) => {
    const amounts = amountColumns.map((i) => cells[i] ?? '').join(' ');
    return (
      currencyIn(cells[currencyColumn]?.toUpperCase() ?? '') ??
      currencyIn(amounts) ??
      currencyIn(amountHeader) ??
      signIn(amounts) ??
      signIn(amountHeader)
    );
  };
  const currency = mostFrequent(lines.flatMap(({ cells }) => currencyOf(cells) ?? []));
  const isCode = currency !== undefined && currency.length === 3;
  const isForeign = (cells: string[]) => {
    const sign = signIn(amountColumns.map((i) => cells[i] ?? '').join(' '));
    return (currencyOf(cells) ?? currency) !== currency || !!(sign && isCode && !signFits(sign, currency));
  };
  const feeColumns = header.flatMap((cell, i) => (FEE.test(headerWord(cell)) && !amountColumns.includes(i) ? i : []));

  const rowOf = (cells: string[]): StatementRow | string => {
    if (cells.some(isBalance)) return BALANCE_ROW;
    if (header.length && cells.slice(header.length).some(Boolean)) return MISFIT;
    if (!cells[mapping.date]) return 'It has no date.';
    const on = parseDate(cells[mapping.date]!, mapping.dateOrder);
    if (!on) return "Its date can't be read.";
    if (!amountColumns.some((i) => cells[i])) return 'It has no amount.';
    const value = centsOf(cells);
    if (value === undefined) return "Its amount can't be read.";
    if (feeColumns.some((i) => cells[i] && isAmount(cells[i]) && cents(cells[i]) !== 0))
      return "It has a fee in a column of its own, which quail can't add to the amount.";
    if (isForeign(cells)) return 'It is in another currency.';
    const description = mapping.description.flatMap((i) => cells[i] || []).join(' ');
    return { on, cents: value, description: description || 'No description' };
  };

  const rows: StatementRow[] = [];
  const skipped: SkippedLine[] = misfits.map(({ line }) => ({ line, why: MISFIT }));
  for (const { line, cells } of lines) {
    const row = rowOf(cells);
    if (typeof row === 'string') skipped.push({ line, why: row });
    else rows.push(row);
  }
  skipped.sort((a, b) => a.line - b.line);
  const named = currency && (isCode ? { currency } : { currencySign: currency });
  return { kind: 'rows', rows, skipped, mapping, ...named };
}

/** How many lines a question shows. */
const ASK_SAMPLE = 5;

const ask = (table: Table, about: 'dateOrder' | 'columns', guess: Partial<CsvMapping>): Read => ({
  kind: 'ask',
  about,
  header: table.header,
  sample: table.lines.slice(0, ASK_SAMPLE).map((l) => l.cells),
  guess,
});

/**
 * Reads a CSV file as `mapping` says, else as an earlier file with its header was read, else as its header and cells
 * tell; asks when they leave a doubt.
 */
export function readCsv(text: string, mapping?: CsvMapping, { kind, remembered }: CsvHints = {}): Read {
  const table = tableOf(text);
  if (!table.lines.length)
    return { kind: 'rows', rows: [], skipped: table.misfits.map(({ line }) => ({ line, why: MISFIT })) };
  const settled = mapping ?? remembered;
  const { guess, sure } = settled ? { guess: settled, sure: true } : guessMapping(table, kind);
  if (guess.amount && 'column' in guess.amount) refuseUnsigned(table.lines, guess.amount.column);
  const doubt = !mapping && remembered && doubtOf(table, remembered, kind);
  if (doubt) return doubt;
  if (sure && guess.dateOrder) return readRows(table, guess as CsvMapping);
  return ask(table, sure ? 'dateOrder' : 'columns', guess);
}
