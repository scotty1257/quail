import {
  type CompanyDisplay,
  type CompanyPeriod,
  type FinanceDisplay,
  type FinanceRange,
  formatBig,
  formatPrice,
  type MarketState,
  type Quote,
  type QuoteDisplay,
  rangeChange,
} from '../interaction/finance';
import {
  COMPANY_FACTS,
  capitalized,
  changeSize,
  changeText,
  changeWhen,
  companyChange,
  comparedWhen,
  lowAndHigh,
  type Move,
  NO_HISTORY,
  noChangeText,
  periodsTitle,
  periodText,
  SINCE_CLOSE,
  STATE_WORD,
  shownMove,
  signedPercent,
  spokenChangeWhen,
  spokenMove,
  unitOf,
  withGlyph,
  withUnit,
  yearRange,
} from '../interaction/financewords';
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

/** The colour of each way a price can go. */
const MOVE_TONE = { up: 'up', down: 'down', flat: 'muted' } as const satisfies Record<Move, FinanceTone>;

// ── lines shared by the cards ───────────────────────────────────────────────

/** A price somewhere in its 52 weeks, with what is needed to write it. */
interface YearRange {
  price: number;
  low: number;
  high: number;
  decimals: number;
}

/** The 52-week range with the price in it, or undefined when there is no range to draw. */
function yearOf(price: number, decimals: number, ends: { yearLow?: number; yearHigh?: number }): YearRange | undefined {
  const range = yearRange(ends);
  return range && { price, decimals, ...range };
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
 * exchange goes, and last the price takes its own line: the symbol, the state and the price always stay. A market that
 * is open has no state to say.
 */
function header(
  o: { name: string; symbol: string; exchange: string; state?: MarketState; price: string },
  width: number,
): FinanceLine[] {
  const word = o.state && STATE_WORD[o.state];
  const state = word ? ` · ${word}` : '';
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
  const tone = MOVE_TONE[shownMove(abs, pct, decimals)];
  return [seg(changeText(abs, pct, decimals), tone), seg(` ${when}`, 'muted')];
}

// ── one symbol ──────────────────────────────────────────────────────────────

const priceOf = (q: Quote) => withUnit(formatPrice(q.price, q.decimals), unitOf(q));
const closesOf = (q: Quote, range: FinanceRange) => q.series.find((s) => s.range === range)?.c ?? [];

function quoteLines(d: QuoteDisplay, width: number, now: number): FinanceLine[] {
  const { range } = d;
  const [q] = d.quotes;
  const change = rangeChange(q, range);
  const changed = change
    ? changeLine(change.abs, change.pct, q.decimals, changeWhen(range, q, d.at, now))
    : [seg(noChangeText(range, closesOf(q, range).length > 0), 'muted')];
  const tone = change ? MOVE_TONE[shownMove(change.abs, change.pct, q.decimals)] : 'muted';
  const chart = brailleChart(closesOf(q, range), width - CHART_INDENT, CHART_ROWS);
  return [
    ...header({ ...q, price: priceOf(q) }, width),
    ...changeAndYear(changed, yearOf(q.price, q.decimals, q), width),
    ...chart.map((row) => [seg(' '.repeat(CHART_INDENT)), seg(row, tone)]),
  ];
}

function quoteSentences(d: QuoteDisplay, now: number): string[] {
  const { range } = d;
  const [q] = d.quotes;
  const change = rangeChange(q, range);
  const when = spokenChangeWhen(range, q, d.at, now);
  const ends = lowAndHigh(q, range);
  const state = STATE_WORD[q.state];
  const price = (n: number) => formatPrice(n, q.decimals);
  const sentences = [
    `${q.name} (${q.symbol}), ${q.exchange}${state ? `, ${state}` : ''}: ${priceOf(q)}.`,
    change
      ? changeSentence(change.abs, change.pct, q.decimals, when)
      : `${noChangeText(range, closesOf(q, range).length > 0)}.`,
  ];
  if (ends) sentences.push(`${capitalized(when)}: from a low of ${price(ends.low)} to a high of ${price(ends.high)}.`);
  sentences.push(...yearSentence(yearOf(q.price, q.decimals, q)));
  return sentences;
}

const changeSentence = (abs: number, pct: number, decimals: number, when: string) =>
  capitalized(`${spokenMove(shownMove(abs, pct, decimals), changeSize(abs, pct, decimals))} ${when}.`);

const yearSentence = (r: YearRange | undefined) =>
  r ? [`52-week range: ${formatPrice(r.low, r.decimals)} to ${formatPrice(r.high, r.decimals)}.`] : [];

// ── a comparison ────────────────────────────────────────────────────────────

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
    return { q, pct, move: pct === undefined ? 'flat' : shownMove(pct, pct, 2) };
  });
}

/**
 * A row a symbol: symbol, name, price, change and a bar. On a narrow terminal the name goes first, then the bar, then
 * the price; the symbol and its change always stay.
 */
function comparisonLines(d: QuoteDisplay, width: number, now: number): FinanceLine[] {
  const rows = comparedQuotes(d);
  const changes = rows.map(({ pct, move }) => (pct === undefined ? NO_HISTORY : withGlyph(move, signedPercent(pct))));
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
    line.push(gap, seg(padStart(changes[i], changeW), MOVE_TONE[move]));
    if (barRoom >= BAR_MIN && pct !== undefined) line.push(gap, ...changeBar(pct, lo, hi, barRoom, MOVE_TONE[move]));
    return line;
  });
  return [[seg(`Percent change, ${comparedWhen(d.range, d.quotes, d.at, now)}`, 'muted')], ...drawn];
}

function comparisonSentences(d: QuoteDisplay, now: number): string[] {
  const rows = comparedQuotes(d).map(({ q, pct, move }) => {
    const change = pct === undefined ? NO_HISTORY : spokenMove(move, signedPercent(pct));
    return `${q.name} (${q.symbol}): ${priceOf(q)}, ${change}.`;
  });
  return [`Percent change, ${comparedWhen(d.range, d.quotes, d.at, now)}.`, ...rows];
}

// ── a company ───────────────────────────────────────────────────────────────

interface Fact {
  label: string;
  value: string;
}

/** The figures Yahoo gave, each with its label and as it is written. */
function factsOf(d: CompanyDisplay): Fact[] {
  return COMPANY_FACTS.flatMap(({ key, label, format }) => {
    const n = d.facts[key];
    return n === undefined ? [] : [{ label, value: format(n) }];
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
  const change = companyChange(d);
  return {
    ...change,
    price: `${formatPrice(d.price, change.decimals)} ${d.currency}`,
    year: yearOf(d.price, change.decimals, d.facts),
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
  if (d.years.length)
    lines.push([seg(periodsTitle('years', d.financialCurrency), 'muted')], ...yearLines(d.years, width));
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
  if (d.years.length) sentences.push(`${periodsTitle('years', d.financialCurrency)}.`);
  sentences.push(...d.years.map((y) => `${periodText(y)}.`));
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

function drawnLines(d: FinanceDisplay, width: number, now: number): FinanceLine[] {
  if (d.kind === 'company') return companyLines(d, width);
  return d.quotes.length === 1 ? quoteLines(d, width, now) : comparisonLines(d, width, now);
}

function sentences(d: FinanceDisplay, now: number): string[] {
  if (d.kind === 'company') return companySentences(d);
  return d.quotes.length === 1 ? quoteSentences(d, now) : comparisonSentences(d, now);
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
    return [...sentences(d, opts.now), `${timeText(d, opts.now)}.`]
      .flatMap((s) => wrappedLines(s, width))
      .map((s) => cutLine([seg(s)], width));
  const drawn = Math.min(CARD_MAX, width);
  const lines = [...drawnLines(d, drawn, opts.now), [seg(timeText(d, opts.now), 'faint')]];
  return lines.map((line) => cutLine(line, drawn));
}
