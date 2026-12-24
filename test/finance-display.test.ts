import { describe, expect, it } from 'vitest';
import { decodeFrame, MAX_FRAME_BYTES } from '../src/engine/protocol';
import { agentEventSchema } from '../src/engine/protocol/events';
import {
  buildCompanyDisplay,
  buildQuoteDisplay,
  type CompanyDisplay,
  companyDecimals,
  currencyDecimals,
  FINANCE_MAX_POINTS,
  FINANCE_MAX_QUOTES,
  FINANCE_MAX_SERIES,
  FINANCE_MAX_TIME,
  FINANCE_MAX_ZONE,
  FINANCE_RANGES,
  formatBig,
  formatPrice,
  marketZone,
  type Quote,
  type QuoteDisplay,
  rangeChange,
  readFinanceDisplay,
  thinSeries,
} from '../src/interaction/finance';

const AT = Date.UTC(2026, 11, 23, 17, 14);
/** A series is in seconds, so its times end a thousand times sooner. */
const MAX_SECONDS = FINANCE_MAX_TIME / 1000;
const day = { range: '1d' as const, t: [1_798_036_200, 1_798_036_500, 1_798_036_800], c: [341.5, 342, 342.43] };
const apple: Quote = {
  symbol: 'AAPL',
  name: 'Apple Inc.',
  exchange: 'NasdaqGS',
  asset: 'stock',
  currency: 'USD',
  decimals: 2,
  price: 342.43,
  previousClose: 341.54,
  marketTime: AT - 60_000,
  state: 'open',
  dayLow: 340.1,
  dayHigh: 343.2,
  yearLow: 243.42,
  yearHigh: 360.83,
  volume: 41_000_000,
  series: [day],
};
const quote: QuoteDisplay = { kind: 'quote', at: AT, range: '1d', quotes: [apple] };
const company: CompanyDisplay = {
  kind: 'company',
  at: AT,
  symbol: 'AAPL',
  name: 'Apple Inc.',
  exchange: 'NasdaqGS',
  currency: 'USD',
  price: 342.43,
  previousClose: 341.54,
  sector: 'Technology',
  industry: 'Consumer Electronics',
  country: 'United States',
  employees: 164_000,
  summary: 'Apple designs phones, computers and services.',
  website: 'https://www.apple.com',
  facts: {
    marketCap: 4_976_254_910_464,
    pe: 41.2,
    forwardPe: 36.5,
    eps: 8.31,
    dividendYield: 0.003,
    beta: 1.1,
    profitMargin: 0.27,
    revenueGrowth: 0.08,
    yearLow: 243.42,
    yearHigh: 360.83,
  },
  nextEarnings: '2027-01-28',
  financialCurrency: 'USD',
  years: [{ label: '2024', revenue: 391_035_000_000, earnings: 93_736_000_000 }],
  quarters: [{ label: '3Q2026', revenue: 102_466_000_000, earnings: 27_466_000_000 }],
};

/** The quote card with its one quote changed. */
const withQuote = (change: Record<string, unknown>) => ({ ...quote, quotes: [{ ...apple, ...change }] });
/** The quote card with its one series changed. */
const withSeries = (change: Record<string, unknown>) => withQuote({ series: [{ ...day, ...change }] });
const points = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const { sector: _sector, summary: _summary, website: _website, nextEarnings: _next, ...bareCompany } = company;

/** A tool_end event carrying `finance`, as the hub would frame it. */
const toolEnd = (finance: unknown) => ({
  type: 'tool_end',
  id: 'c1',
  name: 'quote',
  label: 'AAPL',
  ms: 12,
  result: { output: 'text', summary: 'AAPL 342.43', finance },
});

describe('reading a finance value', () => {
  const VALID: Record<string, unknown> = {
    'a quote': quote,
    'a company': company,
    'a quote with no series': withQuote({ series: [] }),
    'the most quotes': { ...quote, quotes: Array(FINANCE_MAX_QUOTES).fill(apple) },
    'five series': withQuote({ series: FINANCE_RANGES.slice(0, 5).map((range) => ({ ...day, range })) }),
    'the most points': withSeries({ t: points(FINANCE_MAX_POINTS), c: points(FINANCE_MAX_POINTS) }),
    'points from before 1970': withSeries({ t: [-2, -1, 0] }),
    'a future below zero': withQuote({
      symbol: 'CL=F',
      asset: 'future',
      price: -37.63,
      previousClose: 18.27,
      dayLow: -40.32,
      series: [{ ...day, c: [18.27, 1, -37.63] }],
    }),
    'a future at zero, with every bound below it': withQuote({
      asset: 'future',
      price: 0,
      previousClose: 0,
      dayLow: -4,
      dayHigh: -3,
      yearLow: -2,
      yearHigh: -1,
      series: [{ ...day, c: [0, 0, 0] }],
    }),
    'a quote without its optional figures': withQuote({
      dayLow: undefined,
      dayHigh: undefined,
      yearLow: undefined,
      yearHigh: undefined,
      volume: undefined,
    }),
    'a time zone': withQuote({ zone: 'America/New_York' }),
    'time zones of one, two and three parts, with their signs': {
      ...quote,
      quotes: ['UTC', 'Etc/GMT+10', 'America/Argentina/Buenos_Aires', 'America/Port-au-Prince'].map((zone) => ({
        ...apple,
        zone,
      })),
    },
    'a well-formed time zone nobody has': withQuote({ zone: 'Mars/Olympus' }),
    'the longest time zone': withQuote({ zone: 'x'.repeat(FINANCE_MAX_ZONE) }),
    'every kind of asset': { ...quote, quotes: ['etf', 'fund', 'crypto'].map((asset) => ({ ...apple, asset })) },
    'every other market state': { ...quote, quotes: ['pre', 'post', 'closed'].map((state) => ({ ...apple, state })) },
    'no decimals and six': { ...quote, quotes: [0, 6].map((decimals) => ({ ...apple, decimals })) },
    'the longest labels': withQuote({ symbol: 'A'.repeat(16), name: '😀'.repeat(40), exchange: 'x'.repeat(40) }),
    'the longest summary': { ...company, summary: 'x'.repeat(600) },
    'a sector that is empty': { ...company, sector: '' },
    'the most years and quarters': {
      ...company,
      years: Array(4).fill(company.years[0]),
      quarters: Array(4).fill(company.quarters[0]),
    },
    'fetched at the epoch': { ...quote, at: 0 },
    'the last moment a Date holds': { ...withQuote({ marketTime: FINANCE_MAX_TIME }), at: FINANCE_MAX_TIME },
    'a price from the epoch': withQuote({ marketTime: 0 }),
    'points at both ends of what a Date holds': withSeries({ t: [-MAX_SECONDS, 0, MAX_SECONDS] }),
    'a company fetched at the last moment a Date holds': { ...company, at: FINANCE_MAX_TIME },
    'the last earnings date that can be written': { ...company, nextEarnings: '9999-12-31' },
    'a currency pair': withQuote({ symbol: 'EURUSD=X', asset: 'currency', decimals: 4, price: 1.0689 }),
    'an index': withQuote({ symbol: '^GSPC', asset: 'index', volume: 0 }),
    'pence, whose code ends in a small letter': withQuote({ symbol: 'BP.L', currency: 'GBp' }),
    'a company with only what it must have': { ...bareCompany, facts: {}, years: [], quarters: [] },
    'a company with a loss': { ...company, years: [{ label: '2024', revenue: 5, earnings: -9 }] },
  };

  const INVALID: Record<string, unknown> = {
    'not an object': 'quote',
    null: null,
    'another kind': { ...quote, kind: 'weather' },
    'a time with a fraction': { ...quote, at: 1.5 },
    'fetched later than a Date holds': { ...quote, at: FINANCE_MAX_TIME + 1 },
    'fetched before 1970': { ...quote, at: -1 },
    'a company fetched later than a Date holds': { ...company, at: FINANCE_MAX_TIME + 1 },
    'a market time later than a Date holds': withQuote({ marketTime: FINANCE_MAX_TIME + 1 }),
    'a point later than a Date holds': withSeries({ t: [1, 2, MAX_SECONDS + 0.01] }),
    'a point earlier than a Date holds': withSeries({ t: [-MAX_SECONDS - 0.01, 1, 2] }),
    'a point in the far future': withSeries({ t: [1, 2, 1e300] }),
    'an earnings date in a year of six digits': { ...company, nextEarnings: '+010000-01-01' },
    'an unknown key': { ...quote, logo: 'https://example.com/a.png' },
    'an unknown key in a quote': withQuote({ rating: 'buy' }),
    'an unknown key in a series': withSeries({ v: [1, 2, 3] }),
    'an unknown range': { ...quote, range: '2y' },
    'a range that is an object property': { ...quote, range: 'toString' },
    'no quotes': { ...quote, quotes: [] },
    'five quotes': { ...quote, quotes: Array(5).fill(apple) },
    'quotes that are not a list': { ...quote, quotes: apple },
    'a quote that is a list': { ...quote, quotes: [[]] },
    'an empty symbol': withQuote({ symbol: '' }),
    'an empty name': withQuote({ name: '' }),
    'an empty exchange': withQuote({ exchange: '' }),
    'a name of 41 emoji': withQuote({ name: '😀'.repeat(41) }),
    'no series list': withQuote({ series: undefined }),
    'a negative market time': withQuote({ marketTime: -1 }),
    'a day low of zero': withQuote({ dayLow: 0 }),
    'a day high below zero': withQuote({ dayHigh: -1 }),
    'a year low below zero': withQuote({ yearLow: -1 }),
    'a year high of zero': withQuote({ yearHigh: 0 }),
    'a future whose price is not finite': withQuote({ asset: 'future', price: Number.NaN }),
    'a figure that is null': withQuote({ volume: null }),
    'a symbol over 16 characters': withQuote({ symbol: 'A'.repeat(17) }),
    'a symbol in small letters': withQuote({ symbol: 'aapl' }),
    'a symbol with a line break after it': withQuote({ symbol: 'AAPL\n' }),
    'a name over 80 characters': withQuote({ name: 'x'.repeat(81) }),
    'a name with a line break': withQuote({ name: 'Apple\nInc.' }),
    'an exchange over 40 characters': withQuote({ exchange: 'x'.repeat(41) }),
    'an unknown asset': withQuote({ asset: 'option' }),
    'a currency of two letters': withQuote({ currency: 'US' }),
    'a currency of five letters': withQuote({ currency: 'USDTX' }),
    'a currency with a sign': withQuote({ currency: 'US$' }),
    'seven decimals': withQuote({ decimals: 7 }),
    'half a decimal': withQuote({ decimals: 1.5 }),
    'a price that is not finite': withQuote({ price: Number.POSITIVE_INFINITY }),
    'a price that is text': withQuote({ price: '342.43' }),
    'a price of zero': withQuote({ price: 0 }),
    'a stock below zero': withQuote({ price: -1 }),
    'a previous close below zero': withQuote({ previousClose: -1 }),
    'no previous close': withQuote({ previousClose: undefined }),
    'a low that is not finite': withQuote({ dayLow: Number.NaN }),
    'a negative volume': withQuote({ volume: -1 }),
    'an empty time zone': withQuote({ zone: '' }),
    'a time zone that is an offset': withQuote({ zone: '+10:00' }),
    'a time zone with a space': withQuote({ zone: 'America/New York' }),
    'a time zone with a line break after it': withQuote({ zone: 'UTC\n' }),
    'a time zone of four parts': withQuote({ zone: 'a/b/c/d' }),
    'a time zone with an empty part': withQuote({ zone: 'America//New_York' }),
    'a time zone over 64 characters': withQuote({ zone: 'x'.repeat(FINANCE_MAX_ZONE + 1) }),
    'a time zone that is null': withQuote({ zone: null }),
    'a company with a time zone': { ...company, zone: 'America/New_York' },
    'an unknown state': withQuote({ state: 'halted' }),
    'six series': withQuote({ series: Array(6).fill(day) }),
    'a series of an unknown range': withSeries({ range: '3mo' }),
    'times and closes of different lengths': withSeries({ c: [1, 2] }),
    'one point': withSeries({ t: [1], c: [1] }),
    '301 points': withSeries({ t: points(301), c: points(301) }),
    'a null close': withSeries({ c: [1, null, 3] }),
    'a close below zero': withSeries({ c: [1, -2, 3] }),
    'a time that is not finite': withSeries({ t: [1, 2, Number.NaN] }),
    'a company with an unknown key': { ...company, target: 400 },
    'a company with an unknown fact': { ...company, facts: { ...company.facts, rating: 1 } },
    'a company without facts': { ...company, facts: undefined },
    'a fact that is not finite': { ...company, facts: { pe: Number.POSITIVE_INFINITY } },
    'a company price below zero': { ...company, price: -1 },
    'a company with an empty symbol': { ...company, symbol: '' },
    'a company with an empty name': { ...company, name: '' },
    'a company with an empty exchange': { ...company, exchange: '' },
    'a company previous close of zero': { ...company, previousClose: 0 },
    'a company year low below zero': { ...company, facts: { yearLow: -1 } },
    'a company year high of zero': { ...company, facts: { yearHigh: 0 } },
    'a financial currency that is a word': { ...company, financialCurrency: 'dollars' },
    'half an employee': { ...company, employees: 1.5 },
    'a sector with a control character': { ...company, sector: 'Tech\u001b[31m' },
    'a summary over 600 characters': { ...company, summary: 'x'.repeat(601) },
    'a summary with a bidi override': { ...company, summary: 'a\u202eb' },
    'an http website': { ...company, website: 'http://www.apple.com' },
    'a javascript website': { ...company, website: 'javascript:alert(1)' },
    'a website that is not an address': { ...company, website: 'apple.com' },
    'a website that hides its host behind a user name': { ...company, website: 'https://apple.com@evil.example/' },
    'a website over 2048 characters': { ...company, website: `https://apple.com/${'x'.repeat(2048)}` },
    'a website with a line break': { ...company, website: 'https://apple.com/\n' },
    'an earnings date that is not a day': { ...company, nextEarnings: '2027-02-30' },
    'an earnings date with a time': { ...company, nextEarnings: '2027-01-28T21:00' },
    'five years': { ...company, years: Array(5).fill(company.years[0]) },
    'five quarters': { ...company, quarters: Array(5).fill(company.quarters[0]) },
    'a year without its earnings': { ...company, years: [{ label: '2024', revenue: 1 }] },
    'a year with an empty label': { ...company, years: [{ ...company.years[0], label: '' }] },
    'a quarter with an empty label': { ...company, quarters: [{ ...company.quarters[0], label: '' }] },
    'a year label over 40 characters': { ...company, years: [{ ...company.years[0], label: 'x'.repeat(41) }] },
    'a year with an unknown key': { ...company, years: [{ ...company.years[0], margin: 1 }] },
  };

  it.each(Object.entries(VALID))('accepts %s, and so does the hub frame', (_name, value) => {
    expect(readFinanceDisplay(value)).toEqual(value);
    expect(agentEventSchema.safeParse(toolEnd(value)).success).toBe(true);
  });

  it.each(Object.entries(INVALID))('refuses %s, and so does the hub frame', (_name, value) => {
    expect(readFinanceDisplay(value)).toBeUndefined();
    expect(agentEventSchema.safeParse(toolEnd(value)).success).toBe(false);
  });

  it('lets a tool result without a card through the hub frame as before', () => {
    expect(agentEventSchema.safeParse(toolEnd(undefined)).success).toBe(true);
  });

  it.each([1, FINANCE_MAX_SERIES])('fits four symbols with %s series of 300 points in one frame', (count) => {
    // Closes with every digit a double can have, as Yahoo sends them.
    const t = points(FINANCE_MAX_POINTS).map((n) => 1_798_036_200 + n * 300);
    const c = points(FINANCE_MAX_POINTS).map((n) => 100_000 + n / 7);
    const series = FINANCE_RANGES.slice(0, count).map((range) => ({ range, t, c }));
    const finance = { ...quote, quotes: Array(FINANCE_MAX_QUOTES).fill({ ...apple, series }) };
    const line = JSON.stringify({
      kind: 'event',
      sessionId: 's1',
      seq: 1,
      turnId: 't1',
      at: AT,
      event: toolEnd(finance),
    });
    expect(Buffer.byteLength(line)).toBeLessThan(MAX_FRAME_BYTES);
    expect(decodeFrame(line).ok).toBe(true);
  });

  it('leaves out an optional value that is undefined', () => {
    const read = readFinanceDisplay({ ...withQuote({ volume: undefined }) }) as QuoteDisplay;
    expect(read.quotes[0]).not.toHaveProperty('volume');
  });

  it('returns a copy, so nothing a frame carried is shared with the transcript', () => {
    const readQuote = readFinanceDisplay(quote) as QuoteDisplay;
    expect(readQuote.quotes[0]).not.toBe(apple);
    expect(readQuote.quotes[0].series[0]).not.toBe(day);
    expect(readQuote.quotes[0].series[0].c).not.toBe(day.c);
    const readCompany = readFinanceDisplay(company) as CompanyDisplay;
    expect(readCompany.facts).not.toBe(company.facts);
    expect(readCompany.years[0]).not.toBe(company.years[0]);
  });
});

describe('building a finance value', () => {
  it('makes a quote with its name and exchange as plain labels', () => {
    const messy = { ...apple, name: `Apple\n${'x'.repeat(100)}`, exchange: ' Nasdaq\tGS ' };
    const built = buildQuoteDisplay({ at: AT, range: '1d', quotes: [messy] });
    expect(built?.quotes[0].name).toMatch(/^Apple x+…$/);
    expect(built?.quotes[0].name.length).toBe(80);
    expect(built?.quotes[0].exchange).toBe('Nasdaq GS');
  });

  it('makes a company with its text plain and its summary cut at 600', () => {
    const { kind: _kind, ...input } = company;
    const built = buildCompanyDisplay({ ...input, sector: 'Tech\nnology', summary: `One.\n\n${'y'.repeat(700)}` });
    expect(built?.sector).toBe('Tech nology');
    expect(built?.summary).toMatch(/^One\. y+…$/);
    expect(built?.summary?.length).toBe(600);
    expect(buildCompanyDisplay(input)).toEqual(company);
  });

  it('gives nothing, not a repaired card, for values the reader refuses', () => {
    expect(buildQuoteDisplay({ at: AT, range: '1d', quotes: [] })).toBeUndefined();
    expect(buildQuoteDisplay({ at: AT, range: '1d', quotes: [{ ...apple, price: Number.NaN }] })).toBeUndefined();
    const { kind: _kind, ...input } = company;
    expect(buildCompanyDisplay({ ...input, website: 'http://www.apple.com' })).toBeUndefined();
  });
});

describe('thinning a series', () => {
  it('cuts 1,000 points to 300, evenly, from the first to the last', () => {
    const thin = thinSeries(points(1000), points(1000));
    expect(thin.t).toHaveLength(300);
    expect(thin.c).toEqual(thin.t);
    expect(thin.t[0]).toBe(1);
    expect(thin.t.at(-1)).toBe(1000);
    const gaps = thin.t.slice(1).map((t, i) => t - thin.t[i]);
    expect(Math.min(...gaps)).toBe(3);
    expect(Math.max(...gaps)).toBe(4);
  });

  it('drops null closes with their times', () => {
    expect(thinSeries([1, 2, 3, 4], [null, 20, null, 40])).toEqual({ t: [2, 4], c: [20, 40] });
    expect(thinSeries([1, 2], [null, null])).toEqual({ t: [], c: [] });
  });

  it('keeps 300 points as they are', () => {
    expect(thinSeries(points(300), points(300)).t).toEqual(points(300));
  });
});

describe('the change over a range', () => {
  const month = { range: '1mo' as const, t: [1, 2], c: [200, 342.43] };

  it('runs from the previous close on one day, series or not', () => {
    const change = rangeChange({ ...apple, series: [] }, '1d');
    expect(change?.from).toBe(341.54);
    expect(change?.abs).toBeCloseTo(0.89, 6);
    expect(change?.pct).toBeCloseTo(0.2606, 3);
  });

  it("runs from the series' first close on any other range", () => {
    const change = rangeChange({ ...apple, price: 150, series: [day, month] }, '1mo');
    expect(change).toEqual({ from: 200, abs: -50, pct: -25 });
  });

  it('is zero on a flat series', () => {
    const flat = { ...month, c: [342.43, 342.43] };
    expect(rangeChange({ ...apple, series: [flat] }, '1mo')).toEqual({ from: 342.43, abs: 0, pct: 0 });
  });

  it('is undefined without a base', () => {
    expect(rangeChange({ ...apple, series: [] }, '1mo')).toBeUndefined();
    expect(rangeChange({ ...apple, series: [{ ...month, t: [], c: [] }] }, '1mo')).toBeUndefined();
    expect(rangeChange({ ...apple, asset: 'future', previousClose: 0 }, '1d')).toBeUndefined();
  });

  it('keeps the sign of the move when the base is below zero', () => {
    const oil: Quote = { ...apple, asset: 'future', previousClose: -40, price: 10 };
    expect(rangeChange(oil, '1d')).toEqual({ from: -40, abs: 50, pct: 125 });
  });
});

describe("a market's time zone", () => {
  it("is the quote's own, and UTC when it has none or one Intl does not know", () => {
    expect(marketZone({ zone: 'Australia/Sydney' })).toBe('Australia/Sydney');
    expect(marketZone({})).toBe('UTC');
    expect(marketZone({ zone: 'Mars/Olympus' })).toBe('UTC');
  });
});

describe('writing numbers', () => {
  it.each([
    [3565, 0, '3,565'],
    [1.0689, 4, '1.0689'],
    [-37.63, 2, '-37.63'],
    [342.4, 2, '342.40'],
    [104_250.5, 2, '104,250.50'],
    [-0.001, 2, '0.00'],
  ])('writes the price %s with %s decimals as %s', (n, decimals, text) => {
    expect(formatPrice(n, decimals)).toBe(text);
  });

  it.each([
    [4_976_254_910_464, '4.98T'],
    [391_035_000_000, '391.04B'],
    [-2_100_000, '-2.1M'],
    [1_000_000, '1M'],
    [999_999_999, '1B'],
    [164_000, '164,000'],
    [-1234.5, '-1,234.5'],
    [0, '0'],
    [-0.001, '0'],
    [-0.01, '-0.01'],
  ])('writes %s as %s', (n, text) => {
    expect(formatBig(n)).toBe(text);
  });
});

describe("the digits of a company's share price", () => {
  const yen = { currency: 'JPY', price: 2845, previousClose: 2800, facts: { yearLow: 2000, yearHigh: 3000 } };

  it('are none in yen only when every price on the card is whole', () => {
    expect(companyDecimals(yen)).toBe(0);
    expect(companyDecimals({ ...yen, facts: {} })).toBe(0);
    expect(companyDecimals({ ...yen, price: 2845.0000001 })).toBe(0);
    for (const change of [
      { price: 155.9 },
      { previousClose: 155.6 },
      { facts: { yearLow: 1.5 } },
      { facts: { yearHigh: 9.5 } },
    ])
      expect(companyDecimals({ ...yen, ...change })).toBe(2);
    // The other figures are not prices.
    expect(companyDecimals({ ...yen, facts: { eps: 8.31 } })).toBe(0);
  });

  it('are two in dollars, whole or not', () => {
    expect(companyDecimals({ ...yen, currency: 'USD' })).toBe(2);
  });
});

describe("a currency's own decimals", () => {
  it('is none for yen and won, and two for dollars', () => {
    expect(['JPY', 'KRW', 'USD', 'EUR'].map(currencyDecimals)).toEqual([0, 0, 2, 2]);
  });

  it("is two for Yahoo's pence and US cents, and for a code that is not a currency's", () => {
    expect(['GBp', 'USX', 'USDT', ''].map(currencyDecimals)).toEqual([2, 2, 2, 2]);
  });
});
