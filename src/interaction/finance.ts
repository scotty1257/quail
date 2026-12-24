/**
 * The prices or company figures a finance result carries beside its text, for the card the clients draw under the tool
 * row. Like the forecast (src/interaction/weather.ts) it is for the people reading the transcript, never for the model:
 * the text is all the model sees, so the request and the cached prefix are the same bytes with or without it.
 *
 * Front-end-neutral and dependency-light, because the page imports it: no zod and no Node built-ins. The number
 * formats live here too, so the terminal and the page write the same price the same way.
 */

import { isPlainLine, plainLabel } from './plainline';
import { isWeatherDate as isCalendarDate } from './weather';

/** A span of time a price chart covers, in Yahoo's own names. */
export type FinanceRange = '1d' | '5d' | '1mo' | '6mo' | 'ytd' | '1y' | '5y' | 'max';
/** Every range, shortest first. */
export const FINANCE_RANGES: readonly FinanceRange[] = ['1d', '5d', '1mo', '6mo', 'ytd', '1y', '5y', 'max'];

/** What kind of thing a symbol is. */
export type AssetKind = 'stock' | 'etf' | 'fund' | 'index' | 'future' | 'currency' | 'crypto';
/** Every kind of asset. */
export const ASSET_KINDS: readonly AssetKind[] = ['stock', 'etf', 'fund', 'index', 'future', 'currency', 'crypto'];

/** Whether the market was trading when the price was fetched. */
export type MarketState = 'open' | 'pre' | 'post' | 'closed';
/** Every state of a market. */
export const MARKET_STATES: readonly MarketState[] = ['open', 'pre', 'post', 'closed'];

/** The most points one series holds: more than a card has columns or pixels to show. */
export const FINANCE_MAX_POINTS = 300;
/** The most symbols one card compares. */
export const FINANCE_MAX_QUOTES = 4;
/** The most series one quote carries: the page's four range tabs and the range that was asked for. */
export const FINANCE_MAX_SERIES = 5;
/** The most years, and the most quarters, a company card shows. */
export const FINANCE_MAX_PERIODS = 4;
/** The most digits after the decimal point. */
export const FINANCE_MAX_DECIMALS = 6;
/** The longest name (never empty), sector, industry or country, in UTF-16 units, as a map label is measured. */
export const FINANCE_MAX_NAME = 80;
/** The longest exchange name or period label; neither may be empty. */
export const FINANCE_MAX_EXCHANGE = 40;
/** The longest description of a company. */
export const FINANCE_MAX_SUMMARY = 600;
/**
 * The last millisecond a JS Date holds. A later time is a finite number too, but `Intl` throws on it and a Date's fields
 * are NaN, so one saved with a conversation would break the page each time it is opened.
 */
export const FINANCE_MAX_TIME = 8.64e15;
/** The same moment in seconds, which a series' times are in. They can also be this far before 1970. */
export const FINANCE_MAX_SECONDS = FINANCE_MAX_TIME / 1000;
/** The longest website address, the same as a source's (SOURCE_URL_MAX). */
export const FINANCE_MAX_URL = 2048;
/** A symbol as Yahoo writes it: AAPL, 7203.T, ^GSPC, GC=F, BRK-B. */
export const FINANCE_SYMBOL_PATTERN = /^[A-Z0-9.^=-]{1,16}$/;
/** A currency code. Small letters count: Yahoo prices London shares in GBp, which is pence. */
export const FINANCE_CURRENCY_PATTERN = /^[A-Za-z]{3,4}$/;
/** An IANA time zone's name: UTC, Asia/Tokyo, America/Argentina/Buenos_Aires. */
export const FINANCE_ZONE_PATTERN = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;
/** The longest time zone name; the longest real one is half of it. */
export const FINANCE_MAX_ZONE = 64;

/**
 * Closing prices over a range: `t` in seconds since 1970, within FINANCE_MAX_SECONDS, and `c`, the same length, 2 to
 * FINANCE_MAX_POINTS.
 */
export interface PriceSeries {
  range: FinanceRange;
  t: number[];
  c: number[];
}

/** One symbol's price. Only a future's prices may be zero or below, as oil's was in April 2020. */
export interface Quote {
  symbol: string;
  name: string;
  exchange: string;
  asset: AssetKind;
  currency: string;
  /** How many digits after the point its prices are written with (Yahoo's priceHint): 0 for yen, 4 for EUR/USD. */
  decimals: number;
  price: number;
  previousClose: number;
  /** The price's own time, ms since 1970, at most FINANCE_MAX_TIME. */
  marketTime: number;
  /** The exchange's IANA time zone, which its daily closes are dated in: read it with marketZone. */
  zone?: string;
  state: MarketState;
  dayLow?: number;
  dayHigh?: number;
  yearLow?: number;
  yearHigh?: number;
  volume?: number;
  /** Empty when no range had two closes to draw: the card then shows its numbers without a chart. */
  series: PriceSeries[];
}

/** What a quote result shows on a card: one symbol, or up to FINANCE_MAX_QUOTES compared over the asked `range`. */
export interface QuoteDisplay {
  kind: 'quote';
  /** When it was fetched, ms since 1970, at most FINANCE_MAX_TIME, so a reopened conversation can say how old it is. */
  at: number;
  range: FinanceRange;
  quotes: Quote[];
}

/** A company's revenue and earnings in one year or quarter. A loss is earnings below zero. */
export interface CompanyPeriod {
  label: string;
  revenue: number;
  earnings: number;
}

/** A company's figures, each there only when Yahoo gave it. Yields, margins and growth are fractions: 0.27 is 27%. */
export interface CompanyFacts {
  marketCap?: number;
  pe?: number;
  forwardPe?: number;
  eps?: number;
  dividendYield?: number;
  beta?: number;
  profitMargin?: number;
  revenueGrowth?: number;
  yearLow?: number;
  yearHigh?: number;
}

/** What a company result shows on a card. */
export interface CompanyDisplay {
  kind: 'company';
  /** When it was fetched, ms since 1970 and at most FINANCE_MAX_TIME. */
  at: number;
  symbol: string;
  name: string;
  exchange: string;
  currency: string;
  price: number;
  previousClose: number;
  sector?: string;
  industry?: string;
  country?: string;
  employees?: number;
  summary?: string;
  /** An https address. */
  website?: string;
  facts: CompanyFacts;
  /** YYYY-MM-DD. */
  nextEarnings?: string;
  /** The currency of `years` and `quarters`, which can differ from the share price's. */
  financialCurrency?: string;
  years: CompanyPeriod[];
  quarters: CompanyPeriod[];
}

export type FinanceDisplay = QuoteDisplay | CompanyDisplay;

type Check<T> = (v: unknown) => v is T;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(v).every((k) => allowed.includes(k));
const optional =
  <T>(check: Check<T>): Check<T | undefined> =>
  (v): v is T | undefined =>
    v === undefined || check(v);
const oneOf =
  <T extends string>(all: readonly T[]): Check<T> =>
  (v): v is T =>
    all.some((one) => one === v);

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPositive = (v: unknown): v is number => isNumber(v) && v > 0;
const isAmount = (v: unknown): v is number => isNumber(v) && v >= 0;
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && isAmount(v);
/** A moment in milliseconds that a Date holds, from 1970 on. */
const isTime = (v: unknown): v is number => isCount(v) && v <= FINANCE_MAX_TIME;
/** Whether a series' time, in seconds, is one a Date holds. */
export const isFinanceSeconds = (v: unknown): v is number => isNumber(v) && Math.abs(v) <= FINANCE_MAX_SECONDS;
const isDecimals = (v: unknown): v is number => isCount(v) && v <= FINANCE_MAX_DECIMALS;
const isRange = oneOf(FINANCE_RANGES);
const isAsset = oneOf(ASSET_KINDS);
const isState = oneOf(MARKET_STATES);
const isSymbol = (v: unknown): v is string => typeof v === 'string' && FINANCE_SYMBOL_PATTERN.test(v);
const isCurrency = (v: unknown): v is string => typeof v === 'string' && FINANCE_CURRENCY_PATTERN.test(v);
/** Whether a value is written as a time zone. Intl may still not know it, and marketZone allows for that. */
export const isFinanceZone = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= FINANCE_MAX_ZONE && FINANCE_ZONE_PATTERN.test(v);
const isName = (v: unknown): v is string => isPlainLine(v, FINANCE_MAX_NAME) && v !== '';
/** A company's sector, industry or country. */
const isDetail = (v: unknown): v is string => isPlainLine(v, FINANCE_MAX_NAME);
/** An exchange's name, or the label of a year or a quarter. */
const isShortLabel = (v: unknown): v is string => isPlainLine(v, FINANCE_MAX_EXCHANGE) && v !== '';
const isSummary = (v: unknown): v is string => isPlainLine(v, FINANCE_MAX_SUMMARY);

/**
 * Whether an address can be the card's link: https, with no user name or password, because
 * `https://bank.example@evil.example/` reads as one site and goes to another. The hub frame's schema uses it too.
 */
export function isFinanceWebsite(v: unknown): v is string {
  if (!isPlainLine(v, FINANCE_MAX_URL)) return false;
  try {
    const url = new URL(v);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** A copy without the keys whose value is undefined, so an absent figure is absent and not a key holding nothing. */
function withoutUndefined<T extends object>(v: T): T {
  return Object.fromEntries(Object.entries(v).filter(([, value]) => value !== undefined)) as T;
}

/** Every item read by `read`, or undefined when it is not a list of at most `max` or any item is refused. */
function readList<T>(v: unknown, max: number, read: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(v) || v.length > max) return undefined;
  const out: T[] = [];
  for (const item of v) {
    const one = read(item);
    if (one === undefined) return undefined;
    out.push(one);
  }
  return out;
}

function readSeries(v: unknown, isPrice: Check<number>): PriceSeries | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['range', 't', 'c']) || !isRange(v.range)) return undefined;
  const t = readList(v.t, FINANCE_MAX_POINTS, (n) => (isFinanceSeconds(n) ? n : undefined));
  const c = readList(v.c, FINANCE_MAX_POINTS, (n) => (isPrice(n) ? n : undefined));
  if (!t || !c || t.length !== c.length || t.length < 2) return undefined;
  return { range: v.range, t, c };
}

const QUOTE_KEYS = [
  'symbol',
  'name',
  'exchange',
  'asset',
  'currency',
  'decimals',
  'price',
  'previousClose',
  'marketTime',
  'zone',
  'state',
  'dayLow',
  'dayHigh',
  'yearLow',
  'yearHigh',
  'volume',
  'series',
] as const;

function readQuote(v: unknown): Quote | undefined {
  if (!isRecord(v) || !onlyKeys(v, QUOTE_KEYS)) return undefined;
  const { symbol, name, exchange, asset, currency, decimals, price, previousClose, marketTime, zone, state } = v;
  const { dayLow, dayHigh, yearLow, yearHigh, volume } = v;
  if (!isSymbol(symbol) || !isName(name) || !isShortLabel(exchange) || !isAsset(asset)) return undefined;
  if (!isCurrency(currency) || !isDecimals(decimals) || !isTime(marketTime) || !isState(state)) return undefined;
  if (!optional(isFinanceZone)(zone)) return undefined;
  const isPrice = asset === 'future' ? isNumber : isPositive;
  const isBound = optional(isPrice);
  if (!isPrice(price) || !isPrice(previousClose) || !isBound(dayLow) || !isBound(dayHigh)) return undefined;
  if (!isBound(yearLow) || !isBound(yearHigh) || !optional(isAmount)(volume)) return undefined;
  const series = readList(v.series, FINANCE_MAX_SERIES, (one) => readSeries(one, isPrice));
  if (!series) return undefined;
  return withoutUndefined<Quote>({
    symbol,
    name,
    exchange,
    asset,
    currency,
    decimals,
    price,
    previousClose,
    marketTime,
    zone,
    state,
    dayLow,
    dayHigh,
    yearLow,
    yearHigh,
    volume,
    series,
  });
}

function readQuoteDisplay(v: Record<string, unknown>): QuoteDisplay | undefined {
  if (!onlyKeys(v, ['kind', 'at', 'range', 'quotes']) || !isTime(v.at) || !isRange(v.range)) return undefined;
  const quotes = readList(v.quotes, FINANCE_MAX_QUOTES, readQuote);
  return quotes?.length ? { kind: 'quote', at: v.at, range: v.range, quotes } : undefined;
}

/** What each figure must be: any finite number, except that the 52-week range is made of prices. */
const FACT_CHECKS: Record<keyof CompanyFacts, Check<number>> = {
  marketCap: isNumber,
  pe: isNumber,
  forwardPe: isNumber,
  eps: isNumber,
  dividendYield: isNumber,
  beta: isNumber,
  profitMargin: isNumber,
  revenueGrowth: isNumber,
  yearLow: isPositive,
  yearHigh: isPositive,
};

function readFacts(v: unknown): CompanyFacts | undefined {
  if (!isRecord(v) || !onlyKeys(v, Object.keys(FACT_CHECKS))) return undefined;
  const valid = Object.entries(FACT_CHECKS).every(([key, check]) => optional(check)(v[key]));
  return valid ? withoutUndefined(v as CompanyFacts) : undefined;
}

function readPeriod(v: unknown): CompanyPeriod | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['label', 'revenue', 'earnings'])) return undefined;
  const { label, revenue, earnings } = v;
  if (!isShortLabel(label) || !isNumber(revenue) || !isNumber(earnings)) return undefined;
  return { label, revenue, earnings };
}

const COMPANY_KEYS = [
  'kind',
  'at',
  'symbol',
  'name',
  'exchange',
  'currency',
  'price',
  'previousClose',
  'sector',
  'industry',
  'country',
  'employees',
  'summary',
  'website',
  'facts',
  'nextEarnings',
  'financialCurrency',
  'years',
  'quarters',
] as const;

function readCompanyDisplay(v: Record<string, unknown>): CompanyDisplay | undefined {
  if (!onlyKeys(v, COMPANY_KEYS)) return undefined;
  const { at, symbol, name, exchange, currency, price, previousClose } = v;
  const { sector, industry, country, employees, summary, website, nextEarnings, financialCurrency } = v;
  if (!isTime(at) || !isSymbol(symbol) || !isName(name) || !isShortLabel(exchange)) return undefined;
  if (!isCurrency(currency) || !isPositive(price) || !isPositive(previousClose)) return undefined;
  const isOptionalDetail = optional(isDetail);
  if (!isOptionalDetail(sector) || !isOptionalDetail(industry) || !isOptionalDetail(country)) return undefined;
  if (!optional(isCount)(employees) || !optional(isSummary)(summary) || !optional(isFinanceWebsite)(website))
    return undefined;
  if (!optional(isCalendarDate)(nextEarnings) || !optional(isCurrency)(financialCurrency)) return undefined;
  const facts = readFacts(v.facts);
  const years = readList(v.years, FINANCE_MAX_PERIODS, readPeriod);
  const quarters = readList(v.quarters, FINANCE_MAX_PERIODS, readPeriod);
  if (!facts || !years || !quarters) return undefined;
  return withoutUndefined<CompanyDisplay>({
    kind: 'company',
    at,
    symbol,
    name,
    exchange,
    currency,
    price,
    previousClose,
    sector,
    industry,
    country,
    employees,
    summary,
    website,
    facts,
    nextEarnings,
    financialCurrency,
    years,
    quarters,
  });
}

/**
 * The prices or company a frame, a saved message or a tool result carries, as a fresh copy, or undefined when any part
 * of it is not exactly a FinanceDisplay. It fails closed, as readWeatherDisplay does: an unknown key, a number that is
 * not finite, a label with a control character or a website that is not https means no card at all, never a repaired
 * one, because the clients draw what this returns.
 */
export function readFinanceDisplay(value: unknown): FinanceDisplay | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === 'quote') return readQuoteDisplay(value);
  if (value.kind === 'company') return readCompanyDisplay(value);
  return undefined;
}

/**
 * The card for a quote result, with names and exchanges made plain labels. Undefined when any value is one the reader
 * refuses, so what the tool attaches is what a client will accept.
 */
export function buildQuoteDisplay(input: {
  at: number;
  range: FinanceRange;
  quotes: Quote[];
}): QuoteDisplay | undefined {
  const quotes = input.quotes.map((q) => ({
    ...q,
    name: plainLabel(q.name, FINANCE_MAX_NAME),
    exchange: plainLabel(q.exchange, FINANCE_MAX_EXCHANGE),
  }));
  const display = readFinanceDisplay({ ...input, kind: 'quote', quotes });
  return display?.kind === 'quote' ? display : undefined;
}

/**
 * The card for a company result, with its text made plain and cut to length. Undefined when any value is one the reader
 * refuses, an http website included: leaving that out is the caller's choice to make.
 */
export function buildCompanyDisplay(input: Omit<CompanyDisplay, 'kind'>): CompanyDisplay | undefined {
  const label = (text: string | undefined, max: number) => (text === undefined ? undefined : plainLabel(text, max));
  const display = readFinanceDisplay({
    ...input,
    kind: 'company',
    name: plainLabel(input.name, FINANCE_MAX_NAME),
    exchange: plainLabel(input.exchange, FINANCE_MAX_EXCHANGE),
    sector: label(input.sector, FINANCE_MAX_NAME),
    industry: label(input.industry, FINANCE_MAX_NAME),
    country: label(input.country, FINANCE_MAX_NAME),
    summary: label(input.summary, FINANCE_MAX_SUMMARY),
  });
  return display?.kind === 'company' ? display : undefined;
}

/**
 * A series ready for a card: the points Yahoo gave no close for dropped, and the rest thinned evenly to
 * FINANCE_MAX_POINTS, keeping the first and the last. It can come back with fewer than two points, which the reader
 * refuses: leave such a range out.
 */
export function thinSeries(t: number[], c: (number | null)[]): { t: number[]; c: number[] } {
  const points = t.flatMap((time, i) => {
    const close = c[i];
    return isNumber(close) ? [{ time, close }] : [];
  });
  const step = (points.length - 1) / (FINANCE_MAX_POINTS - 1);
  const kept =
    points.length <= FINANCE_MAX_POINTS
      ? points
      : Array.from({ length: FINANCE_MAX_POINTS }, (_, i) => points[Math.round(i * step)]);
  return { t: kept.map((p) => p.time), c: kept.map((p) => p.close) };
}

/**
 * How far a price has moved over a range, `pct` in percent (0.26 is 0.26%): from the previous close on `1d`, as every
 * market page counts a day, else from the range's first close. Undefined when there is no base, or it is zero.
 */
export function rangeChange(q: Quote, range: FinanceRange): { from: number; abs: number; pct: number } | undefined {
  const from = range === '1d' ? q.previousClose : q.series.find((s) => s.range === range)?.c[0];
  if (!from) return undefined;
  const abs = q.price - from;
  // Over the base's size, so a rise from a future's price below zero is still a rise.
  return { from, abs, pct: (abs / Math.abs(from)) * 100 };
}

/**
 * The time zone a quote's daily closes are dated in: a close is stamped at its own market's open, which for Sydney is
 * the evening before in UTC. UTC for a quote with no zone or one Intl does not know, since a name that is well formed
 * can still be nobody's and drawing a card must not throw.
 */
export function marketZone(q: Pick<Quote, 'zone'>): string {
  if (!q.zone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: q.zone });
    return q.zone;
  } catch {
    return 'UTC';
  }
}

/** Written digits without the sign of a tiny fall: it rounds to "-0.00", which reads as a fall of nothing. */
const withoutMinusZero = (text: string) => text.replace(/^-(?=[0.]+$)/, '');

/** A price with exactly `decimals` digits after the point and its thousands grouped: 3565 with 0 is "3,565". */
export function formatPrice(n: number, decimals: number): string {
  const digits = { minimumFractionDigits: decimals, maximumFractionDigits: decimals };
  return withoutMinusZero(n.toLocaleString('en-US', digits));
}

/**
 * How many digits after the point a currency's amounts take: 0 for yen, 2 for dollars. A code that is not a currency's
 * gets 2, Yahoo's own GBp (pence) and USX (US cents) included.
 */
export function currencyDecimals(currency: string): number {
  try {
    const format = new Intl.NumberFormat('en-US', { style: 'currency', currency });
    return format.resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    // Intl refuses a code that is not three letters (USDT).
    return 2;
  }
}

/** Yahoo's floats carry noise: a price this close to a whole number is one. */
const WHOLE_WITHIN = 1e-6;

/**
 * Whether a share's prices are written with no digits after the point: its currency has no smaller unit, and the day's
 * prices are whole. Toyota trades in whole yen, but other Tokyo shares trade in tenths of one, and rounding those would
 * show a day's move as nothing. Leave the 52-week range out of `prices`: Yahoo adjusts it, so it can be in fractions
 * for a share that never trades in them.
 */
export const hasWholePrices = (currency: string, prices: readonly (number | undefined)[]): boolean =>
  currencyDecimals(currency) === 0 &&
  prices.every((n) => n === undefined || Math.abs(n - Math.round(n)) <= WHOLE_WITHIN);

/**
 * How many digits after the point a company's share price is written with. A CompanyDisplay has no `decimals` as a
 * Quote does, so the tools, the terminal and the page all ask this. In fractions of a yen it is 2, which is also what
 * Yahoo hints for a Tokyo share.
 */
export function companyDecimals(d: Pick<CompanyDisplay, 'currency' | 'price' | 'previousClose'>): number {
  if (hasWholePrices(d.currency, [d.price, d.previousClose])) return 0;
  return currencyDecimals(d.currency) || 2;
}

/** A large amount in short, to two digits at most: "4.98T", "391.04B", "-2.1M". Under a million it is written out. */
export function formatBig(n: number): string {
  const notation = Math.abs(n) < 1_000_000 ? 'standard' : 'compact';
  return withoutMinusZero(n.toLocaleString('en-US', { notation, maximumFractionDigits: 2 }));
}
