import { z } from 'zod';
import { fromSite } from '../../autonomy/label';
import {
  buildQuoteDisplay,
  FINANCE_MAX_NAME,
  FINANCE_MAX_QUOTES,
  FINANCE_RANGES,
  type FinanceRange,
  formatPrice,
  type MarketState,
  type PriceSeries,
  type Quote,
  rangeChange,
} from '../../interaction/finance';
import {
  changeSize,
  lowAndHigh,
  type Move,
  NO_HISTORY,
  noChangeText,
  shownMove,
  signedPercent,
  spokenChangeWhen,
  spokenMove,
  unitOf,
  withUnit,
} from '../../interaction/financewords';
import { plainLabel } from '../../interaction/plainline';
import { defineTool, traitsFor } from '../registry';
import { looksLikeSymbol, withSymbol } from './symbols';
import { currencyWords, FINANCE_CARD_LINE, priceTime } from './text';
import { type ChartData, fetchChart, SymbolNotFound } from './yahoo';

/** The ranges the page's card switches between without another request; the day comes first, for its previous close. */
const CARD_RANGES: readonly FinanceRange[] = ['1d', '1mo', '1y', '5y'];

/** The market's state as the end of a sentence. Not the cards' STATE_WORD: the model has to be told it is open too. */
const STATE_WORDS: Record<MarketState, string> = {
  open: 'market open',
  pre: 'before the open',
  post: 'after hours',
  closed: 'market closed',
};

/** A symbol's chart over one of the ranges asked for. */
interface RangeChart extends ChartData {
  range: FinanceRange;
}

/**
 * A symbol's charts over `ranges`, in that order. When one of `needed` fails, so does the whole, with that request's own
 * error: the model would otherwise read a refused request as "no price history" or "unchanged". Any other range is only
 * a tab on the page's card, and is left out.
 */
async function fetchCharts(
  symbol: string,
  ranges: readonly FinanceRange[],
  needed: readonly FinanceRange[],
  signal: AbortSignal,
): Promise<RangeChart[]> {
  const results = await Promise.allSettled(ranges.map((range) => fetchChart(symbol, range, signal)));
  signal.throwIfAborted();
  return results.flatMap((r, i) => {
    const range = ranges[i];
    if (r.status === 'fulfilled') return [{ range, ...r.value }];
    if (needed.includes(range)) throw r.reason;
    return [];
  });
}

/** The charts a card can draw. */
const seriesOf = (charts: readonly RangeChart[]): PriceSeries[] =>
  charts.flatMap(({ range, t, c }) => (t.length >= 2 ? [{ range, t, c }] : []));

/** A quote's figures. Zero is how Yahoo says it has no volume, for a currency pair for one. */
const figuresOf = ({ meta }: RangeChart) => ({ ...meta, volume: meta.volume || undefined });

/** A symbol's price now, by the first of `ranges`, and its closes over each. */
async function fetchQuote(
  symbol: string,
  ranges: readonly FinanceRange[],
  needed: readonly FinanceRange[],
  signal: AbortSignal,
): Promise<Quote> {
  const charts = await fetchCharts(symbol, ranges, needed, signal);
  return { ...figuresOf(charts[0]), series: seriesOf(charts) };
}

/** Which way a price moved over a range and how far, or undefined when there is nothing to measure from. */
function changeOf(q: Quote, range: FinanceRange): { move: Move; size: string; percent: string } | undefined {
  const change = rangeChange(q, range);
  if (!change) return undefined;
  const { abs, pct } = change;
  return {
    move: shownMove(abs, pct, q.decimals),
    size: changeSize(abs, pct, q.decimals),
    percent: signedPercent(pct),
  };
}

/** `, up 0.89 (+0.26%) today.`, or a sentence saying there is nothing to measure from. */
function changeWords(q: Quote, range: FinanceRange, at: number): string {
  const change = changeOf(q, range);
  if (!change)
    return `. ${noChangeText(
      range,
      q.series.some((s) => s.range === range),
    )}.`;
  return `, ${spokenMove(change.move, change.size)} ${spokenChangeWhen(range, q, at, at)}.`;
}

/** ` Range low 340.38, high 343.11.`, or nothing when neither is known. */
function rangeText(q: Quote, range: FinanceRange): string {
  const ends = lowAndHigh(q, range);
  return ends ? ` Range low ${formatPrice(ends.low, q.decimals)}, high ${formatPrice(ends.high, q.decimals)}.` : '';
}

/** One symbol, fetched at `at`, as the model reads it. It names the symbol chosen, so a wrong match can be seen. */
function quoteText(q: Quote, range: FinanceRange, at: number): string {
  const unit = unitOf(q);
  const price = withUnit(formatPrice(q.price, q.decimals), unit && currencyWords(unit));
  const when = ` As of ${priceTime(q, at)}, ${STATE_WORDS[q.state]}.`;
  return `${q.name} (${q.symbol}), ${q.exchange}: ${price}${changeWords(q, range, at)}${rangeText(q, range)}${when}`;
}

/** The tool row's line: `AAPL 342.43 USD, up 0.26%`, and for a comparison each symbol with its change alone. */
function summaryOf(quotes: Quote[], range: FinanceRange): string {
  const parts = quotes.map((q) => {
    const change = changeOf(q, range);
    // The word gives the direction, so the sign goes.
    const words = change && spokenMove(change.move, change.percent.replace(/^[+-]/, ''));
    if (quotes.length > 1) return `${q.symbol} ${words ?? NO_HISTORY}`;
    return `${q.symbol} ${withUnit(formatPrice(q.price, q.decimals), unitOf(q))}${words ? `, ${words}` : ''}`;
  });
  return parts.join(', ');
}

/** Every quote that could be had, once each, and what went wrong with the others. Throws when there is none at all. */
async function fetchQuotes(
  names: string[],
  ranges: readonly FinanceRange[],
  needed: readonly FinanceRange[],
  signal: AbortSignal,
) {
  const results = await Promise.allSettled(
    names.map((name) => withSymbol(name, signal, (symbol) => fetchQuote(symbol, ranges, needed, signal))),
  );
  signal.throwIfAborted();
  const quotes = new Map<string, Quote>();
  const failures: { name: string; error: Error }[] = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') failures.push({ name: names[i], error: r.reason as Error });
    else if (!quotes.has(r.value.symbol)) quotes.set(r.value.symbol, r.value);
  });
  if (!quotes.size) throw new Error([...new Set(failures.map((f) => f.error.message))].join('\n'));
  // A not-found error already names what was asked for; any other failure is Yahoo's and needs the name.
  const problems = failures.map(({ name, error }) =>
    error instanceof SymbolNotFound ? error.message : `${plainLabel(name, FINANCE_MAX_NAME)}: ${error.message}`,
  );
  return { quotes: [...quotes.values()], problems };
}

/** A piece that is only the kind of company, without its dots: the "Inc." of "Tesla, Inc.". */
const COMPANY_SUFFIX =
  /^(?:inc|incorporated|corp|corporation|co|company|ltd|limited|llc|lp|llp|plc|nv|bv|sa|spa|ag|se|ab|asa|oyj|kgaa|gmbh)$/i;
/**
 * Suffixes that are tickers too (Seabridge, First Majestic, Sea, AllianceBernstein, ASA Gold, BrightView) when written
 * as one after a symbol. After text that is not written as a symbol ("nvidia, SE") the piece is read as a suffix. The
 * cost is a full name in capitals: "EQUINOR, ASA" reads as two symbols. CORP is a ticker as well, but it is left out
 * because it follows a name far more often than anyone asks for it.
 */
const TICKER_SUFFIX = /^(?:SA|AG|SE|AB|ASA|BV)$/;

/**
 * The names in a comma-separated list. A company's full name has a comma of its own, and the model copies it from this
 * tool's text, so "Tesla, Inc." is put back together as one name. "NVDA, SE" stays two: both are written as tickers.
 */
function namesIn(symbols: string): string[] {
  const names: string[] = [];
  for (const piece of symbols.split(',').map((p) => p.trim())) {
    const before = names.at(-1);
    const isTicker = before !== undefined && looksLikeSymbol(before) && TICKER_SUFFIX.test(piece);
    if (before !== undefined && !isTicker && COMPANY_SUFFIX.test(piece.replaceAll('.', '')))
      names[names.length - 1] = `${before}, ${piece}`;
    else if (piece) names.push(piece);
  }
  return names;
}

/**
 * The quotes for `names`. One symbol gets every range the card switches between. A comparison has one chart, so its
 * other ranges would be up to sixteen requests for nothing. Whether two names are one symbol ("AAPL, apple", "NVDA,
 * NVIDIA") is known only once they are fetched, so that one gets its other ranges after, or goes without if they fail.
 */
async function quotesFor(names: string[], range: FinanceRange, signal: AbortSignal) {
  const others = CARD_RANGES.filter((r) => r !== range);
  // The day first, whether or not it was asked for: the first range gives the price and yesterday's close.
  if (names.length === 1)
    return fetchQuotes(names, range === '1d' ? CARD_RANGES : [...others, range], ['1d', range], signal);
  const { quotes, problems } = await fetchQuotes(names, [range], [range], signal);
  if (quotes.length > 1 || problems.length) return { quotes, problems };
  const [only] = quotes;
  const more = await fetchCharts(only.symbol, others, [], signal);
  const day = more.find((chart) => chart.range === '1d');
  const figures = day ? figuresOf(day) : only;
  return { quotes: [{ ...figures, series: [...only.series, ...seriesOf(more)] }], problems };
}

/** A list the model sent as an array, `["NVDA", "AMD"]`, as the one string the schema asks for. */
const joinNames = (v: unknown): unknown =>
  Array.isArray(v) && v.every((name) => typeof name === 'string') ? v.join(', ') : v;

/** `quote`: the price now and its history for one symbol, or up to four compared. */
export const quoteTool = defineTool({
  name: 'quote',
  description:
    'Live price and price history for a stock, commodity, currency, crypto or market index, or a comparison of up to four. Pass each name as the user said it ("apple", "gold", "EUR/USD"): do not make up a ticker.',
  schema: z.object({
    // Not fixArgs, which runs only on arguments the schema has already accepted.
    symbols: z.preprocess(
      joinNames,
      z.string().describe('One to four names or tickers, separated by commas: "apple" or "NVDA, AMD"'),
    ),
    range: z
      .enum(FINANCE_RANGES)
      .optional()
      .describe(
        'How far back: today 1d (default), this week 5d, this month 1mo, this year ytd, over the last year 1y, long term 5y',
      ),
  }),
  risk: 'network',
  traits: traitsFor({ readsOnly: () => true }),
  brings: () => fromSite('finance.yahoo.com'),
  label: (a) => `${a.symbols}${a.range && a.range !== '1d' ? ` · ${a.range}` : ''}`,
  async run({ symbols, range = '1d' }, ctx) {
    const asked = namesIn(symbols);
    if (!asked.length) throw new Error('No symbol given. Pass a name or ticker in symbols, like "apple".');
    const names = asked.slice(0, FINANCE_MAX_QUOTES);
    const { quotes, problems } = await quotesFor(names, range, ctx.signal);
    const at = Date.now();
    const lines = [...quotes.map((q) => quoteText(q, range, at)), ...problems];
    if (asked.length > names.length) lines.push(`Only the first ${FINANCE_MAX_QUOTES} were looked up.`);
    const finance = buildQuoteDisplay({ at, range, quotes });
    if (finance) lines.push(FINANCE_CARD_LINE);
    return { output: lines.join('\n'), ...(finance ? { finance } : {}), summary: summaryOf(quotes, range) };
  },
});
