import { z } from 'zod';
import {
  buildQuoteDisplay,
  FINANCE_MAX_NAME,
  FINANCE_MAX_QUOTES,
  FINANCE_RANGES,
  type FinanceRange,
  formatPrice,
  type MarketState,
  type Quote,
  rangeChange,
} from '../../interaction/finance';
import { plainLabel } from '../../interaction/plainline';
import { defineTool, traitsFor } from '../registry';
import { looksLikeSymbol, withSymbol } from './symbols';
import { currencyWords, FINANCE_CARD_LINE, priceTime, signedPercent } from './text';
import { fetchChart, SymbolNotFound } from './yahoo';

/** The ranges the page's card switches between without another request; the day comes first, for its previous close. */
const CARD_RANGES: readonly FinanceRange[] = ['1d', '1mo', '1y', '5y'];

const STATE_WORDS: Record<MarketState, string> = {
  open: 'market open',
  pre: 'before the open',
  post: 'after hours',
  closed: 'market closed',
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

/** What a change is over, in words. A day is today only where the market has opened today. */
function overRange(q: Quote, range: FinanceRange): string {
  if (range === '1d') return q.state === 'open' || q.state === 'post' ? 'today' : 'last session';
  return range === 'ytd' || range === 'max' ? RANGE_WORDS[range] : `over ${RANGE_WORDS[range]}`;
}

/**
 * A symbol's price now and its closes over each of `ranges`. A range that fails is only missing from the card, as long
 * as one came back: the price and yesterday's close are the first's that did.
 */
async function fetchQuote(symbol: string, ranges: readonly FinanceRange[], signal: AbortSignal): Promise<Quote> {
  const results = await Promise.allSettled(ranges.map((range) => fetchChart(symbol, range, signal)));
  signal.throwIfAborted();
  const charts = results.flatMap((r, i) => (r.status === 'fulfilled' ? [{ range: ranges[i], ...r.value }] : []));
  if (!charts.length) throw (results[0] as PromiseRejectedResult).reason;
  const { meta } = charts[0];
  return {
    ...meta,
    // Zero is how Yahoo says it has no volume, for a currency pair for one.
    volume: meta.volume || undefined,
    series: charts.flatMap(({ range, t, c }) => (t.length >= 2 ? [{ range, t, c }] : [])),
  };
}

/** Which way a price moved and how far. "unchanged" is judged by the digits shown, as the card judges it. */
function moveOf(q: Quote, range: FinanceRange): { word: string; size: string; percent: string } | undefined {
  const change = rangeChange(q, range);
  if (!change) return undefined;
  const { abs, pct } = change;
  const isStill = !Number(abs.toFixed(q.decimals)) && !Number(pct.toFixed(2));
  const size = formatPrice(Math.abs(abs), q.decimals);
  return { word: isStill ? 'unchanged' : abs > 0 ? 'up' : 'down', size, percent: signedPercent(pct) };
}

/** `, up 0.89 (+0.26%) today.`, or a sentence saying there is nothing to measure from. */
function changeWords(q: Quote, range: FinanceRange): string {
  const move = moveOf(q, range);
  if (!move)
    return range === '1d' ? '. No previous close to compare with.' : `. No price history for ${RANGE_WORDS[range]}.`;
  const size = move.word === 'unchanged' ? '' : ` ${move.size} (${move.percent})`;
  return `, ${move.word}${size} ${overRange(q, range)}.`;
}

/** The lowest and highest price of the range: the day's own on `1d`, else from the closes. */
function lowAndHigh(q: Quote, range: FinanceRange): string {
  const closes = q.series.find((s) => s.range === range)?.c ?? [];
  const isDay = range === '1d' && q.dayLow !== undefined && q.dayHigh !== undefined;
  if (!isDay && !closes.length) return '';
  const low = isDay ? Number(q.dayLow) : Math.min(...closes);
  const high = isDay ? Number(q.dayHigh) : Math.max(...closes);
  return ` Range low ${formatPrice(low, q.decimals)}, high ${formatPrice(high, q.decimals)}.`;
}

/** One symbol as the model reads it. It names the symbol that was chosen, so a wrong match can be seen. */
function quoteText(q: Quote, range: FinanceRange): string {
  const price = `${formatPrice(q.price, q.decimals)} ${currencyWords(q.currency)}`;
  const when = ` As of ${priceTime(q.marketTime)}, ${STATE_WORDS[q.state]}.`;
  return `${q.name} (${q.symbol}), ${q.exchange}: ${price}${changeWords(q, range)}${lowAndHigh(q, range)}${when}`;
}

/** The tool row's line: `AAPL 342.43 USD, up 0.26%`, and for a comparison each symbol with its change alone. */
function summaryOf(quotes: Quote[], range: FinanceRange): string {
  const parts = quotes.map((q) => {
    const move = moveOf(q, range);
    const change = !move
      ? ''
      : move.word === 'unchanged'
        ? move.word
        : `${move.word} ${move.percent.replace(/^[+-]/, '')}`;
    if (quotes.length > 1) return `${q.symbol} ${change || 'no history'}`;
    return `${q.symbol} ${formatPrice(q.price, q.decimals)} ${q.currency}${change ? `, ${change}` : ''}`;
  });
  return parts.join(', ');
}

/** Every quote that could be had, once each, and what went wrong with the others. Throws when there is none at all. */
async function fetchQuotes(names: string[], ranges: readonly FinanceRange[], signal: AbortSignal) {
  const results = await Promise.allSettled(
    names.map((name) => withSymbol(name, signal, (symbol) => fetchQuote(symbol, ranges, signal))),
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
/** Suffixes that are tickers too (Seabridge, First Majestic, Sea, AllianceBernstein) when written as one. */
const TICKER_SUFFIX = /^(?:SA|AG|SE|AB)$/;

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
  // The day first, whether or not it was asked for: the first range that comes back gives yesterday's close.
  if (names.length === 1) return fetchQuotes(names, range === '1d' ? CARD_RANGES : [...others, range], signal);
  const { quotes, problems } = await fetchQuotes(names, [range], signal);
  if (quotes.length > 1 || problems.length) return { quotes, problems };
  const [only] = quotes;
  const more = await fetchQuote(only.symbol, others, signal).catch(() => undefined);
  signal.throwIfAborted();
  if (!more) return { quotes, problems };
  return { quotes: [{ ...(range === '1d' ? only : more), series: [...only.series, ...more.series] }], problems };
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
  traits: traitsFor({}),
  label: (a) => `${a.symbols}${a.range && a.range !== '1d' ? ` · ${a.range}` : ''}`,
  async run({ symbols, range = '1d' }, ctx) {
    const asked = namesIn(symbols);
    if (!asked.length) throw new Error('No symbol given. Pass a name or ticker in symbols, like "apple".');
    const names = asked.slice(0, FINANCE_MAX_QUOTES);
    const { quotes, problems } = await quotesFor(names, range, ctx.signal);
    const lines = [...quotes.map((q) => quoteText(q, range)), ...problems];
    if (asked.length > names.length) lines.push(`Only the first ${FINANCE_MAX_QUOTES} were looked up.`);
    const finance = buildQuoteDisplay({ at: Date.now(), range, quotes });
    if (finance) lines.push(FINANCE_CARD_LINE);
    return { output: lines.join('\n'), ...(finance ? { finance } : {}), summary: summaryOf(quotes, range) };
  },
});
