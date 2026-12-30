/**
 * Yahoo Finance, which needs no key: price charts, symbol search and company figures. It is an unofficial API that can
 * change without notice, so every reply is read as untrusted: a figure that is missing or of the wrong type is left
 * out, and a reply without a price is an error that names Yahoo and says what to try.
 */

import {
  type AssetKind,
  type CompanyDisplay,
  type CompanyPeriod,
  FINANCE_MAX_DECIMALS,
  FINANCE_MAX_EXCHANGE,
  FINANCE_MAX_NAME,
  FINANCE_MAX_PERIODS,
  FINANCE_MAX_SUMMARY,
  type FinanceRange,
  hasWholePrices,
  isFinanceSeconds,
  isFinanceWebsite,
  isFinanceZone,
  type MarketState,
  marketZone,
  type Quote,
  thinSeries,
} from '../../interaction/finance';
import { yearIn } from '../../interaction/financewords';
import { plainLabel } from '../../interaction/plainline';
import { isWeatherDate as isCalendarDate } from '../../interaction/weather';
import { headText } from '../../util/text';

const API = 'https://query1.finance.yahoo.com';
/** Answers 404 and sets the cookie a crumb is issued for. */
const COOKIE_URL = 'https://fc.yahoo.com/';
const TIMEOUT = 20000;
/**
 * Not quail's own User-Agent: checked on 2026-12-23, Yahoo's crumb endpoint answers it with 429 "Too Many Requests"
 * every time, and this one with a crumb.
 */
const BROWSER_USER_AGENT = 'Mozilla/5.0';

/** One symbol's price and its closes over one range, thinned for a card. */
export interface ChartData {
  meta: Omit<Quote, 'series'>;
  t: number[];
  c: number[];
}

/** A symbol Yahoo's search found. */
export interface SymbolMatch {
  symbol: string;
  asset: AssetKind;
  name: string;
}

/** Company figures were asked for something that is not a company, such as gold or an index. */
export class NotACompany extends Error {
  constructor(
    symbol: string,
    /** What it is instead, or undefined for a kind quail does not know. */
    readonly asset: AssetKind | undefined,
  ) {
    super(`${symbol} is not a company, so it has no company figures. Use quote for its price.`);
    this.name = 'NotACompany';
  }
}

/** Yahoo answered with an HTTP error. */
export class YahooRefused extends Error {
  constructor(readonly status: number) {
    super(`Yahoo Finance refused the request (HTTP ${status}). Wait a minute and ask again.`);
    this.name = 'YahooRefused';
  }
}

/** Yahoo's answer is not what it should be. */
export class YahooUnreadable extends Error {
  constructor() {
    super('Yahoo Finance sent an answer quail could not read. Try again, or use web_search.');
    this.name = 'YahooUnreadable';
  }
}

const unreadable = () => new YahooUnreadable();

/** No answer came from Yahoo. */
export class YahooUnreachable extends Error {
  constructor(cause: unknown) {
    super('Could not reach Yahoo Finance. Check the connection and ask again.', { cause });
    this.name = 'YahooUnreachable';
  }
}

/** Yahoo has nothing by this name or symbol. Its own class, so a tool can search for text it had taken as a symbol. */
export class SymbolNotFound extends Error {
  constructor(
    readonly text: string,
    /** The symbol the text was taken to mean, when that is another. */
    tried?: string,
  ) {
    const label = plainLabel(text, FINANCE_MAX_NAME);
    super(`No market symbol found for "${label}"${tried ? ` (tried ${tried})` : ''}. Try the ticker.`);
    this.name = 'SymbolNotFound';
  }
}

/** The value at a path into untrusted JSON, or undefined when any step of it is missing. */
function at(value: unknown, ...path: (string | number)[]): unknown {
  let here = value;
  for (const key of path) {
    if (typeof here !== 'object' || here === null) return undefined;
    here = (here as Record<string | number, unknown>)[key];
  }
  return here;
}
const listAt = (value: unknown, ...path: (string | number)[]): unknown[] => {
  const list = at(value, ...path);
  return Array.isArray(list) ? list : [];
};

const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const positive = (v: unknown): number | undefined => (typeof v === 'number' && v > 0 ? finite(v) : undefined);
const count = (v: unknown): number | undefined => (Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : undefined);
const string = (v: unknown): string => (typeof v === 'string' ? v : '');
/** A plain one-line label, or undefined when there is no text or nothing is left of it once it is cleaned. */
const label = (v: unknown, max = FINANCE_MAX_NAME): string | undefined => plainLabel(string(v), max) || undefined;

const ASSETS = new Map<unknown, AssetKind>([
  ['EQUITY', 'stock'],
  ['ETF', 'etf'],
  ['MUTUALFUND', 'fund'],
  ['INDEX', 'index'],
  ['FUTURE', 'future'],
  ['CURRENCY', 'currency'],
  ['CRYPTOCURRENCY', 'crypto'],
]);

/**
 * What stands in for an exchange: for one Yahoo does not name, since a card must say something there, and for every
 * asset that has none (NO_EXCHANGE).
 */
const ASSET_WORDS: Record<AssetKind, string> = {
  stock: 'Stock',
  etf: 'ETF',
  fund: 'Fund',
  index: 'Index',
  future: 'Future',
  currency: 'Currency',
  crypto: 'Crypto',
};

/**
 * The result of a network step, whose own errors ("fetch failed") say neither who was asked nor what to do. An
 * interrupt from the caller's `signal` passes unchanged, so it is still seen as one.
 */
async function reached<T>(step: Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await step;
  } catch (error) {
    if (signal.aborted) throw error;
    throw new YahooUnreachable(error);
  }
}

function request(url: string, signal: AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
  const answer = fetch(url, {
    headers: { 'User-Agent': BROWSER_USER_AGENT, Accept: '*/*', ...headers },
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]),
  });
  return reached(answer, signal);
}

async function getText(url: string, signal: AbortSignal, headers?: Record<string, string>): Promise<string> {
  const r = await request(url, signal, headers);
  if (!r.ok) throw new YahooRefused(r.status);
  return reached(r.text(), signal);
}

/** GET JSON from Yahoo. Unlike the location tools' getJson, a failure keeps its status, which the crumb's retry reads. */
async function getJson(
  path: string,
  params: Record<string, string>,
  signal: AbortSignal,
  headers?: Record<string, string>,
): Promise<unknown> {
  const text = await getText(`${API}${path}?${new URLSearchParams(params)}`, signal, headers);
  try {
    return JSON.parse(text);
  } catch {
    throw unreadable();
  }
}

/** Yahoo answers 404 for a symbol it does not have; waiting a minute would not help, so say that instead. */
function orNotFound(symbol: string) {
  return (error: unknown): never => {
    throw error instanceof YahooRefused && error.status === 404 ? new SymbolNotFound(symbol) : error;
  };
}

const INTERVALS: Record<FinanceRange, string> = {
  '1d': '5m',
  '5d': '30m',
  '1mo': '1d',
  '6mo': '1d',
  ytd: '1d',
  '1y': '1d',
  '5y': '1wk',
  max: '3mo',
};

/** Whether the market is trading at `now` (ms), from the trading periods of the chart's `currentTradingPeriod`. */
function marketState(periods: unknown, now: number): MarketState {
  const isIn = (name: string) => {
    const start = finite(at(periods, name, 'start'));
    const end = finite(at(periods, name, 'end'));
    return start !== undefined && end !== undefined && start * 1000 <= now && now < end * 1000;
  };
  if (isIn('regular')) return 'open';
  if (isIn('pre')) return 'pre';
  return isIn('post') ? 'post' : 'closed';
}

/**
 * Yesterday's close. Yahoo gives `previousClose` only on short ranges, and `chartPreviousClose` is the close before the
 * whole range: a year ago on `1y`. So on a longer range it is worked out from the day's change, which goes with
 * `fulldayPrice` (after-hours trading included) and not with the regular price.
 */
function previousClose(meta: unknown, range: FinanceRange | ReturnRange, isPrice: (v: unknown) => number | undefined) {
  const given = isPrice(at(meta, 'previousClose'));
  if (given !== undefined) return given;
  const beforeRange = isPrice(at(meta, 'chartPreviousClose'));
  if (range === '1d' && beforeRange !== undefined) return beforeRange;
  const now = finite(at(meta, 'fulldayPrice'));
  const change = finite(at(meta, 'fulldayChange'));
  if (now === undefined || change === undefined) return undefined;
  // Twelve digits: 3638.1 - 19.5 is not quite 3618.6 in floating point.
  return isPrice(Number((now - change).toPrecision(12)));
}

/** What can be bought and sold in whole yen when it is priced in yen. */
const IN_WHOLE_UNITS: ReadonlySet<AssetKind> = new Set(['stock', 'etf', 'fund']);

/** What trades on no one exchange. Yahoo names its own code for a data feed there: CCY, CCC, SNP. */
const NO_EXCHANGE: ReadonlySet<AssetKind> = new Set(['currency', 'crypto', 'index']);

/** The exchange a chart's asset trades on, or its kind when there is none to name. */
function exchangeName(meta: unknown, asset: AssetKind): string {
  if (NO_EXCHANGE.has(asset)) return ASSET_WORDS[asset];
  const named = (key: string) => label(at(meta, key), FINANCE_MAX_EXCHANGE);
  return named('fullExchangeName') ?? named('exchangeName') ?? ASSET_WORDS[asset];
}

type Meta = Omit<Quote, 'series'>;

/**
 * The digits a quote's prices are written with: Yahoo's hint, except that it hints 2 for every Tokyo share, and one that
 * trades in whole yen is written in them, as the company card does. That stops at shares and funds: a pair or an index
 * in yen is a rate or a level, not an amount of yen.
 */
function priceDecimals(q: Omit<Meta, 'decimals'>, hint = 2): number {
  const prices = [q.price, q.previousClose, q.dayLow, q.dayHigh];
  if (IN_WHOLE_UNITS.has(q.asset) && hasWholePrices(q.currency, prices)) return 0;
  return Math.min(hint, FINANCE_MAX_DECIMALS);
}

function readMeta(meta: unknown, range: FinanceRange | ReturnRange): Meta {
  const asset = ASSETS.get(at(meta, 'instrumentType'));
  // Only a future's price can be zero or below. For anything else a zero is Yahoo's way of having no figure.
  const isPrice = asset === 'future' ? finite : positive;
  const price = isPrice(at(meta, 'regularMarketPrice'));
  const seconds = positive(at(meta, 'regularMarketTime'));
  const symbol = label(at(meta, 'symbol'));
  const currency = label(at(meta, 'currency'));
  const zone = at(meta, 'exchangeTimezoneName');
  if (!asset || price === undefined || !isFinanceSeconds(seconds) || !symbol || !currency) throw unreadable();
  const quote: Omit<Meta, 'decimals'> = {
    symbol,
    name: label(at(meta, 'longName')) ?? label(at(meta, 'shortName')) ?? symbol,
    exchange: exchangeName(meta, asset),
    asset,
    currency,
    price,
    // A listing from today has no close before it, and shows as unchanged.
    previousClose: previousClose(meta, range, isPrice) ?? price,
    marketTime: Math.round(seconds * 1000),
    ...(isFinanceZone(zone) ? { zone } : {}),
    // A fund is priced once a day, after the close, and never trades in a session. Yahoo stamps that price anew each
    // morning, so its time cannot show that it is the day before's.
    state: asset === 'fund' ? 'closed' : marketState(at(meta, 'currentTradingPeriod'), Date.now()),
    dayLow: isPrice(at(meta, 'regularMarketDayLow')),
    dayHigh: isPrice(at(meta, 'regularMarketDayHigh')),
    yearLow: isPrice(at(meta, 'fiftyTwoWeekLow')),
    yearHigh: isPrice(at(meta, 'fiftyTwoWeekHigh')),
    volume: count(at(meta, 'regularMarketVolume')),
  };
  return { ...quote, decimals: priceDecimals(quote, count(at(meta, 'priceHint'))) };
}

/** The furthest any time zone is from UTC, in ms. */
const WIDEST_OFFSET = 14 * 3_600_000;

/**
 * How a chart is asked for. This year is asked for by its bounds: Yahoo's own `ytd` starts at the year's first close,
 * which leaves out that session's move, and the `chartPreviousClose` it gives beside it is wrong for a future. From 22
 * December, last year's final close is there whatever days a market was shut. The market's zone is not known until it
 * answers, so around New Year this asks for the earlier of the two years it can be, and sinceLastYear cuts.
 */
function chartParams(range: FinanceRange): Record<string, string> {
  const interval = INTERVALS[range];
  if (range !== 'ytd') return { range, interval };
  const now = Date.now();
  const from = Date.UTC(new Date(now - WIDEST_OFFSET).getUTCFullYear() - 1, 11, 22);
  return { period1: String(from / 1000), period2: String(Math.floor(now / 1000)), interval };
}

/**
 * This year's points and last year's final one before them, or this year's alone for a listing from this year. Both the
 * current year and a point's are read in the market's zone, as the card's words are: at 7 PM on 31 December in New York
 * it is already January in UTC, and Sydney's first session is stamped on 31 December in UTC.
 */
function sinceLastYear<T extends { time: number }>(points: T[], zone: string): T[] {
  const lastYear = String(Number(yearIn(Date.now(), zone)) - 1);
  const final = points.findLastIndex((p) => yearIn(p.time * 1000, zone) === lastYear);
  return points.slice(Math.max(0, final));
}

/**
 * A symbol's price now and its closes over `range`. The series can come back with fewer than two points (before the
 * open, or a listing from today), which no card can chart.
 */
export async function fetchChart(symbol: string, range: FinanceRange, signal: AbortSignal): Promise<ChartData> {
  const path = `/v8/finance/chart/${encodeURIComponent(symbol)}`;
  const body = await getJson(path, chartParams(range), signal).catch(orNotFound(symbol));
  const result = at(body, 'chart', 'result', 0);
  const meta = readMeta(at(result, 'meta'), range);
  const isClose = meta.asset === 'future' ? finite : positive;
  const closes = listAt(result, 'indicators', 'quote', 0, 'close');
  const points = listAt(result, 'timestamp').flatMap((v, i) => {
    const close = isClose(closes[i]);
    return isFinanceSeconds(v) && close !== undefined ? [{ time: v, close }] : [];
  });
  const kept = range === 'ytd' ? sinceLastYear(points, marketZone(meta)) : points;
  const series = thinSeries(
    kept.map((p) => p.time),
    kept.map((p) => p.close),
  );
  return { meta, ...series };
}

/** The ranges a return is read from, each with the fewest days it can reach back: a month can have 28. */
const RETURN_RANGES = [
  ['1mo', 28],
  ['3mo', 89],
  ['6mo', 181],
  ['1y', 365],
  ['2y', 730],
  ['5y', 1825],
  ['10y', 3650],
] as const;
type ReturnRange = (typeof RETURN_RANGES)[number][0];

/** Days a range has to spare, so that the last close before a weekend or a run of holidays is in it. */
const SPARE_DAYS = 10;
const DAY_MS = 86_400_000;

/** The shortest range that covers a day, or the longest there is. */
function returnRange(since: string): ReturnRange {
  const days = (Date.now() - Date.parse(since)) / DAY_MS + SPARE_DAYS;
  return RETURN_RANGES.find(([, reach]) => days <= reach)?.[0] ?? '10y';
}

/** What an investment made of its money between two closes, with dividends and splits in it. */
export interface Return {
  meta: ChartData['meta'];
  /** What one became: 1.02 is a gain of 2%. */
  growth: number;
  /** The day of the last close, in the market's zone. */
  until: string;
}

/**
 * A symbol's return from the end of the day `since` (`YYYY-MM-DD`) to its last close, or undefined when it has no close
 * on or before that day. It is read from the adjusted closes: a fund's price falls by each dividend, and they don't.
 * Yahoo is sent a standard range and never the day, which is that of a private balance.
 */
export async function fetchReturn(symbol: string, since: string, signal: AbortSignal): Promise<Return | undefined> {
  const path = `/v8/finance/chart/${encodeURIComponent(symbol)}`;
  const range = returnRange(since);
  const body = await getJson(path, { range, interval: '1d' }, signal).catch(orNotFound(symbol));
  const result = at(body, 'chart', 'result', 0);
  const meta = readMeta(at(result, 'meta'), range);
  // The Canadian way of writing a day is YYYY-MM-DD.
  const days = new Intl.DateTimeFormat('en-CA', {
    timeZone: marketZone(meta),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const adjusted = listAt(result, 'indicators', 'adjclose', 0, 'adjclose');
  const closes = listAt(result, 'timestamp').flatMap((v, i) => {
    const close = positive(adjusted[i]); // today's is null until there is one
    return isFinanceSeconds(v) && close !== undefined ? [{ on: days.format(v * 1000), close }] : [];
  });
  const last = closes.at(-1);
  if (!last) throw unreadable();
  const base = closes.findLast(({ on }) => on <= since);
  return base && { meta, growth: last.close / base.close, until: last.on };
}

/** What Yahoo's search finds for a name, best first, leaving out kinds quail has no card for (options, for one). */
export async function searchSymbols(query: string, signal: AbortSignal): Promise<SymbolMatch[]> {
  const body = await getJson('/v1/finance/search', { q: query, quotesCount: '6', newsCount: '0' }, signal);
  const quotes = at(body, 'quotes');
  if (!Array.isArray(quotes)) throw unreadable();
  return quotes.flatMap((quote) => {
    const symbol = string(at(quote, 'symbol'));
    const asset = ASSETS.get(at(quote, 'quoteType'));
    // The symbol goes into an address and the model's text, so one that is not a single plain word is no symbol.
    if (!asset || !symbol || /\s/.test(symbol) || label(symbol) !== symbol) return [];
    return [{ symbol, asset, name: label(at(quote, 'longname')) ?? label(at(quote, 'shortname')) ?? symbol }];
  });
}

const SUMMARY_MODULES = 'price,assetProfile,summaryDetail,defaultKeyStatistics,financialData,calendarEvents,earnings';

/** The cookie and the crumb issued for it, which company figures need. In memory only: never written to disk. */
let session: { cookie: string; crumb: string } | undefined;

/** Forget the cookie and crumb, so a test starts without the last one's. */
export function resetYahooSession(): void {
  session = undefined;
}

async function openSession(signal: AbortSignal): Promise<{ cookie: string; crumb: string }> {
  const r = await request(COOKIE_URL, signal);
  await reached(Promise.resolve(r.body?.cancel()), signal);
  const cookie = r.headers
    .getSetCookie()
    .map((line) => line.split(';')[0])
    .join('; ');
  // 404 is this address's normal answer, so only a missing cookie is a failure.
  if (!cookie) throw r.ok || r.status === 404 ? unreadable() : new YahooRefused(r.status);
  const crumb = (await getText(`${API}/v1/test/getcrumb`, signal, { Cookie: cookie })).trim();
  // A crumb is one short word: anything else is an error or consent page sent with a 200.
  if (!/^[^\s<>{}]{1,64}$/.test(crumb)) throw unreadable();
  return { cookie, crumb };
}

/**
 * A symbol's figures, fetching the cookie and crumb on first need and once more after a 401, when they have expired.
 * Only a 404 for the figures means there is no such symbol: one for the cookie or crumb is Yahoo's own failure.
 */
async function getSummary(symbol: string, signal: AbortSignal): Promise<unknown> {
  const path = `/v10/finance/quoteSummary/${encodeURIComponent(symbol)}`;
  for (let retried = false; ; retried = true) {
    session ??= await openSession(signal);
    const { cookie, crumb } = session;
    try {
      const params = { modules: SUMMARY_MODULES, crumb };
      return await getJson(path, params, signal, { Cookie: cookie }).catch(orNotFound(symbol));
    } catch (error) {
      if (!(error instanceof YahooRefused) || error.status !== 401) throw error;
      resetYahooSession();
      if (retried) throw error;
    }
  }
}

/** A description as one plain line of at most FINANCE_MAX_SUMMARY, cut after a whole word. */
function shortSummary(v: unknown): string | undefined {
  const text = label(v, Number.POSITIVE_INFINITY);
  if (!text || text.length <= FINANCE_MAX_SUMMARY) return text;
  const room = FINANCE_MAX_SUMMARY - 1;
  const lastSpace = text.lastIndexOf(' ', room);
  return `${lastSpace > 0 ? text.slice(0, lastSpace) : headText(text, room)}…`;
}

/** Revenue and earnings by year or quarter, the latest FINANCE_MAX_PERIODS, without any that lacks a figure. */
function readPeriods(list: unknown[]): CompanyPeriod[] {
  const periods = list.flatMap((period) => {
    const name = label(String(at(period, 'date') ?? ''), FINANCE_MAX_EXCHANGE);
    const revenue = finite(at(period, 'revenue', 'raw'));
    const earnings = finite(at(period, 'earnings', 'raw'));
    return name && revenue !== undefined && earnings !== undefined ? [{ label: name, revenue, earnings }] : [];
  });
  return periods.slice(-FINANCE_MAX_PERIODS);
}

/**
 * The next earnings date as YYYY-MM-DD, or undefined when the one Yahoo still lists has passed. A year past 9999, which
 * is not written that way, is no date either.
 */
function nextEarnings(result: unknown): string | undefined {
  const seconds = positive(at(result, 'calendarEvents', 'earnings', 'earningsDate', 0, 'raw'));
  const date = new Date((seconds ?? Number.NaN) * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  const day = date.toISOString().slice(0, 10);
  return isCalendarDate(day) && day >= new Date().toISOString().slice(0, 10) ? day : undefined;
}

/** A company's profile and figures. Throws NotACompany for a symbol that is something else. */
export async function fetchSummary(symbol: string, signal: AbortSignal): Promise<Omit<CompanyDisplay, 'kind' | 'at'>> {
  const body = await getSummary(symbol, signal);
  const result = at(body, 'quoteSummary', 'result', 0);
  const quoteType = at(result, 'price', 'quoteType');
  if (typeof quoteType !== 'string') throw unreadable();
  if (quoteType !== 'EQUITY') throw new NotACompany(symbol, ASSETS.get(quoteType));

  const price = positive(at(result, 'price', 'regularMarketPrice', 'raw'));
  const ownSymbol = label(at(result, 'price', 'symbol')) ?? symbol;
  const currency = label(at(result, 'price', 'currency'));
  if (price === undefined || !currency) throw unreadable();
  const website = at(result, 'assetProfile', 'website');
  const detail = (name: string) => at(result, 'summaryDetail', name, 'raw');
  const statistic = (name: string) => finite(at(result, 'defaultKeyStatistics', name, 'raw'));
  return {
    symbol: ownSymbol,
    name: label(at(result, 'price', 'longName')) ?? label(at(result, 'price', 'shortName')) ?? ownSymbol,
    exchange: label(at(result, 'price', 'exchangeName'), FINANCE_MAX_EXCHANGE) ?? ASSET_WORDS.stock,
    currency,
    price,
    // A listing from today has no close before it, and shows as unchanged.
    previousClose: positive(at(result, 'price', 'regularMarketPreviousClose', 'raw')) ?? price,
    sector: label(at(result, 'assetProfile', 'sector')),
    industry: label(at(result, 'assetProfile', 'industry')),
    country: label(at(result, 'assetProfile', 'country')),
    employees: count(at(result, 'assetProfile', 'fullTimeEmployees')),
    summary: shortSummary(at(result, 'assetProfile', 'longBusinessSummary')),
    website: isFinanceWebsite(website) ? website : undefined,
    facts: {
      marketCap: finite(at(result, 'price', 'marketCap', 'raw')),
      pe: finite(detail('trailingPE')),
      forwardPe: finite(detail('forwardPE')),
      eps: statistic('trailingEps'),
      dividendYield: finite(detail('dividendYield')),
      beta: finite(detail('beta')),
      profitMargin: statistic('profitMargins'),
      revenueGrowth: finite(at(result, 'financialData', 'revenueGrowth', 'raw')),
      yearLow: positive(detail('fiftyTwoWeekLow')),
      yearHigh: positive(detail('fiftyTwoWeekHigh')),
    },
    nextEarnings: nextEarnings(result),
    financialCurrency: label(at(result, 'earnings', 'financialCurrency')),
    years: readPeriods(listAt(result, 'earnings', 'financialsChart', 'yearly')),
    quarters: readPeriods(listAt(result, 'earnings', 'financialsChart', 'quarterly')),
  };
}
