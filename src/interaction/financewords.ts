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
  currencyDecimals,
  type FinanceRange,
  formatBig,
  formatPrice,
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

/** Whether the price is still from the session before: on a Sunday it is Friday's, and before the open yesterday's. */
export const isLastSession = (state: Quote['state']): boolean => state === 'closed' || state === 'pre';

/** What a market's state adds to a card; an open market's price needs nothing said. */
export const STATE_WORD: Record<Quote['state'], string | undefined> = {
  open: undefined,
  pre: 'pre-market',
  post: 'after hours',
  closed: 'closed',
};

/** Each range in words. Not `1d`, whose words depend on the market: see changeWhen. */
export const RANGE_WORDS: Record<Exclude<FinanceRange, '1d'>, string> = {
  '5d': '5 days',
  '1mo': '1 month',
  '6mo': '6 months',
  ytd: 'this year',
  '1y': '1 year',
  '5y': '5 years',
  max: 'all time',
};

/** What a change is over, beside its number: "1 year". A day is today only where the market has opened today. */
export function changeWhen(range: FinanceRange, state: Quote['state']): string {
  if (range !== '1d') return RANGE_WORDS[range];
  return isLastSession(state) ? 'last session' : 'today';
}

/** The same in a sentence: "over 1 year", but "this year", "all time" and "today" as they are. */
export function spokenChangeWhen(range: FinanceRange, state: Quote['state']): string {
  const when = changeWhen(range, state);
  return range === '1d' || range === 'ytd' || range === 'max' ? when : `over ${when}`;
}

/** What compared symbols' changes are over: on `1d` it can be both days, a stock's Friday and bitcoin's today. */
export function comparedWhen(range: FinanceRange, quotes: readonly Pick<Quote, 'state'>[]): string {
  const whens = new Set(quotes.map((q) => changeWhen(range, q.state)));
  return whens.size > 1 ? 'today or last session' : [...whens].join();
}

/** What a company's change is over. Its card does not say whether the market is open, so this names no day. */
export const SINCE_CLOSE = 'since last close';

/** What stands in a change's place when there is nothing to measure it from. */
export const noChangeText = (range: FinanceRange): string =>
  range === '1d' ? 'No previous close to compare with' : `No price history for ${RANGE_WORDS[range]}`;

/** What stands in a compared symbol's change's place when there is nothing to measure it from. */
export const NO_HISTORY = 'no history';

// ── lows and highs ──────────────────────────────────────────────────────────

/** The two ends of a span of prices. */
export interface LowAndHigh {
  low: number;
  high: number;
}

/** The lowest and highest price of a range: the day's own on `1d` when both are known, else its closes'. */
export function lowAndHigh(q: Quote, range: FinanceRange): LowAndHigh | undefined {
  if (range === '1d' && q.dayLow !== undefined && q.dayHigh !== undefined) return { low: q.dayLow, high: q.dayHigh };
  const closes = q.series.find((s) => s.range === range)?.c;
  return closes?.length ? { low: Math.min(...closes), high: Math.max(...closes) } : undefined;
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
  return { abs, pct: (abs / d.previousClose) * 100, decimals: currencyDecimals(d.currency) };
}

/** The title of a company's years or quarters: "Revenue and earnings by year, USD". */
export const periodsTitle = (periods: 'years' | 'quarters', currency?: string): string =>
  `Revenue and earnings by ${periods === 'years' ? 'year' : 'quarter'}${currency ? `, ${currency}` : ''}`;

/** One year or quarter: "2024: revenue 391.04B, earnings 93.74B", with the currency after each amount when given. */
export function periodText(p: CompanyPeriod, currency?: string): string {
  const amount = (n: number) => `${formatBig(n)}${currency ? ` ${currency}` : ''}`;
  return `${p.label}: revenue ${amount(p.revenue)}, earnings ${amount(p.earnings)}`;
}
