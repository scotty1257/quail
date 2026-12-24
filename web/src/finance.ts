import {
  type CompanyDisplay,
  type CompanyPeriod,
  FINANCE_RANGES,
  type FinanceRange,
  formatBig,
  formatPrice,
  isFinanceWebsite,
  marketZone,
  type PriceSeries,
  type Quote,
  type QuoteDisplay,
  rangeChange,
} from '../../src/interaction/finance';
import {
  COMPANY_FACTS,
  capitalized,
  changeSize,
  changeWhen,
  companyChange,
  comparedWhen,
  lowAndHigh,
  type Move,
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
  withUnit,
  yearRange,
} from '../../src/interaction/financewords';
import { type CardClock, dayAndTime } from './weather';

/**
 * What the finance cards (views/QuoteView.tsx, views/CompanyView.tsx) write and draw, worked out from a result alone so
 * a test can read a card without rendering it. The words and formats it shares with the terminal's card and the model's
 * text are in src/interaction/financewords.ts, so the same price reads the same in all three.
 */

/** Prices older than this say when they were fetched: a reopened conversation can be days old. */
export const STALE_MS = 15 * 60 * 1000;

// ── words ───────────────────────────────────────────────────────────────────

const RANGE_LABEL: Record<FinanceRange, string> = {
  '1d': '1D',
  '5d': '5D',
  '1mo': '1M',
  '6mo': '6M',
  ytd: 'YTD',
  '1y': '1Y',
  '5y': '5Y',
  max: 'Max',
};

/** A move in price: which way, how far, and over what. */
export interface PriceMove {
  tone: Move;
  text: string;
  when: string;
}

const priceMove = (abs: number, pct: number, decimals: number, when: string): PriceMove => ({
  tone: shownMove(abs, pct, decimals),
  text: changeSize(abs, pct, decimals),
  when,
});

// ── dates ───────────────────────────────────────────────────────────────────

/** Ranges whose points are times of day; the others' are one close a day, a week or a quarter. */
const isIntraday = (range: FinanceRange) => range === '1d' || range === '5d';

/**
 * The time zone a quote's daily closes are dated in, and the only place that decides it: its market's. Each is stamped
 * at the market's open, and Sydney's 22 December opens at 23:00 UTC on the 21st. A time of day is in the reader's zone.
 */
const zoneOf = (q: Quote) => marketZone(q);

/** How the axis under a chart names its points: hours in a day, then days, months and years. */
const AXIS_DATE: Record<FinanceRange, Intl.DateTimeFormatOptions> = {
  '1d': { hour: 'numeric' },
  '5d': { weekday: 'short', day: 'numeric' },
  '1mo': { month: 'short', day: 'numeric' },
  '6mo': { month: 'short' },
  ytd: { month: 'short' },
  '1y': { month: 'short', year: '2-digit' },
  '5y': { year: 'numeric' },
  max: { year: 'numeric' },
};

/** The words for each point of a quote's chart: its date under the crosshair, and the axis's. `t` is in seconds. */
function pointDates(
  q: Quote,
  t: readonly number[],
  range: FinanceRange,
  clock: CardClock,
): { whens: string[]; axis: string[] } {
  const timeZone = isIntraday(range) ? clock.timeZone : zoneOf(q);
  const axis = new Intl.DateTimeFormat(clock.locale, { ...AXIS_DATE[range], timeZone });
  const when = isIntraday(range) ? timeOfDay(clock) : dailyClose(clock.locale, timeZone);
  return { whens: t.map((s) => when(s * 1000)), axis: t.map((s) => axis.format(s * 1000)) };
}

/** Writes the day of a daily close: "Dec 22, 2026". */
function dailyClose(locale: string | undefined, timeZone: string | undefined): (at: number) => string {
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric', timeZone }).format;
}

/** Writes a moment on the reader's clock, "Dec 23, 3:55 PM", with the year when it is not this one. */
function timeOfDay(clock: CardClock): (at: number) => string {
  const { locale, timeZone } = clock;
  const parts = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone } as const;
  const thisYear = new Intl.DateTimeFormat(locale, parts);
  const anotherYear = new Intl.DateTimeFormat(locale, { ...parts, year: 'numeric' });
  const isOld = isInAnotherYear(clock);
  return (at) => (isOld(at) ? anotherYear : thisYear).format(at);
}

/**
 * Tells whether a moment is in another year than now on the reader's clock: a card that old has to say which. A
 * function of the clock first, because a chart asks it of 300 points and a formatter is slow to make.
 */
function isInAnotherYear({ now, timeZone }: CardClock): (at: number) => boolean {
  const year = new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone });
  const thisYear = year.format(now);
  return (at) => year.format(at) !== thisYear;
}

/**
 * "Dec 23, 4:00 PM EST": a market's own time as the reader's clock has it, with the zone since it may not be theirs,
 * and the year when it is not this one.
 */
function marketTime(at: number, clock: CardClock): string {
  const { locale, timeZone } = clock;
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(isInAnotherYear(clock)(at) ? { year: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    timeZone,
  }).format(at);
}

/**
 * "Closed. As of Dec 23, 4:00 PM EST". Compared symbols whose prices were made more than STALE_MS apart (a stock's on
 * Friday, bitcoin's now) give both ends, so no price passes for newer than it is.
 */
function asOf(quotes: readonly Quote[], clock: CardClock): string {
  const times = quotes.map((q) => q.marketTime);
  const [first, last] = [Math.min(...times), Math.max(...times)];
  const time = marketTime(first, clock);
  const span = last - first > STALE_MS ? `${time} to ${marketTime(last, clock)}` : time;
  const state = quotes.every((q) => q.state === quotes[0].state) ? STATE_WORD[quotes[0].state] : undefined;
  return `${state ? `${capitalized(state)}. ` : ''}As of ${span}`;
}

/** When a card was fetched: "Tue 22 Dec, 4:00 PM", with the year when it is not this one. */
const fetchedAt = (at: number, clock: CardClock) =>
  dayAndTime(at, clock.locale, clock.timeZone, isInAnotherYear(clock)(at));

/** "Prices from Tue 22 Dec, 4:00 PM" for a card fetched more than STALE_MS before now, else undefined. */
const pricesFrom = (at: number, clock: CardClock): string | undefined =>
  clock.now - at > STALE_MS ? `Prices from ${fetchedAt(at, clock)}` : undefined;

const sentence = (text: string | undefined) => (text ? [`${text}.`] : []);

// ── one symbol ──────────────────────────────────────────────────────────────

/** A price's place between its lowest and highest in a year, `at` in percent. */
export interface YearRange {
  low: string;
  high: string;
  at: number;
}

/** Where a price is in its 52 weeks, or undefined when there is no range to draw. */
function yearRail(
  price: number,
  decimals: number,
  ends: { yearLow?: number; yearHigh?: number },
): YearRange | undefined {
  const range = yearRange(ends);
  if (!range) return undefined;
  const { low, high } = range;
  const at = Math.min(100, Math.max(0, ((price - low) / (high - low)) * 100));
  return { low: formatPrice(low, decimals), high: formatPrice(high, decimals), at };
}

/** One symbol's line over a range, shaded above and below `base`: the previous close on a day, else the first close. */
export interface PriceChart {
  values: number[];
  decimals: number;
  base: number;
  basePrice: string;
  baseLabel: 'Previous close' | 'Start';
  dashed: boolean;
  /** Each point's date and price, for the crosshair, and its word for the axis. */
  whens: string[];
  prices: string[];
  axis: string[];
}

/** A button that switches the range: "1Y", said as "1Y, 1 year". */
export interface RangeTab {
  range: FinanceRange;
  label: string;
  said: string;
}

const rangeTab = (range: FinanceRange, when: string): RangeTab => {
  const label = RANGE_LABEL[range];
  // A button names a day itself, whichever day the market's state makes of it.
  return { range, label, said: `${label}, ${range === '1d' ? '1 day' : when}` };
};

/** Everything a quote card writes. */
export interface QuoteCardView {
  name: string;
  symbol: string;
  exchange: string;
  state?: string;
  price: string;
  /** None for an index. */
  currency?: string;
  change?: PriceMove;
  /** What stands in the change's place when there is nothing to measure it from. */
  noChange?: string;
  tabs: RangeTab[];
  chart?: PriceChart;
  day?: string;
  volume?: string;
  year?: YearRange;
  asOf: string;
  age?: string;
  /** The card's numbers in a paragraph, for a screen reader: the drawing is hidden from it. */
  summary: string;
}

/** The ranges a quote has a line for, shortest first. */
const rangesOf = (q: Quote) => FINANCE_RANGES.filter((range) => q.series.some((s) => s.range === range));

/** The range a card opens on: the one asked for, else the shortest it has, else none. */
export function startRange(d: QuoteDisplay): FinanceRange | undefined {
  const ranges = rangesOf(d.quotes[0]);
  return ranges.includes(d.range) ? d.range : ranges[0];
}

const seriesOf = (q: Quote, range: FinanceRange) => q.series.find((s) => s.range === range);
const span = (low: string, high: string) => `${low} – ${high}`;

function priceChart(q: Quote, series: PriceSeries, clock: CardClock): PriceChart {
  const day = series.range === '1d';
  const base = day ? q.previousClose : series.c[0];
  return {
    values: series.c,
    decimals: q.decimals,
    base,
    basePrice: formatPrice(base, q.decimals),
    baseLabel: day ? 'Previous close' : 'Start',
    dashed: day,
    prices: series.c.map((c) => formatPrice(c, q.decimals)),
    ...pointDates(q, series.t, series.range, clock),
  };
}

function quoteSummary(q: Quote, range: FinanceRange, when: string, view: Omit<QuoteCardView, 'summary'>): string {
  const { change, year } = view;
  const price = (n: number) => formatPrice(n, q.decimals);
  const ends = lowAndHigh(q, range);
  return [
    `${q.name} (${q.symbol}), ${q.exchange}${view.state ? `, ${view.state}` : ''}: ${withUnit(view.price, view.currency)}.`,
    ...sentence(change ? capitalized(`${spokenMove(change.tone, change.text)} ${when}`) : view.noChange),
    ...(ends ? [`${capitalized(when)}: from a low of ${price(ends.low)} to a high of ${price(ends.high)}.`] : []),
    ...(year ? [`52-week range: ${year.low} to ${year.high}.`] : []),
    ...sentence(view.asOf),
    ...sentence(view.age),
  ].join(' ');
}

/**
 * The card for one symbol over `range`, one it has a line for (startRange). With no line at all it still says its
 * price and how far that is from the previous close.
 */
export function quoteCard(d: QuoteDisplay, clock: CardClock, range: FinanceRange | undefined): QuoteCardView {
  const [q] = d.quotes;
  const series = range && seriesOf(q, range);
  const shown = series ? series.range : '1d';
  const moved = rangeChange(q, shown);
  const whenOf = (r: FinanceRange) => changeWhen(r, q, d.at, clock.now);
  const age = pricesFrom(d.at, clock);
  const state = STATE_WORD[q.state];
  const view = {
    name: q.name,
    symbol: q.symbol,
    exchange: q.exchange,
    ...(state ? { state } : {}),
    price: formatPrice(q.price, q.decimals),
    currency: unitOf(q),
    ...(moved
      ? { change: priceMove(moved.abs, moved.pct, q.decimals, whenOf(shown)) }
      : { noChange: noChangeText(shown, series !== undefined) }),
    tabs: rangesOf(q).map((r) => rangeTab(r, whenOf(r))),
    ...(series ? { chart: priceChart(q, series, clock) } : {}),
    ...(q.dayLow !== undefined && q.dayHigh !== undefined
      ? { day: span(formatPrice(q.dayLow, q.decimals), formatPrice(q.dayHigh, q.decimals)) }
      : {}),
    // Yahoo gives a currency pair or an index a volume of 0, which says nothing of it.
    ...(q.volume ? { volume: formatBig(q.volume) } : {}),
    year: yearRail(q.price, q.decimals, q),
    asOf: asOf([q], clock),
    ...(age ? { age } : {}),
  };
  return { ...view, summary: quoteSummary(q, shown, spokenChangeWhen(shown, q, d.at, clock.now), view) };
}

// ── a comparison ────────────────────────────────────────────────────────────

/** One symbol's percent change at each of the chart's times; null where it had no price of its own. */
export interface CompareLine {
  symbol: string;
  /** Which of the four line styles it has, the same as its row's: its place among the symbols asked for. */
  look: number;
  values: (number | null)[];
}

export interface CompareChart {
  lines: CompareLine[];
  whens: string[];
  axis: string[];
}

/** A symbol's row under the chart. */
export interface CompareRow {
  symbol: string;
  name: string;
  price: string;
  /** None for an index. */
  currency?: string;
  change?: PriceMove;
  /** Whether the chart has a line for it. */
  charted: boolean;
}

/** Everything a comparison writes. */
export interface CompareCardView {
  title: string;
  subtitle: string;
  rows: CompareRow[];
  chart?: CompareChart;
  asOf: string;
  age?: string;
  summary: string;
}

/** A percent change on the chart's scale, with the digits its steps need; anywhere else it is a signedPercent. */
export const percentLabel = (pct: number, digits: number) => `${pct > 0 ? '+' : ''}${formatPrice(pct, digits)}%`;

/**
 * The symbols' lines on one row of times, every time any of them has a price at: a stock and bitcoin trade on
 * different days, so the tenth point of one is not the tenth of the other.
 */
function compareChart(d: QuoteDisplay, clock: CardClock): CompareChart | undefined {
  const charted = d.quotes.flatMap((q, look) => {
    const series = seriesOf(q, d.range);
    const from = rangeChange(q, d.range)?.from;
    return series && from ? [{ symbol: q.symbol, look, series, from }] : [];
  });
  if (charted.length === 0) return undefined;
  const times = [...new Set(charted.flatMap((c) => c.series.t))].sort((a, b) => a - b);
  const lines = charted.map(({ symbol, look, series, from }) => {
    const closes = new Map(series.t.map((t, i) => [t, series.c[i]]));
    const change = (close: number) => ((close - from) / Math.abs(from)) * 100;
    return {
      symbol,
      look,
      values: times.map((t) => {
        const close = closes.get(t);
        return close === undefined ? null : change(close);
      }),
    };
  });
  // The symbols share one row of times, which can have only one date each: the first symbol's market gives it.
  return { lines, ...pointDates(d.quotes[0], times, d.range, clock) };
}

const listed = (names: string[]) => `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** The card for two to four symbols, each as percent change over the range asked for. */
export function compareCard(d: QuoteDisplay, clock: CardClock): CompareCardView {
  const chart = compareChart(d, clock);
  const when = comparedWhen(d.range, d.quotes, d.at, clock.now);
  const rows = d.quotes.map((q, look): CompareRow => {
    const pct = rangeChange(q, d.range)?.pct;
    return {
      symbol: q.symbol,
      name: q.name,
      price: formatPrice(q.price, q.decimals),
      currency: unitOf(q),
      ...(pct === undefined ? {} : { change: { tone: shownMove(pct, pct, 2), text: signedPercent(pct), when } }),
      charted: chart?.lines.some((l) => l.look === look) ?? false,
    };
  });
  const said = rows.map((r) => {
    const parts = [
      withUnit(r.price, r.currency),
      ...(r.change ? [spokenMove(r.change.tone, r.change.text)] : []),
      ...(r.charted ? [] : ['no chart']),
    ];
    return `${r.name} (${r.symbol}): ${parts.join(', ')}.`;
  });
  const subtitle = `Percent change, ${when}`;
  const [time, age] = [asOf(d.quotes, clock), pricesFrom(d.at, clock)];
  return {
    title: listed(d.quotes.map((q) => q.symbol)),
    subtitle,
    rows,
    chart,
    asOf: time,
    ...(age ? { age } : {}),
    summary: [`${subtitle}.`, ...said, ...sentence(time), ...sentence(age)].join(' '),
  };
}

// ── a company ───────────────────────────────────────────────────────────────

/** What a figure Yahoo did not give reads as: a company with a loss has no P/E. */
const NO_FIGURE = '–';

/** A figure drawn as a bar, with its label and a shorter one for a phone's column. */
export interface BarFigure {
  value: number;
  text: string;
  short: string;
}

/** A year or a quarter: revenue and earnings side by side. */
export interface PeriodBars {
  label: string;
  revenue: BarFigure;
  earnings: BarFigure;
}

/** The years or the quarters a company card can show, with the sentence a screen reader hears for the bars. */
export interface PeriodView {
  key: 'years' | 'quarters';
  label: 'Years' | 'Quarters';
  bars: PeriodBars[];
  summary: string;
}

/** Everything a company card writes. */
export interface CompanyCardView {
  name: string;
  about: string;
  price: string;
  currency: string;
  change: PriceMove;
  description?: string;
  facts: { label: string; value: string }[];
  /** The currency the bars are in, which can differ from the price's. */
  reportsIn: string;
  /** Only the ones with figures. */
  periods: PeriodView[];
  nextEarnings?: string;
  website?: { href: string; host: string };
  asOf: string;
  summary: string;
}

/** A large amount to one digit after the point: "416.2B", where a phone's bars leave no room for formatBig's two. */
const shortBig = (n: number) =>
  Math.abs(n) < 1_000_000 ? formatBig(n) : n.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });

const barFigure = (value: number): BarFigure => ({ value, text: formatBig(value), short: shortBig(value) });

function periodView(key: PeriodView['key'], periods: readonly CompanyPeriod[], reportsIn: string): PeriodView[] {
  if (periods.length === 0) return [];
  const said = [periodsTitle(key, reportsIn), ...periods.map((p) => periodText(p))];
  return [
    {
      key,
      label: key === 'years' ? 'Years' : 'Quarters',
      bars: periods.map((p) => ({
        label: p.label,
        revenue: barFigure(p.revenue),
        earnings: barFigure(p.earnings),
      })),
      summary: said.flatMap(sentence).join(' '),
    },
  ];
}

/** The figures, or none at all when Yahoo gave none: a grid of dashes says nothing. */
function companyFacts(d: CompanyDisplay, decimals: number): CompanyCardView['facts'] {
  const year = yearRail(d.price, decimals, d.facts);
  const facts = COMPANY_FACTS.map(({ key, label, format }) => {
    const n = d.facts[key];
    return { label, value: n === undefined ? NO_FIGURE : format(n) };
  });
  facts.push({ label: '52 weeks', value: year ? span(year.low, year.high) : NO_FIGURE });
  return facts.some((f) => f.value !== NO_FIGURE) ? facts : [];
}

/** A YYYY-MM-DD date as the reader's locale writes it, read in UTC so their time zone can't move it a day. */
const calendarDate = (date: string, locale?: string) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(Date.parse(date));

/** The host of a website the card may link, or nothing for one that is not https. */
function websiteLink(website: string | undefined): CompanyCardView['website'] {
  if (!isFinanceWebsite(website)) return undefined;
  return { href: website, host: new URL(website).host.replace(/^www\./, '') };
}

/** The card for a company. It has no market time or state, so it says what its change is measured from and when it was fetched. */
export function companyCard(d: CompanyDisplay, clock: CardClock): CompanyCardView {
  const { abs, pct, decimals } = companyChange(d);
  const change = priceMove(abs, pct, decimals, SINCE_CLOSE);
  const price = formatPrice(d.price, decimals);
  const reportsIn = d.financialCurrency ?? d.currency;
  const nextEarnings = d.nextEarnings && calendarDate(d.nextEarnings, clock.locale);
  const fetched = `Fetched ${fetchedAt(d.at, clock)}`;
  return {
    name: d.name,
    about: [d.symbol, d.exchange, d.sector].filter(Boolean).join(' · '),
    price,
    currency: d.currency,
    change,
    ...(d.summary ? { description: d.summary } : {}),
    facts: companyFacts(d, decimals),
    reportsIn,
    periods: [...periodView('years', d.years, reportsIn), ...periodView('quarters', d.quarters, reportsIn)],
    ...(nextEarnings ? { nextEarnings } : {}),
    website: websiteLink(d.website),
    asOf: fetched,
    summary: [
      `${d.name} (${d.symbol}), ${d.exchange}: ${price} ${d.currency}.`,
      ...sentence(capitalized(`${spokenMove(change.tone, change.text)} ${change.when}`)),
      ...sentence(nextEarnings && `Next earnings: ${nextEarnings}`),
      ...sentence(fetched),
    ].join(' '),
  };
}
