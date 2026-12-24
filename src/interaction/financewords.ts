/**
 * The words the finance tools' three readers share: the terminal's card (src/ui/financelines.ts), the page's
 * (web/src/finance.ts) and the model's text (src/tools/finance). Each lays out its own lines and sentences, but a
 * label, a format, or what counts as a move is decided here once, so the three cannot say different things of one price.
 *
 * Dependency-light like ./finance, because the page imports it: no zod, no Node built-ins, no React and no Ink.
 */

import {
  type CompanyDisplay,
  type CompanyFacts,
  type CompanyPeriod,
  companyDecimals,
  type FinanceRange,
  formatBig,
  formatPrice,
  marketZone,
  type PriceSeries,
  type Quote,
} from './finance';

/** Words made ready to start a sentence. */
export const capitalized = (text: string): string => text[0].toUpperCase() + text.slice(1);

// ── a move ──────────────────────────────────────────────────────────────────

/** Which way a price went. */
export type Move = 'up' | 'down' | 'flat';

/** The way a number points: `flat` for zero. For a price and its percentage together use shownMove. */
export function moveOf(n: number): Move {
  if (n === 0) return 'flat';
  return n > 0 ? 'up' : 'down';
}

/** The arrow before a move, so colour never says it alone; a price that did not move has none. */
export const MOVE_GLYPH: Record<Move, string> = { up: '▲', down: '▼', flat: '' };

/** The word for a move, in sentences and in the model's text. */
export const MOVE_WORD: Record<Move, string> = { up: 'up', down: 'down', flat: 'unchanged' };

/** Which way a price moved, judged by the digits shown: a move that prints as zeros is no move. */
export function shownMove(abs: number, pct: number, decimals: number): Move {
  const isStill = !Number(abs.toFixed(decimals)) && !Number(pct.toFixed(2));
  return moveOf(isStill ? 0 : abs);
}

/** A percentage with two decimals and its sign: "+0.26%", "-1.40%"; "0.00%" when it rounds to nothing. */
export const signedPercent = (pct: number): string => `${Number(pct.toFixed(2)) > 0 ? '+' : ''}${formatPrice(pct, 2)}%`;

/** "0.89 (+0.26%)": the size of a move without its direction, which a glyph or a word before it gives. */
export const changeSize = (abs: number, pct: number, decimals: number): string =>
  `${formatPrice(Math.abs(abs), decimals)} (${signedPercent(pct)})`;

/** The size of a move after its arrow, as a card draws it: "▲ +50.00%". */
export const withGlyph = (move: Move, size: string): string => (move === 'flat' ? size : `${MOVE_GLYPH[move]} ${size}`);

/** The size of a move after its word, as a sentence says it: "up 0.89 (+0.26%)", and "unchanged" alone. */
export const spokenMove = (move: Move, size: string): string =>
  move === 'flat' ? MOVE_WORD.flat : `${MOVE_WORD[move]} ${size}`;

/** A change in price as a card draws it: "▲ 0.89 (+0.26%)". */
export const changeText = (abs: number, pct: number, decimals: number): string =>
  withGlyph(shownMove(abs, pct, decimals), changeSize(abs, pct, decimals));

// ── what it is over ─────────────────────────────────────────────────────────

/** What tells which day and year a quote's change belongs to. */
type Dated = Pick<Quote, 'state' | 'marketTime' | 'zone'>;

/** Which session a day's change is from: today's, the one before it, or that of a day that has since passed. */
export type Session = 'today' | 'last' | 'past';

/** A moment's calendar day in a time zone, to compare with another's. */
const dayIn = (ms: number, timeZone: string): string =>
  new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).format(ms);

/** A moment's year in a time zone: "2026". */
export const yearIn = (ms: number, timeZone: string): string =>
  new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(ms);

/** Whether a card fetched at `at` is being read on a later day of the quote's market. */
function isLaterDay(q: Pick<Quote, 'zone'>, at: number, now: number): boolean {
  const zone = marketZone(q);
  return now > at && dayIn(now, zone) !== dayIn(at, zone);
}

/**
 * The session a quote's day change is from, for a card fetched at `at` and read at `now`, by the days of its market. An
 * open market is not enough for `today`: a halted or little traded share keeps an old price.
 */
export function sessionOf(q: Dated, at: number, now: number): Session {
  if (isLaterDay(q, at, now)) return 'past';
  const zone = marketZone(q);
  const isTrading = q.state === 'open' || q.state === 'post';
  return isTrading && dayIn(q.marketTime, zone) === dayIn(at, zone) ? 'today' : 'last';
}

const SESSION_WORDS: Record<Session, string> = { today: 'today', last: 'last session', past: 'that day' };

/** What a market's state adds to a card; an open market's price needs nothing said. */
export const STATE_WORD: Record<Quote['state'], string | undefined> = {
  open: undefined,
  pre: 'pre-market',
  post: 'after hours',
  closed: 'closed',
};

/** Each range in words. Not `1d`, and `ytd` only while it is that year: their words depend on the day (changeWhen). */
export const RANGE_WORDS: Record<Exclude<FinanceRange, '1d'>, string> = {
  '5d': '5 days',
  '1mo': '1 month',
  '6mo': '6 months',
  ytd: 'this year',
  '1y': '1 year',
  '5y': '5 years',
  max: 'all time',
};

/**
 * What a change is over, beside its number: "1 year". `at` is when the quote was fetched and `now` when it is read, so a
 * card opened again later says "that day" and "in 2026" rather than "today" and "this year".
 */
export function changeWhen(range: FinanceRange, q: Dated, at: number, now: number): string {
  if (range === '1d') return SESSION_WORDS[sessionOf(q, at, now)];
  if (range !== 'ytd') return RANGE_WORDS[range];
  const year = yearIn(at, marketZone(q));
  return year === yearIn(now, marketZone(q)) ? RANGE_WORDS.ytd : `in ${year}`;
}

/** The same in a sentence: "over 1 year", but "this year", "all time" and "today" as they are. */
export function spokenChangeWhen(range: FinanceRange, q: Dated, at: number, now: number): string {
  const when = changeWhen(range, q, at, now);
  return range === '1d' || range === 'ytd' || range === 'max' ? when : `over ${when}`;
}

/**
 * What compared symbols' changes are over. One line speaks for them all, so the first symbol's market says whether the
 * day or the year has passed, as it dates their chart. On the day itself it can be both, a stock's Friday and bitcoin's
 * today.
 */
export function comparedWhen(range: FinanceRange, quotes: readonly Dated[], at: number, now: number): string {
  if (range !== '1d' || isLaterDay(quotes[0], at, now)) return changeWhen(range, quotes[0], at, now);
  const whens = new Set(quotes.map((q) => changeWhen(range, q, at, at)));
  return whens.size > 1 ? 'today or last session' : [...whens].join();
}

/** What a company's change is over. Its card does not say whether the market is open, so this names no day. */
export const SINCE_CLOSE = 'since last close';

/**
 * What stands in a change's place when there is nothing to measure it from. A longer range that has a series
 * (`hasSeries`) does have a history: its first close was zero, as a future's can be.
 */
export function noChangeText(range: FinanceRange, hasSeries: boolean): string {
  if (range === '1d') return 'No previous close to compare with';
  return hasSeries ? 'No starting price to compare with' : `No price history for ${RANGE_WORDS[range]}`;
}

/** What stands in a compared symbol's change's place when there is nothing to measure it from. */
export const NO_HISTORY = 'no history';

// ── the unit ────────────────────────────────────────────────────────────────

/** The currency to write after a quote's price, or undefined for an index: its level is in points, not in money. */
export const unitOf = (q: Pick<Quote, 'asset' | 'currency'>): string | undefined =>
  q.asset === 'index' ? undefined : q.currency;

/** A written price with its unit after it, when it has one: "342.43 USD", "7,428.41". */
export const withUnit = (price: string, unit: string | undefined): string => (unit ? `${price} ${unit}` : price);

// ── lows and highs ──────────────────────────────────────────────────────────

/** The two ends of a span of prices. */
export interface LowAndHigh {
  low: number;
  high: number;
}

/** Whether a series' first point is from a year before its second's, on the calendar of the quote's market. */
function startsLastYear(q: Pick<Quote, 'zone'>, { t }: PriceSeries): boolean {
  const zone = marketZone(q);
  return Number(yearIn(t[0] * 1000, zone)) < Number(yearIn(t[1] * 1000, zone));
}

/**
 * The lowest and highest price of a range: the day's own on `1d` when both are known, else its closes'. A `ytd` series
 * starts at last year's final close, which the change is measured from but which is no price of this year, so it is left
 * out while two or more are left. The series of a share listed this year has no such close, and keeps its first.
 */
export function lowAndHigh(q: Quote, range: FinanceRange): LowAndHigh | undefined {
  if (range === '1d' && q.dayLow !== undefined && q.dayHigh !== undefined) return { low: q.dayLow, high: q.dayHigh };
  const series = q.series.find((s) => s.range === range);
  if (!series) return undefined;
  const closes = range === 'ytd' && series.c.length > 2 && startsLastYear(q, series) ? series.c.slice(1) : series.c;
  return closes.length ? { low: Math.min(...closes), high: Math.max(...closes) } : undefined;
}

/** The 52-week range, or undefined when an end is missing or there is nothing between them. */
export function yearRange({ yearLow, yearHigh }: { yearLow?: number; yearHigh?: number }): LowAndHigh | undefined {
  if (yearLow === undefined || yearHigh === undefined || yearHigh <= yearLow) return undefined;
  return { low: yearLow, high: yearHigh };
}

// ── a company ───────────────────────────────────────────────────────────────

const ratio = (n: number) => formatPrice(n, 2);
/** A fraction as a percentage with two decimals, signed only when it is below zero: 0.003 is "0.30%". */
const percent = (fraction: number) => `${formatPrice(fraction * 100, 2)}%`;

/** A company's figures in the order they are listed, each with its label and how it is written. */
export const COMPANY_FACTS: readonly {
  key: Exclude<keyof CompanyFacts, 'yearLow' | 'yearHigh'>;
  label: string;
  format: (n: number) => string;
}[] = [
  { key: 'marketCap', label: 'Market cap', format: formatBig },
  { key: 'pe', label: 'P/E', format: ratio },
  { key: 'forwardPe', label: 'Forward P/E', format: ratio },
  { key: 'eps', label: 'EPS', format: ratio },
  { key: 'dividendYield', label: 'Dividend yield', format: percent },
  { key: 'beta', label: 'Beta', format: ratio },
  { key: 'profitMargin', label: 'Profit margin', format: percent },
  { key: 'revenueGrowth', label: 'Revenue growth', format: (n) => signedPercent(n * 100) },
];

/** How far a company's share price is from its last close, and the digits its price is written with. */
export function companyChange(d: Pick<CompanyDisplay, 'price' | 'previousClose' | 'currency'>): {
  abs: number;
  pct: number;
  decimals: number;
} {
  const abs = d.price - d.previousClose;
  return { abs, pct: (abs / d.previousClose) * 100, decimals: companyDecimals(d) };
}

/** The title of a company's years or quarters: "Revenue and earnings by year, USD". */
export const periodsTitle = (periods: 'years' | 'quarters', currency?: string): string =>
  `Revenue and earnings by ${periods === 'years' ? 'year' : 'quarter'}${currency ? `, ${currency}` : ''}`;

/** One year or quarter: "2024: revenue 391.04B, earnings 93.74B", with the currency after each amount when given. */
export function periodText(p: CompanyPeriod, currency?: string): string {
  const amount = (n: number) => `${formatBig(n)}${currency ? ` ${currency}` : ''}`;
  return `${p.label}: revenue ${amount(p.revenue)}, earnings ${amount(p.earnings)}`;
}
