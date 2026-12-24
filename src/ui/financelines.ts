import {
  type CompanyDisplay,
  type CompanyFacts,
  type CompanyPeriod,
  currencyDecimals,
  type FinanceDisplay,
  type FinanceRange,
  formatBig,
  formatPrice,
  type MarketState,
  type Quote,
  type QuoteDisplay,
  rangeChange,
} from '../interaction/finance';
import { displayWidth, truncateEnd } from './graphemes';
import { wrappedLines } from './questionbox';
import { dayName, fetchedAt } from './weatherlines';

/**
 * The finance card as the terminal draws it under a `quote` or `company` tool row: a price with its change and a
 * braille chart, a row a symbol for a comparison, or a company's figures with a bar a year. Finished rows go into
 * Ink's <Static> and are never redrawn, so the card is fixed lines. This file is the pure part; FinanceCard in
 * src/ui/components.tsx only colours what it returns.
 */

/** What a piece of a line says by its colour. FinanceCard gives each a Covey colour; `up` and `down` are ok and err. */
export type FinanceTone = 'text' | 'muted' | 'faint' | 'up' | 'down';
/** A piece of a card line in one colour. */
export interface FinanceSeg {
  text: string;
  tone: FinanceTone;
}
export type FinanceLine = FinanceSeg[];

/** The widest the card gets: past this a price at the right edge is too far from the name it belongs to. */
const CARD_MAX = 80;
const CHART_ROWS = 6;
const CHART_INDENT = 2;
/** The least space between two things on one line. */
const GAP = 2;
/** A bar shorter than this says nothing, so it is left out or moved to a line of its own. */
const BAR_MIN = 8;
const YEAR_RANGE_BAR_MAX = 20;
const COMPARISON_BAR_MAX = 24;
const REVENUE_BAR_MAX = 30;
/** A name is cut to no fewer columns than this before something else gives way. */
const NAME_MIN = 12;
const COMPARISON_NAME_MAX = 28;
const YEAR_LABEL_MAX = 12;

const seg = (text: string, tone: FinanceTone = 'text'): FinanceSeg => ({ text, tone });
const lineWidth = (line: FinanceLine) => line.reduce((sum, s) => sum + displayWidth(s.text), 0);
const padEnd = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - displayWidth(text)));
const padStart = (text: string, width: number) => ' '.repeat(Math.max(0, width - displayWidth(text))) + text;
const widest = (texts: string[]) => Math.max(0, ...texts.map(displayWidth));
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

// ── the chart ───────────────────────────────────────────────────────────────

/** The bit of each dot in a braille cell, by its row and then its column, counted from U+2800. */
const DOT_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

/**
 * A line through `values` in braille dots, two across and four down a cell, from the first value in the first column
 * to the last in the last. The line is drawn from point to point, so a spike narrower than a column still shows.
 * Equal values are a line through the middle. Fewer than two values, or no room, is no chart.
 */
export function brailleChart(values: number[], width: number, rows: number): string[] {
  if (values.length < 2 || width < 1 || rows < 1) return [];
  const right = width * 2 - 1;
  const bottom = rows * 4 - 1;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const xAt = (i: number) => Math.round((i / (values.length - 1)) * right);
  const yAt = (v: number) => Math.round((hi === lo ? 0.5 : (hi - v) / (hi - lo)) * bottom);
  const cells = Array.from({ length: rows }, () => new Array<number>(width).fill(0));
  const dot = (x: number, y: number) => {
    cells[y >> 2][x >> 1] |= DOT_BITS[y & 3][x & 1];
  };
  for (let i = 1; i < values.length; i++) {
    const [x0, y0, x1, y1] = [xAt(i - 1), yAt(values[i - 1]), xAt(i), yAt(values[i])];
    const steps = Math.max(x1 - x0, Math.abs(y1 - y0), 1);
    for (let s = 0; s <= steps; s++)
      dot(Math.round(x0 + ((x1 - x0) * s) / steps), Math.round(y0 + ((y1 - y0) * s) / steps));
  }
  // An empty cell is a space: some fonts draw the blank braille pattern as eight hollow dots.
  return cells.map((row) => row.map((bits) => (bits ? String.fromCodePoint(0x2800 + bits) : ' ')).join(''));
}

// ── words and numbers ───────────────────────────────────────────────────────

const STATE_WORD: Record<MarketState, string> = {
  open: 'open',
  pre: 'pre-market',
  post: 'after hours',
  closed: 'closed',
};

const RANGE_WORDS: Record<Exclude<FinanceRange, '1d'>, string> = {
  '5d': '5 days',
  '1mo': '1 month',
  '6mo': '6 months',
  ytd: 'this year',
  '1y': '1 year',
  '5y': '5 years',
  max: 'all time',
};

/** Whether the price is still from the session before: on a Sunday it is Friday's, and before the open yesterday's. */
const isLastSession = (q: Quote) => q.state === 'closed' || q.state === 'pre';

/** A range in words. A day is today only where the market has opened today. */
function rangeWords(range: FinanceRange, quotes: readonly Quote[]): string {
  if (range !== '1d') return RANGE_WORDS[range];
  const past = quotes.filter(isLastSession).length;
  if (past === 0) return 'today';
  return past === quotes.length ? 'last session' : 'today or last session';
}

/** The same in a sentence: "over 1 year", but "this year" and "today" as they are. */
const spokenRange = (range: FinanceRange, quotes: readonly Quote[]) =>
  `${range === '1d' || range === 'ytd' ? '' : 'over '}${rangeWords(range, quotes)}`;

const capitalized = (text: string) => text[0].toUpperCase() + text.slice(1);

/** A percentage with two decimals and its sign: "+0.26%", "-1.40%"; "0.00%" when it rounds to nothing. */
function signedPercent(pct: number): string {
  const digits = formatPrice(pct, 2);
  return `${Number(pct.toFixed(2)) > 0 ? '+' : ''}${digits}%`;
}

/** A fraction as a percentage with two decimals, signed only when it is below zero: 0.003 is "0.30%". */
const percent = (fraction: number) => `${formatPrice(fraction * 100, 2)}%`;

interface Move {
  tone: 'up' | 'down' | 'muted';
  /** ▲ or ▼ and a space, or nothing for a price that did not move, so colour never says it alone. */
  glyph: string;
  word: string;
}
const UP: Move = { tone: 'up', glyph: '▲ ', word: 'up ' };
const DOWN: Move = { tone: 'down', glyph: '▼ ', word: 'down ' };
const STILL: Move = { tone: 'muted', glyph: '', word: '' };

/** Which way a price moved, judged by the digits shown: a move that prints as zeros is no move. */
function moveOf(abs: number, pct: number, decimals: number): Move {
  if (!Number(abs.toFixed(decimals)) && !Number(pct.toFixed(2))) return STILL;
  return abs > 0 ? UP : DOWN;
}

/** "0.89 (+0.26%)": the size of a move, whose direction the glyph or the word before it gives. */
const changeText = (abs: number, pct: number, decimals: number) =>
  `${formatPrice(Math.abs(abs), decimals)} (${signedPercent(pct)})`;

// ── lines shared by the cards ───────────────────────────────────────────────

/** A price somewhere in its 52 weeks, with what is needed to write it. */
interface YearRange {
  price: number;
  low: number;
  high: number;
  decimals: number;
}

/** The 52-week range, or undefined when an end is missing or there is nothing between them. */
function yearRange(price: number, decimals: number, low?: number, high?: number): YearRange | undefined {
  return low !== undefined && high !== undefined && high > low ? { price, low, high, decimals } : undefined;
}

/** `52-wk 243.42 ━━━━━━━●━ 360.83` in at most `room` columns, or undefined when that leaves no bar worth drawing. */
function yearRangeBar(r: YearRange, room: number): FinanceLine | undefined {
  const low = `${formatPrice(r.low, r.decimals)} `;
  const high = ` ${formatPrice(r.high, r.decimals)}`;
  const n = Math.min(YEAR_RANGE_BAR_MAX, room - displayWidth(`52-wk ${low}${high}`));
  if (n < BAR_MIN) return undefined;
  const at = clamp(Math.round(((r.price - r.low) / (r.high - r.low)) * (n - 1)), 0, n - 1);
  return [
    seg('52-wk ', 'muted'),
    seg(low, 'muted'),
    seg('━'.repeat(at), 'muted'),
    seg('●'),
    seg('─'.repeat(n - 1 - at), 'faint'),
    seg(high, 'muted'),
  ];
}

/** Two pieces at the two ends of one line, or on a line each when they do not fit beside each other. */
function atBothEnds(left: FinanceLine, right: FinanceLine, width: number): FinanceLine[] {
  const space = width - lineWidth(left) - lineWidth(right);
  return space >= GAP ? [[...left, seg(' '.repeat(space)), ...right]] : [left, right];
}

/** The change with the 52-week bar at the right, or under it when the line is too short for both. */
function changeAndYear(change: FinanceLine, year: YearRange | undefined, width: number): FinanceLine[] {
  if (!year) return [change];
  const beside = yearRangeBar(year, width - lineWidth(change) - GAP);
  if (beside) return atBothEnds(change, beside, width);
  const ends = `52-wk ${formatPrice(year.low, year.decimals)} to ${formatPrice(year.high, year.decimals)}`;
  return [change, yearRangeBar(year, width) ?? [seg(ends, 'muted')]];
}

/**
 * `Apple Inc. (AAPL) · NasdaqGS · closed` with the price at the right. When it is too long the name is cut, then the
 * exchange goes, and last the price takes its own line: the symbol, the state and the price always stay.
 */
function header(
  o: { name: string; symbol: string; exchange: string; state?: MarketState; price: string },
  width: number,
): FinanceLine[] {
  const state = o.state ? ` · ${STATE_WORD[o.state]}` : '';
  const price = [seg(o.price)];
  const named = (tail: string, room: number): FinanceLine => [
    seg(`${truncateEnd(o.name, room)} (${o.symbol})`),
    seg(tail, 'muted'),
  ];
  const nameRoom = (tail: string) => width - displayWidth(` (${o.symbol})${tail}`);
  for (const tail of [` · ${o.exchange}${state}`, state]) {
    const room = nameRoom(tail) - displayWidth(o.price) - GAP;
    if (room >= Math.min(NAME_MIN, displayWidth(o.name))) return atBothEnds(named(tail, room), price, width);
  }
  return [named(state, nameRoom(state)), price];
}

/** A change line's words from a move: `▲ 0.89 (+0.26%) today`. */
function changeLine(abs: number, pct: number, decimals: number, when: string): FinanceLine {
  const move = moveOf(abs, pct, decimals);
  return [seg(`${move.glyph}${changeText(abs, pct, decimals)}`, move.tone), seg(` ${when}`, 'muted')];
}

// ── one symbol ──────────────────────────────────────────────────────────────

const priceOf = (q: Quote) => `${formatPrice(q.price, q.decimals)} ${q.currency}`;
const closesOf = (q: Quote, range: FinanceRange) => q.series.find((s) => s.range === range)?.c ?? [];

/** What stands in the change's place when there is nothing to measure it from. */
const noChange = (range: FinanceRange) =>
  range === '1d' ? 'No previous close to compare with' : `No price history for ${RANGE_WORDS[range]}`;

function quoteLines(q: Quote, range: FinanceRange, width: number): FinanceLine[] {
  const change = rangeChange(q, range);
  const changed = change
    ? changeLine(change.abs, change.pct, q.decimals, rangeWords(range, [q]))
    : [seg(noChange(range), 'muted')];
  const tone = change ? moveOf(change.abs, change.pct, q.decimals).tone : 'muted';
  const chart = brailleChart(closesOf(q, range), width - CHART_INDENT, CHART_ROWS);
  return [
    ...header({ ...q, price: priceOf(q) }, width),
    ...changeAndYear(changed, yearRange(q.price, q.decimals, q.yearLow, q.yearHigh), width),
    ...chart.map((row) => [seg(' '.repeat(CHART_INDENT)), seg(row, tone)]),
  ];
}

/** The lowest and highest price of a range: the day's own on `1d`, as the model's text gives them, else its closes'. */
function lowAndHigh(q: Quote, range: FinanceRange): { low: number; high: number } | undefined {
  if (range === '1d' && q.dayLow !== undefined && q.dayHigh !== undefined) return { low: q.dayLow, high: q.dayHigh };
  const closes = closesOf(q, range);
  return closes.length ? { low: Math.min(...closes), high: Math.max(...closes) } : undefined;
}

function quoteSentences(q: Quote, range: FinanceRange): string[] {
  const change = rangeChange(q, range);
  const when = spokenRange(range, [q]);
  const ends = lowAndHigh(q, range);
  const price = (n: number) => formatPrice(n, q.decimals);
  const sentences = [
    `${q.name} (${q.symbol}), ${q.exchange}, ${STATE_WORD[q.state]}: ${priceOf(q)}.`,
    change ? changeSentence(change.abs, change.pct, q.decimals, when) : `${noChange(range)}.`,
  ];
  if (ends) sentences.push(`${capitalized(when)}: from a low of ${price(ends.low)} to a high of ${price(ends.high)}.`);
  sentences.push(...yearSentence(yearRange(q.price, q.decimals, q.yearLow, q.yearHigh)));
  return sentences;
}

const changeSentence = (abs: number, pct: number, decimals: number, when: string) =>
  capitalized(`${moveOf(abs, pct, decimals).word}${changeText(abs, pct, decimals)} ${when}.`);

const yearSentence = (r: YearRange | undefined) =>
  r ? [`52-week range: ${formatPrice(r.low, r.decimals)} to ${formatPrice(r.high, r.decimals)}.`] : [];

// ── a comparison ────────────────────────────────────────────────────────────

const NO_HISTORY = 'no history';

/** A percentage as a bar of `n` cells from the zero that every row shares; `lo` and `hi` are the ends of the scale. */
function changeBar(pct: number, lo: number, hi: number, n: number, tone: FinanceTone): FinanceLine {
  if (tone === 'muted') return [seg('─'.repeat(n), 'faint')];
  const at = (v: number) => Math.round(((v - lo) / (hi - lo || 1)) * n);
  const zero = at(0);
  // Any move shows at least one cell, on its own side of zero.
  const start = pct < 0 ? Math.min(at(pct), Math.max(0, zero - 1)) : Math.min(zero, n - 1);
  const end = pct < 0 ? Math.max(zero, start + 1) : Math.max(at(pct), start + 1);
  return [
    seg('─'.repeat(start), 'faint'),
    seg('━'.repeat(end - start), tone),
    seg('─'.repeat(Math.max(0, n - end)), 'faint'),
  ];
}

/** Each quote with its percent change over the range, and undefined where there is no base to measure from. */
function comparedQuotes(d: QuoteDisplay) {
  return d.quotes.map((q) => {
    const pct = rangeChange(q, d.range)?.pct;
    return { q, pct, move: pct === undefined ? STILL : moveOf(pct, pct, 2) };
  });
}

/**
 * A row a symbol: symbol, name, price, change and a bar. On a narrow terminal the name goes first, then the bar, then
 * the price; the symbol and its change always stay.
 */
function comparisonLines(d: QuoteDisplay, width: number): FinanceLine[] {
  const rows = comparedQuotes(d);
  const changes = rows.map(({ pct, move }) => (pct === undefined ? NO_HISTORY : `${move.glyph}${signedPercent(pct)}`));
  const pcts = rows.map((r) => r.pct ?? 0);
  const lo = Math.min(0, ...pcts);
  const hi = Math.max(0, ...pcts);
  const symbolW = widest(d.quotes.map((q) => q.symbol));
  const priceW = widest(d.quotes.map(priceOf));
  const changeW = widest(changes);
  const withPrice = symbolW + priceW + changeW + 2 * GAP <= width;
  const room = width - symbolW - changeW - GAP - (withPrice ? priceW + GAP : 0);
  const longest = widest(d.quotes.map((q) => q.name));
  const nameRoom = Math.min(COMPARISON_NAME_MAX, longest, room - BAR_MIN - 2 * GAP);
  const nameW = nameRoom >= Math.min(NAME_MIN, longest) ? nameRoom : 0;
  const barRoom = Math.min(COMPARISON_BAR_MAX, room - GAP - (nameW ? nameW + GAP : 0));
  const gap = seg(' '.repeat(GAP));
  const drawn = rows.map(({ q, pct, move }, i): FinanceLine => {
    const line = [seg(padEnd(q.symbol, symbolW))];
    if (nameW) line.push(gap, seg(padEnd(truncateEnd(q.name, nameW), nameW), 'muted'));
    if (withPrice) line.push(gap, seg(padStart(priceOf(q), priceW)));
    line.push(gap, seg(padStart(changes[i], changeW), move.tone));
    if (barRoom >= BAR_MIN && pct !== undefined) line.push(gap, ...changeBar(pct, lo, hi, barRoom, move.tone));
    return line;
  });
  return [[seg(`Percent change, ${rangeWords(d.range, d.quotes)}`, 'muted')], ...drawn];
}

function comparisonSentences(d: QuoteDisplay): string[] {
  const rows = comparedQuotes(d).map(({ q, pct, move }) => {
    const change = pct === undefined ? NO_HISTORY : `${move.word}${signedPercent(pct)}`;
    return `${q.name} (${q.symbol}): ${priceOf(q)}, ${change}.`;
  });
  return [`Percent change, ${rangeWords(d.range, d.quotes)}.`, ...rows];
}

// ── a company ───────────────────────────────────────────────────────────────

/** The payload does not say whether the market is open, so the change names what it is measured from, not a day. */
const SINCE_CLOSE = 'since last close';

const FACTS: [Exclude<keyof CompanyFacts, 'yearLow' | 'yearHigh'>, string, (n: number) => string][] = [
  ['marketCap', 'Market cap', formatBig],
  ['eps', 'EPS', (n) => formatPrice(n, 2)],
  ['pe', 'P/E', (n) => formatPrice(n, 2)],
  ['forwardPe', 'Forward P/E', (n) => formatPrice(n, 2)],
  ['dividendYield', 'Dividend yield', percent],
  ['beta', 'Beta', (n) => formatPrice(n, 2)],
  ['profitMargin', 'Profit margin', percent],
  ['revenueGrowth', 'Revenue growth', (n) => signedPercent(n * 100)],
];

interface Fact {
  label: string;
  value: string;
}

/** The figures Yahoo gave, each with its label and as it is written. */
function factsOf(d: CompanyDisplay): Fact[] {
  return FACTS.flatMap(([key, label, write]) => {
    const n = d.facts[key];
    return n === undefined ? [] : [{ label, value: write(n) }];
  });
}

/** The next earnings date, as a list of one or none. */
function earningsDate(d: CompanyDisplay): Fact[] {
  if (!d.nextEarnings) return [];
  return [{ label: 'Next earnings', value: `${dayName(d.nextEarnings, false)} ${d.nextEarnings.slice(0, 4)}` }];
}

/** The facts in two columns, read across, or in one when two do not fit; the longer earnings date has its own row. */
function factLines(d: CompanyDisplay, width: number): FinanceLine[] {
  const facts = factsOf(d);
  const date = earningsDate(d);
  const labelW = widest([...facts, ...date].map((f) => f.label)) + GAP;
  const half = Math.floor(width / 2);
  const columns = labelW + widest(facts.map((f) => f.value)) + GAP <= half ? 2 : 1;
  const row = (cells: Fact[]): FinanceLine =>
    cells.flatMap(({ label, value }, column) => [
      seg(padEnd(label, labelW), 'muted'),
      seg(column < cells.length - 1 ? padEnd(value, half - labelW) : value),
    ]);
  const lines: FinanceLine[] = [];
  for (let i = 0; i < facts.length; i += columns) lines.push(row(facts.slice(i, i + columns)));
  return date.length ? [...lines, row(date)] : lines;
}

const yearsTitle = (d: CompanyDisplay) =>
  `Revenue and earnings by year${d.financialCurrency ? `, ${d.financialCurrency}` : ''}`;

/** A row a year: revenue as a bar on one scale with its figure, and earnings as a figure, a loss in the down tone. */
function yearLines(years: CompanyPeriod[], width: number): FinanceLine[] {
  const labels = years.map((y) => truncateEnd(y.label, YEAR_LABEL_MAX));
  const revenues = years.map((y) => formatBig(y.revenue));
  const earnings = years.map((y) => formatBig(y.earnings));
  const labelW = widest(labels) + GAP;
  const revenueW = widest(revenues);
  const figuresW = revenueW + GAP + displayWidth('earnings ') + widest(earnings);
  const n = Math.min(REVENUE_BAR_MAX, width - labelW - figuresW - GAP);
  const most = Math.max(...years.map((y) => y.revenue));
  return years.map((y, i) => {
    const line = [seg(padEnd(labels[i], labelW))];
    if (n >= BAR_MIN) {
      const filled = y.revenue > 0 ? Math.max(1, Math.round((y.revenue / most) * n)) : 0;
      line.push(seg('━'.repeat(filled), 'muted'), seg('─'.repeat(n - filled), 'faint'), seg(' '.repeat(GAP)));
    }
    line.push(seg(padStart(revenues[i], revenueW)), seg(`${' '.repeat(GAP)}earnings `, 'muted'));
    line.push(seg(earnings[i], y.earnings < 0 ? 'down' : 'text'));
    return line;
  });
}

/** What both forms of the company card start from. */
function companyBasics(d: CompanyDisplay) {
  const decimals = currencyDecimals(d.currency);
  const abs = d.price - d.previousClose;
  return {
    decimals,
    abs,
    pct: (abs / d.previousClose) * 100,
    price: `${formatPrice(d.price, decimals)} ${d.currency}`,
    year: yearRange(d.price, decimals, d.facts.yearLow, d.facts.yearHigh),
    about: [d.sector, d.industry, d.country].filter(Boolean),
  };
}

function companyLines(d: CompanyDisplay, width: number): FinanceLine[] {
  const { decimals, abs, pct, price, year, about } = companyBasics(d);
  const lines = [
    ...header({ name: d.name, symbol: d.symbol, exchange: d.exchange, price }, width),
    ...changeAndYear(changeLine(abs, pct, decimals, SINCE_CLOSE), year, width),
  ];
  if (about.length) lines.push([seg(about.join(' · '), 'muted')]);
  lines.push(...factLines(d, width));
  if (d.years.length) lines.push([seg(yearsTitle(d), 'muted')], ...yearLines(d.years, width));
  return lines;
}

function companySentences(d: CompanyDisplay): string[] {
  const { decimals, abs, pct, price, year, about } = companyBasics(d);
  const sentences = [
    `${d.name} (${d.symbol}), ${d.exchange}: ${price}.`,
    changeSentence(abs, pct, decimals, SINCE_CLOSE),
    ...yearSentence(year),
  ];
  if (about.length) sentences.push(`${about.join(', ')}.`);
  sentences.push(...[...factsOf(d), ...earningsDate(d)].map((f) => `${f.label}: ${f.value}.`));
  if (d.years.length) sentences.push(`${yearsTitle(d)}.`);
  sentences.push(
    ...d.years.map((y) => `${y.label}: revenue ${formatBig(y.revenue)}, earnings ${formatBig(y.earnings)}.`),
  );
  return sentences;
}

// ── the card ────────────────────────────────────────────────────────────────

/** A line cut to `width` columns, for a terminal too narrow for even the shortest layout. */
function cutLine(line: FinanceLine, width: number): FinanceLine {
  if (lineWidth(line) <= width) return line;
  const out: FinanceLine = [];
  let room = width;
  for (const s of line) {
    const text = truncateEnd(s.text, room);
    out.push({ ...s, text });
    if (text !== s.text) break;
    room -= displayWidth(text);
  }
  return out;
}

/**
 * When the numbers are from: a quote's own market time, or when several symbols or a company were fetched. The year is
 * named when it is not the year of `now`, so a card reopened long after does not read as current.
 */
function timeText(d: FinanceDisplay, now: number): string {
  if (d.kind === 'quote' && d.quotes.length === 1) return `As of ${fetchedAt(d.quotes[0].marketTime, now)}`;
  return `Fetched ${fetchedAt(d.at, now)}`;
}

function drawnLines(d: FinanceDisplay, width: number): FinanceLine[] {
  if (d.kind === 'company') return companyLines(d, width);
  return d.quotes.length === 1 ? quoteLines(d.quotes[0], d.range, width) : comparisonLines(d, width);
}

function sentences(d: FinanceDisplay): string[] {
  if (d.kind === 'company') return companySentences(d);
  return d.quotes.length === 1 ? quoteSentences(d.quotes[0], d.range) : comparisonSentences(d);
}

/**
 * The terminal's finance card for a value already checked by readFinanceDisplay, as lines no wider than `width`.
 * `now` is the clock to judge its age by. `plain` (a screen reader) is sentences with the same numbers and no chart, bar
 * or arrow. `light` is the terminal's background; the card has no colours of its own, only tones the theme already fits
 * to it, so it changes nothing yet.
 */
export function financeCard(
  d: FinanceDisplay,
  opts: { width: number; now: number; plain: boolean; light: boolean },
): FinanceLine[] {
  const width = Math.max(1, opts.width);
  if (opts.plain)
    return [...sentences(d), `${timeText(d, opts.now)}.`]
      .flatMap((s) => wrappedLines(s, width))
      .map((s) => cutLine([seg(s)], width));
  const drawn = Math.min(CARD_MAX, width);
  const lines = [...drawnLines(d, drawn), [seg(timeText(d, opts.now), 'faint')]];
  return lines.map((line) => cutLine(line, drawn));
}
