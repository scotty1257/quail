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
  yearDigits,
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

const isTransaction = ({ cells }: Line) => cells.length >= MIN_COLUMNS && cells.some(isDate) && cells.some(holdsAmount);

/** Whether a cell holds an amount and not a date. */
const holdsAmount = (cell: string | undefined) => !!cell && !isDate(cell) && isAmount(cell);

const statesBalance = ({ cells }: Line) => cells.some(isBalance);

/** How far down a header is looked for. */
const HEADER_WITHIN = 50;

interface Table {
  /** Empty when the file has none. */
  header: string[];
  lines: Line[];
  /** Lines with more cells than the table has columns, as an unquoted comma makes. */
  misfits: Line[];
  /** How many cells most of `lines` have. */
  usual: number;
  /** The transactions differ in how many cells they have, or all have fewer than the header. */
  uneven: boolean;
}

/** The most frequent number of cells; of two as frequent the header's, else the larger. */
function usualWidth(lines: Line[], header: string[]): number {
  const counts = new Map<number, number>();
  for (const { cells } of lines) counts.set(cells.length, (counts.get(cells.length) ?? 0) + 1);
  const rank = (width: number) => (width === header.length ? Number.POSITIVE_INFINITY : width);
  return [...counts].sort(([a, countA], [b, countB]) => countB - countA || rank(b) - rank(a))[0]?.[0] ?? 0;
}

/**
 * How many cells a line can have. More than the header has are damage, such as an unquoted comma, unless they are a
 * habit of the whole file: every transaction ends in the same number of empty ones. A single transaction shows a habit
 * only together with a balance line, and is refused without one.
 */
function widest(header: string[], lines: Line[], transactions: Line[]): number {
  if (!header.length) return usualWidth(lines, header);
  const width = transactions[0]?.cells.length ?? 0;
  if (width <= header.length) return header.length;
  if (transactions.length === 1 && !lines.some((line) => statesBalance(line) && line.cells.length === width))
    throw new Error(
      "The only transaction in this file has more columns than the header, so quail can't tell which is the amount. " +
        'Export a longer period, or choose OFX or QFX.',
    );
  const isHabit = transactions.every(
    ({ cells }) => cells.length === width && !cells.slice(header.length).some(Boolean),
  );
  return isHabit ? width : header.length;
}

/** The header by its words, else the line of words above the first transaction; what is above it is not the table. */
function tableOf(text: string): Table {
  const plain = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const lines = linesOf(plain, delimiterOf(plain));
  let at = lines.slice(0, HEADER_WITHIN).findIndex(({ cells }) => isHeader(cells));
  if (at === -1) {
    const first = lines.findIndex(isTransaction);
    if (first === -1) return { header: [], lines: [], misfits: [], usual: 0, uneven: false };
    const above = lines[first - 1]?.cells.filter(Boolean) ?? [];
    if (above.length >= MIN_COLUMNS && !above.some((cell) => isDate(cell) || isAmount(cell))) at = first - 1;
  }
  const header = lines[at]?.cells ?? [];
  const below = lines.slice(at + 1);
  const transactions = below.filter((line) => isTransaction(line) && !statesBalance(line));
  const width = widest(header, below, transactions);
  const fitting = below.filter(({ cells }) => cells.length <= width);
  return {
    header,
    lines: fitting,
    misfits: below.filter(({ cells }) => cells.length > width),
    usual: usualWidth(fitting, header),
    uneven:
      new Set(transactions.map(({ cells }) => cells.length)).size > 1 ||
      transactions.some(({ cells }) => cells.length < header.length),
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
  /** The accounts' currency. Rows in another are skipped. */
  currency?: string;
  /** How an earlier file with the same header was read. It is asked about again when this one's cells go against it. */
  remembered?: RememberedMapping;
}

export interface RememberedMapping {
  mapping: CsvMapping;
  /** The lengths of the years, 2 or 4, in the dates that its order was used for: it says nothing about others. */
  yearDigits: number[];
}

/** What to remember of a file that was read with `mapping`. */
export function toRemember(text: string, mapping: CsvMapping): RememberedMapping {
  const dates = column(tableOf(text).lines, mapping.date).filter((cell) => parseDate(cell, mapping.dateOrder));
  return { mapping, yearDigits: [...new Set(dates.flatMap((cell) => yearDigits(cell) ?? []))] };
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

/** The amounts of one column with their descriptions, as the file signs them. A balance's sign says nothing. */
const signedRows = (lines: Line[], amount: number, decimal: '.' | ',', description: number[]): Signed[] =>
  lines.flatMap((line) => {
    const { cells } = line;
    if (statesBalance(line)) return [];
    const cents = parseCents(cells[amount] ?? '', decimal);
    return cents === undefined ? [] : { cents, description: description.map((i) => cells[i] ?? '').join(' ') };
  });

const amountColumnsOf = ({ amount }: CsvMapping) =>
  'column' in amount ? [amount.column] : [amount.debit, amount.credit];

/**
 * A question when the cells go against the remembered mapping, with what they tell instead as the guess; undefined
 * when it still fits.
 */
function doubtOf(table: Table, remembered: RememberedMapping, kind: AccountKind | undefined): Read | undefined {
  const { mapping } = remembered;
  const { dateOrder, decimal, amount, ...rest } = mapping;
  const dates = column(table.lines, mapping.date);
  const wasUsedFor = (cell: string) => remembered.yearDigits.includes(yearDigits(cell) ?? 0);
  const dateFits =
    (dateOrdersIn(dates)?.has(dateOrder) ?? true) && dates.every((cell) => !yearDigits(cell) || wasUsedFor(cell));
  const marks = decimalsIn(amountColumnsOf(mapping).flatMap((i) => column(table.lines, i)));
  const decimalFits = marks.size === 0 || (marks.size === 1 && marks.has(decimal));
  const flip =
    'column' in amount
      ? flipByRows(signedRows(table.lines, amount.column, decimal, mapping.description), kind)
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
  // One column of a pair is never the amount by itself: every row would go one way.
  const others = indexes.filter((i) => {
    const word = words[i] ?? '';
    return word.includes('balance') || DEBIT_WORDS.includes(word) || CREDIT_WORDS.includes(word);
  });
  const single = pair ? undefined : (byWord(AMOUNT_WORDS, isAmount) ?? only(holdsAmount, [date, ...others]));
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

const FEE = /\b(fees?|commissions?|charges?)\b/;

/** Whether a cell of a fee column holds a fee: a number other than zero, be it a fraction of a cent. */
const isFee = (cell: string) =>
  /[1-9]/.test(cell) && !isDate(cell) && /^[-−+(]?[\d.,'’\s]+[-−)]?$/.test(withoutCurrency(cell).trim());

const TYPE_WORDS = ['type', 'transaction type'];

const MISFIT = "Its columns don't match the others. A comma that belongs to a cell can cause that.";

const skipMisfit = (line: Line): SkippedLine => ({ line: line.line, why: statesBalance(line) ? BALANCE_ROW : MISFIT });

/** The rows as `mapping` says. Every line that gives none is in `skipped`. */
function readRows(
  { header, lines, misfits, usual, uneven }: Table,
  mapping: CsvMapping,
  currency: string | undefined,
): Read & { kind: 'rows' } {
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

  const words = header.map(headerWord);
  const currencyColumn = words.indexOf('currency');
  const amountHeader = amountColumns.map((i) => header[i] ?? '').join(' ');
  /** Whether a row names another currency than the accounts', by a code or by a sign that doesn't fit theirs. */
  const isForeign = (cells: string[]): boolean => {
    if (!currency) return false;
    const own = cells[currencyColumn]?.toUpperCase() ?? '';
    const amounts = amountColumns.map((i) => cells[i] ?? '').join(' ');
    const code = currencyIn(own) ?? currencyIn(amounts) ?? currencyIn(amountHeader);
    const sign = signIn(own) ?? signIn(amounts) ?? signIn(amountHeader);
    if (own && !currencyIn(own) && !signIn(own)) return true; // such as BTC
    return (code !== undefined && code !== currency) || (sign !== undefined && !signFits(sign, currency));
  };

  const mapped = [mapping.date, ...mapping.description, ...amountColumns];
  const feeColumns = words.flatMap((word, i) => (FEE.test(word) && !mapped.includes(i) ? i : []));
  const typeColumns = words.flatMap((word, i) => (TYPE_WORDS.includes(word) ? i : []));
  const needed = [mapping.date, ...mapping.description, ...('column' in amount ? [amount.column] : [])];
  const usualLines = lines.filter(({ cells }) => cells.length === usual);
  const usualAmounts = new Set(
    usualLines.flatMap(({ cells }) => cells.flatMap((cell, i) => (holdsAmount(cell) ? i : []))),
  );
  /** Whether a line of another width has an amount where the others have none, as one with shifted cells does. */
  const isShifted = (cells: string[]) =>
    cells.length !== usual && cells.some((cell, i) => holdsAmount(cell) && !mapped.includes(i) && !usualAmounts.has(i));

  const rowOf = (cells: string[]): StatementRow | string => {
    const texts = mapping.description.flatMap((i) => cells[i] || []);
    if ([...texts, ...typeColumns.map((i) => cells[i] ?? '')].some(isBalance)) return BALANCE_ROW;
    if (isShifted(cells)) return MISFIT;
    if (needed.some((i) => i >= cells.length)) return 'It is too short to have every column that is needed.';
    if (!cells[mapping.date]) return 'It has no date.';
    const on = parseDate(cells[mapping.date]!, mapping.dateOrder);
    if (!on) return "Its date can't be read.";
    if (!amountColumns.some((i) => cells[i])) return 'It has no amount.';
    const value = centsOf(cells);
    if (value === undefined) return "Its amount can't be read.";
    if (feeColumns.some((i) => isFee(cells[i] ?? '')))
      return "It has a fee in a column of its own, which quail can't add to the amount.";
    if (isForeign(cells)) return `It is in another currency than your accounts, which are in ${currency}.`;
    return { on, cents: value, description: texts.join(' ') || 'No description' };
  };

  const rows: StatementRow[] = [];
  const skipped: SkippedLine[] = misfits.map(skipMisfit);
  for (const { line, cells } of lines) {
    const row = rowOf(cells);
    if (typeof row === 'string') skipped.push({ line, why: row });
    else rows.push(row);
  }
  skipped.sort((a, b) => a.line - b.line);
  return { kind: 'rows', rows, skipped, mapping, ...(uneven && { uneven }) };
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
export function readCsv(text: string, mapping?: CsvMapping, { kind, currency, remembered }: CsvHints = {}): Read {
  const table = tableOf(text);
  if (!table.lines.length) return { kind: 'rows', rows: [], skipped: table.misfits.map(skipMisfit) };
  const settled = mapping ?? remembered?.mapping;
  const { guess, sure } = settled ? { guess: settled, sure: true } : guessMapping(table, kind);
  if (guess.amount && 'column' in guess.amount) refuseUnsigned(table.lines, guess.amount.column);
  const doubt = !mapping && remembered && doubtOf(table, remembered, kind);
  if (doubt) return doubt;
  if (sure && guess.dateOrder) return readRows(table, guess as CsvMapping, currency);
  return ask(table, sure ? 'dateOrder' : 'columns', guess);
}
