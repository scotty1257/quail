import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCompanyDisplay,
  buildQuoteDisplay,
  FINANCE_MAX_POINTS,
  FINANCE_MAX_TIME,
  FINANCE_RANGES,
  type FinanceRange,
} from '../src/interaction/finance';
import {
  fetchChart,
  fetchReturn,
  fetchSummary,
  NotACompany,
  resetYahooSession,
  SymbolNotFound,
  searchSymbols,
} from '../src/tools/finance/yahoo';
import { dailyReply, type Session } from './fake-yahoo';

/**
 * The Yahoo Finance client against trimmed live captures (2026-12-23), so nothing leaves the machine. Any host or path
 * a test did not expect answers 503.
 */

// biome-ignore lint/suspicious/noExplicitAny: the tests reach into Yahoo's replies to change one field.
type Json = any;
const fixture = (name: string): Json =>
  JSON.parse(readFileSync(new URL(`./fixtures/finance/${name}.json`, import.meta.url), 'utf8'));

const TOO_MANY = 'Yahoo Finance refused the request (HTTP 429). Wait a minute and ask again.';
const UNREADABLE = 'Yahoo Finance sent an answer quail could not read. Try again, or use web_search.';
const UNREACHABLE = 'Could not reach Yahoo Finance. Check the connection and ask again.';
const { signal } = new AbortController();

let asked: { url: URL; headers: Headers }[] = [];
let chart: () => Response | Promise<Response>;
let search: () => Response | Promise<Response>;
let summary: () => Response | Promise<Response>;
let crumb: () => Response | Promise<Response>;
/** How many crumbs have been given out: each is numbered, so a test sees which one a request carried. */
let crumbs = 0;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const html = (status = 200) => new Response('<!doctype html><title>Yahoo</title>', { status });
const invalidCrumb = () => json({ finance: { result: null, error: { code: 'Unauthorized' } } }, 401);
const askedFor = (path: string) => asked.filter((a) => a.url.pathname.startsWith(path));

function reply(url: URL): Response | Promise<Response> {
  if (url.host === 'fc.yahoo.com')
    return new Response('', { status: 404, headers: { 'Set-Cookie': 'A3=test-cookie; Domain=.yahoo.com; Secure' } });
  if (url.host !== 'query1.finance.yahoo.com') return new Response('', { status: 503 });
  if (url.pathname.startsWith('/v8/finance/chart/')) return chart();
  if (url.pathname === '/v1/finance/search') return search();
  if (url.pathname === '/v1/test/getcrumb') return crumb();
  if (url.pathname.startsWith('/v10/finance/quoteSummary/')) return summary();
  return new Response('', { status: 503 });
}

/** What fetch does with its signal: the answer, or the reason as soon as the signal aborts. */
function untilAborted<T>(stop: AbortSignal | null | undefined, answer: T | Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (stop?.aborted) reject(stop.reason);
    stop?.addEventListener('abort', () => reject(stop.reason));
    Promise.resolve(answer).then(resolve, reject);
  });
}

beforeEach(() => {
  resetYahooSession();
  asked = [];
  crumbs = 0;
  chart = () => json(fixture('chart-aapl-1d'));
  search = () => json(fixture('search-apple'));
  summary = () => json(fixture('summary-aapl'));
  crumb = () => new Response(`crumb/${++crumbs}`);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-23T18:00:00Z'));
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    asked.push({ url, headers: new Headers(init.headers) });
    return untilAborted(init.signal, reply(url));
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The Apple chart with its metadata, and optionally its closes, changed. */
function chartWith(meta: Json, close?: (number | null)[], name = 'chart-aapl-1d') {
  const body = fixture(name);
  const result = body.chart.result[0];
  Object.assign(result.meta, meta);
  if (close) {
    result.timestamp = close.map((_, i) => 1_798_036_200 + i * 300);
    result.indicators.quote[0].close = close;
  }
  chart = () => json(body);
}

/** The Apple summary after `change` has edited it. */
function summaryWith(change: (result: Json) => void) {
  const body = fixture('summary-aapl');
  change(body.quoteSummary.result[0]);
  summary = () => json(body);
}

describe('fetchChart', () => {
  it('reads a stock', async () => {
    const { meta, t, c } = await fetchChart('AAPL', '1d', signal);
    expect(meta).toEqual({
      symbol: 'AAPL',
      name: 'Apple Inc.',
      exchange: 'NasdaqGS',
      asset: 'stock',
      currency: 'USD',
      decimals: 2,
      price: 342.43,
      previousClose: 341.54,
      marketTime: 1_798_059_601_000,
      zone: 'America/New_York',
      state: 'open',
      dayLow: 340.38,
      dayHigh: 343.108,
      yearLow: 243.42,
      yearHigh: 360.83,
      volume: 24_339_573,
    });
    expect(t).toHaveLength(12);
    expect(c).toHaveLength(12);
  });

  it.each([
    [
      'chart-gcf-1y',
      'GC=F',
      '1y',
      { asset: 'future', name: 'Gold Feb 27', exchange: 'COMEX', zone: 'America/New_York' },
    ],
    ['chart-7203t-1y', '7203.T', '1y', { asset: 'stock', currency: 'JPY', price: 3586, zone: 'Asia/Tokyo' }],
    ['chart-eurusd-1mo', 'EURUSD=X', '1mo', { asset: 'currency', decimals: 4, name: 'EUR/USD', zone: 'Europe/London' }],
  ] as const)('reads %s, and the card accepts it', async (name, symbol, range, expected) => {
    chart = () => json(fixture(name));
    const { meta, t, c } = await fetchChart(symbol, range, signal);
    expect(meta).toMatchObject({ symbol, ...expected });
    const display = buildQuoteDisplay({ at: Date.now(), range, quotes: [{ ...meta, series: [{ range, t, c }] }] });
    expect(display).toBeDefined();
  });

  it.each([undefined, 10, '', '+10:00', 'America/New York', 'x'.repeat(65)])(
    'leaves out %j as a time zone, and keeps the card',
    async (exchangeTimezoneName) => {
      chartWith({ exchangeTimezoneName });
      const { meta } = await fetchChart('AAPL', '1d', signal);
      expect(meta.zone).toBeUndefined();
      const display = buildQuoteDisplay({ at: Date.now(), range: '1d', quotes: [{ ...meta, series: [] }] });
      expect(display?.quotes[0]).not.toHaveProperty('zone');
    },
  );

  it.each([
    ['chart-gcf-1y', 3618.6, 4505.7],
    ['chart-7203t-1y', 3595, 3353],
    ['chart-eurusd-1mo', 1.0681, 1.0908],
  ])("takes %s's previous close from yesterday, not from before the range", async (name, yesterday, beforeRange) => {
    const body = fixture(name);
    expect(body.chart.result[0].meta.chartPreviousClose).toBe(beforeRange);
    chart = () => json(body);
    expect((await fetchChart('ANY', '1y', signal)).meta.previousClose).toBe(yesterday);
  });

  it("takes Yahoo's own previous close on 5d, which is yesterday's, over the chart's", async () => {
    // As Yahoo answered for AAPL on 2026-12-23: 326.57 was the close before the five days.
    chartWith({ previousClose: 341.54, chartPreviousClose: 326.57 });
    expect((await fetchChart('AAPL', '5d', signal)).meta.previousClose).toBe(341.54);
  });

  it("uses the chart's previous close on 1d, where it is yesterday's, as for a mutual fund", async () => {
    chartWith({ previousClose: undefined, chartPreviousClose: 340, instrumentType: 'MUTUALFUND' });
    expect((await fetchChart('VFIAX', '1d', signal)).meta).toMatchObject({ asset: 'fund', previousClose: 340 });
  });

  it('gives a listing from today its own price as the previous close, so it shows no change', async () => {
    chartWith({ previousClose: undefined, chartPreviousClose: undefined, fulldayPrice: undefined });
    expect((await fetchChart('AAPL', '1d', signal)).meta.previousClose).toBe(342.43);
  });

  it('asks for the interval that suits each range', async () => {
    for (const range of FINANCE_RANGES) await fetchChart('^GSPC', range, signal);
    const intervals = asked.map(({ url }) => [url.searchParams.get('range'), url.searchParams.get('interval')]);
    expect(intervals).toEqual([
      ['1d', '5m'],
      ['5d', '30m'],
      ['1mo', '1d'],
      ['6mo', '1d'],
      // By its bounds: see "this year's chart".
      [null, '1d'],
      ['1y', '1d'],
      ['5y', '1wk'],
      ['max', '3mo'],
    ] satisfies [FinanceRange | null, string][]);
    expect(asked[0].url.pathname).toBe('/v8/finance/chart/%5EGSPC');
  });

  // Apple's periods on 2026-12-22: pre 09:00, regular 14:30, post 21:00, over at 01:00 UTC.
  it.each([
    ['before the open', '2026-12-22T10:00:00Z', 'pre'],
    ['in the session', '2026-12-22T15:00:00Z', 'open'],
    ['at the closing bell', '2026-12-22T21:00:00Z', 'post'],
    ['at the weekend', '2026-12-26T15:00:00Z', 'closed'],
  ])('says the market state %s', async (_when, now, state) => {
    const day = (from: string, to: string) => ({ start: Date.parse(from) / 1000, end: Date.parse(to) / 1000 });
    chartWith({
      currentTradingPeriod: {
        pre: day('2026-12-22T09:00:00Z', '2026-12-22T14:30:00Z'),
        regular: day('2026-12-22T14:30:00Z', '2026-12-22T21:00:00Z'),
        post: day('2026-12-22T21:00:00Z', '2026-12-23T01:00:00Z'),
      },
    });
    vi.setSystemTime(new Date(now));
    expect((await fetchChart('AAPL', '1d', signal)).meta.state).toBe(state);
  });

  it('drops null closes and thins a long series', async () => {
    chartWith({}, [1, null, 3]);
    expect(await fetchChart('AAPL', '1d', signal)).toMatchObject({ t: [1_798_036_200, 1_798_036_800], c: [1, 3] });
    chartWith(
      {},
      Array.from({ length: 900 }, (_, i) => i + 1),
    );
    const { t, c } = await fetchChart('AAPL', '1d', signal);
    expect([t.length, c.length, c.at(-1)]).toEqual([FINANCE_MAX_POINTS, FINANCE_MAX_POINTS, 900]);
  });

  it('drops a point whose time no Date holds, and keeps the last that one does', async () => {
    const body = fixture('chart-aapl-1d');
    const [last, past] = [FINANCE_MAX_TIME / 1000, FINANCE_MAX_TIME / 1000 + 1];
    body.chart.result[0].timestamp = [-past, 1, 1e300, last, past];
    body.chart.result[0].indicators.quote[0].close = [1, 2, 3, 4, 5];
    chart = () => json(body);
    expect(await fetchChart('AAPL', '1d', signal)).toMatchObject({ t: [1, last], c: [2, 4] });
  });

  it('treats a price time no Date holds as a missing one', async () => {
    for (const regularMarketTime of [undefined, 1e300, FINANCE_MAX_TIME / 1000 + 1]) {
      chartWith({ regularMarketTime });
      await expect(fetchChart('AAPL', '1d', signal)).rejects.toThrow(UNREADABLE);
    }
    chartWith({ regularMarketTime: FINANCE_MAX_TIME / 1000 });
    expect((await fetchChart('AAPL', '1d', signal)).meta.marketTime).toBe(FINANCE_MAX_TIME);
  });

  it('gives an empty series when there is nothing to chart', async () => {
    const body = fixture('chart-aapl-1d');
    delete body.chart.result[0].timestamp;
    body.chart.result[0].indicators.quote = [{}];
    chart = () => json(body);
    expect(await fetchChart('AAPL', '1d', signal)).toMatchObject({ t: [], c: [] });
    chartWith({}, [null, null]);
    expect(await fetchChart('AAPL', '1d', signal)).toMatchObject({ t: [], c: [] });
  });

  it("keeps a future's prices below zero, and drops a stock's", async () => {
    const below = { regularMarketPrice: -37.63, previousClose: 0, regularMarketDayLow: -40.32 };
    chartWith({ ...below, instrumentType: 'FUTURE' }, [10, 0, -37.63]);
    const oil = await fetchChart('CL=F', '1d', signal);
    expect(oil.meta).toMatchObject({ price: -37.63, previousClose: 0, dayLow: -40.32 });
    expect(oil.c).toEqual([10, 0, -37.63]);

    chartWith({ regularMarketDayLow: 0 }, [10, 0, 11]);
    const stock = await fetchChart('AAPL', '1d', signal);
    expect(stock.meta.dayLow).toBeUndefined();
    expect(stock.c).toEqual([10, 11]);
  });

  it('cleans the name, and falls back to the symbol when nothing is left', async () => {
    chartWith({ longName: 'Apple\u202e\n Inc.' });
    expect((await fetchChart('AAPL', '1d', signal)).meta.name).toBe('Apple Inc.');
    chartWith({ longName: '\u202e\n', shortName: undefined });
    expect((await fetchChart('AAPL', '1d', signal)).meta.name).toBe('AAPL');
  });

  it('says which symbol was not found', async () => {
    chart = () => json({ chart: { result: null, error: { code: 'Not Found' } } }, 404);
    await expect(fetchChart('NOTATHING', '1d', signal)).rejects.toThrow(
      'No market symbol found for "NOTATHING". Try the ticker.',
    );
  });

  it('names Yahoo and what to try when it is refused or sent something else', async () => {
    chart = () => html(429);
    await expect(fetchChart('AAPL', '1d', signal)).rejects.toThrow(TOO_MANY);
    for (const body of [html(), json(null), json({ chart: {} })]) {
      chart = () => body;
      await expect(fetchChart('AAPL', '1d', signal)).rejects.toThrow(UNREADABLE);
    }
    chartWith({ instrumentType: 'OPTION' });
    await expect(fetchChart('AAPL', '1d', signal)).rejects.toThrow(UNREADABLE);
  });
});

describe("this year's chart", () => {
  /** A chart whose daily closes are stamped at `times`: 1, 2, 3 and so on. */
  const daily = (meta: Json, times: string[]) => {
    const body = fixture('chart-aapl-1d');
    const [result] = body.chart.result;
    Object.assign(result.meta, meta);
    result.timestamp = times.map((time) => Date.parse(time) / 1000);
    result.indicators.quote[0].close = times.map((_, i) => i + 1);
    chart = () => json(body);
  };
  const ytd = async () => {
    const { t, c } = await fetchChart('ANY', 'ytd', signal);
    return { first: new Date(t[0] * 1000).toISOString(), c };
  };

  it('is asked for from 22 December of last year until now, and not as a range', async () => {
    await fetchChart('AAPL', 'ytd', signal);
    expect(Object.fromEntries(asked[0].url.searchParams)).toEqual({
      period1: String(Date.parse('2025-12-22T00:00:00Z') / 1000),
      period2: String(Date.parse('2026-12-23T18:00:00Z') / 1000),
      interval: '1d',
    });
  });

  it("starts at a share's final close of last year", async () => {
    daily({}, ['2025-12-30T14:30:00Z', '2025-12-31T14:30:00Z', '2026-01-02T14:30:00Z', '2026-12-23T14:30:00Z']);
    expect(await ytd()).toEqual({ first: '2025-12-31T14:30:00.000Z', c: [2, 3, 4] });
  });

  it("starts at a future's too, whatever Yahoo gives as the close before the range", async () => {
    // Midnight in New York, as Yahoo stamps gold.
    daily({ instrumentType: 'FUTURE', chartPreviousClose: 99 }, [
      '2025-12-30T05:00:00Z',
      '2025-12-31T05:00:00Z',
      '2026-01-02T05:00:00Z',
    ]);
    expect(await ytd()).toEqual({ first: '2025-12-31T05:00:00.000Z', c: [2, 3] });
  });

  it('is the points there are for a listing from this year', async () => {
    daily({}, ['2026-03-10T13:30:00Z', '2026-03-11T13:30:00Z']);
    expect(await ytd()).toEqual({ first: '2026-03-10T13:30:00.000Z', c: [1, 2] });
  });

  it('does not take a first session stamped on 31 December UTC for last year’s', async () => {
    const times = ['2025-12-30T23:00:00Z', '2025-12-31T23:00:00Z', '2026-01-01T23:00:00Z'];
    // 10:00 on 31 December, 1 January and 2 January in Sydney.
    daily({ exchangeTimezoneName: 'Australia/Sydney' }, times);
    expect(await ytd()).toEqual({ first: '2025-12-30T23:00:00.000Z', c: [1, 2, 3] });
    // With no zone the days are UTC's.
    daily({ exchangeTimezoneName: undefined }, times);
    expect(await ytd()).toEqual({ first: '2025-12-31T23:00:00.000Z', c: [2, 3] });
  });

  it.each([
    ['2026-12-31T23:59:00Z', '2025-12-22'],
    // Still 31 December in New York and as far west as there is a market.
    ['2027-01-01T00:01:00Z', '2025-12-22'],
    ['2027-01-01T13:59:00Z', '2025-12-22'],
    ['2027-01-01T14:00:00Z', '2026-12-22'],
  ])('is asked for at %s from %s, the earlier of the years it can be', async (now, from) => {
    vi.setSystemTime(new Date(now));
    await fetchChart('AAPL', 'ytd', signal);
    expect(asked[0].url.searchParams.get('period1')).toBe(String(Date.parse(`${from}T00:00:00Z`) / 1000));
  });

  it.each([
    ['before midnight UTC', '2026-12-31T23:59:00Z', '2025-12-31', [2, 3, 4]],
    ['after it, still 31 December in New York', '2027-01-01T00:01:00Z', '2025-12-31', [2, 3, 4]],
    ['before midnight in New York', '2027-01-01T04:59:00Z', '2025-12-31', [2, 3, 4]],
    // The new year has no session yet, so there is only the close it will be measured from.
    ['after it', '2027-01-01T05:01:00Z', '2026-12-31', [4]],
  ])("is a New York share's own year %s", async (_when, now, first, c) => {
    vi.setSystemTime(new Date(now));
    const stamps = ['2025-12-30', '2025-12-31', '2026-01-02', '2026-12-31'].map((day) => `${day}T14:30:00Z`);
    daily({}, stamps);
    expect(await ytd()).toEqual({ first: `${first}T14:30:00.000Z`, c });
  });

  it.each([
    ['late on 31 December', '2026-12-31T14:59:00Z', '2025-12-30', [1, 2, 3]],
    ['early on 1 January', '2026-12-31T15:01:00Z', '2026-12-30', [3]],
  ])("is a Tokyo share's own year %s, Tokyo time", async (_when, now, first, c) => {
    vi.setSystemTime(new Date(now));
    daily(
      { exchangeTimezoneName: 'Asia/Tokyo' },
      ['2025-12-30', '2026-01-05', '2026-12-30'].map((d) => `${d}T00:00:00Z`),
    );
    expect(await ytd()).toEqual({ first: `${first}T00:00:00.000Z`, c });
  });

  it('starts at the last day that has a close, and is thinned after the cut', async () => {
    const start = Date.parse('2025-12-22T14:30:00Z');
    daily(
      {},
      Array.from({ length: 367 }, (_, i) => new Date(start + i * 86_400_000).toISOString()),
    );
    const body = (await (chart() as Response).json()) as Json;
    // No close on 31 December, the tenth day.
    body.chart.result[0].indicators.quote[0].close[9] = null;
    chart = () => json(body);
    const { first, c } = await ytd();
    expect(first).toBe('2025-12-30T14:30:00.000Z');
    expect([c.length, c[0], c.at(-1)]).toEqual([FINANCE_MAX_POINTS, 9, 367]);
  });
});

describe('a price in a currency with no minor unit', () => {
  /** Toyota, whose every figure is whole, with `change` made to it. */
  const tokyo = async (change: Json, name = 'chart-7203t-1y') => {
    chartWith(change, undefined, name);
    return (await fetchChart('7203.T', '1y', signal)).meta;
  };

  it.each([
    ['price', { regularMarketPrice: 155.9 }],
    ['previous close', { previousClose: 155.6 }],
    ['day low', { regularMarketDayLow: 155.1 }],
    ['day high', { regularMarketDayHigh: 156.2 }],
  ])("keeps Yahoo's digits when its %s is in fractions", async (_what, change) => {
    expect((await tokyo({ ...change, priceHint: 1 })).decimals).toBe(1);
    expect((await tokyo(change)).decimals).toBe(2);
  });

  it('is whole within the noise of a float, and when a figure is missing', async () => {
    expect((await tokyo({ regularMarketPrice: 3586.0000001, regularMarketDayLow: 3556.9999999 })).decimals).toBe(0);
    expect((await tokyo({ fiftyTwoWeekLow: undefined, regularMarketDayLow: undefined })).decimals).toBe(0);
  });

  it('is whole when only its 52-week range is in fractions, as an adjusted one can be', async () => {
    expect((await tokyo({ fiftyTwoWeekLow: 2470.5, fiftyTwoWeekHigh: 3813.5 })).decimals).toBe(0);
  });

  it("is written whole when the day's figures are, whatever Yahoo hints", async () => {
    // Yahoo hints 2 for Tokyo shares, which would print 3,586.00 JPY beside a company card saying 3,586 JPY.
    const toyota = fixture('chart-7203t-1y');
    expect(toyota.chart.result[0].meta.priceHint).toBe(2);
    chart = () => json(toyota);
    expect((await fetchChart('7203.T', '1y', signal)).meta.decimals).toBe(0);
  });

  it.each(['ETF', 'MUTUALFUND'])('is written whole for a fund too (%s)', async (instrumentType) => {
    chartWith({ instrumentType }, undefined, 'chart-7203t-1y');
    expect((await fetchChart('1306.T', '1y', signal)).meta.decimals).toBe(0);
  });

  it.each([
    // Dollar-yen at 155.93: whole yen would print a day's move of 0.34 as 0.
    [
      'a currency pair',
      { symbol: 'USDJPY=X', instrumentType: 'CURRENCY', regularMarketPrice: 155.93, priceHint: 3 },
      3,
    ],
    ['an index', { symbol: '^N225', instrumentType: 'INDEX', regularMarketPrice: 50_123.45, priceHint: 2 }, 2],
  ])("keeps Yahoo's hint for %s", async (_what, meta, decimals) => {
    chartWith(meta, undefined, 'chart-7203t-1y');
    const read = (await fetchChart(meta.symbol, '1y', signal)).meta;
    expect(read).toMatchObject({ currency: 'JPY', decimals });
  });
});

describe('a card without an exchange name', () => {
  it.each([
    ['EQUITY', 'Stock'],
    ['ETF', 'ETF'],
    ['MUTUALFUND', 'Fund'],
    ['INDEX', 'Index'],
    ['FUTURE', 'Future'],
    ['CURRENCY', 'Currency'],
    ['CRYPTOCURRENCY', 'Crypto'],
  ])('is still drawn for %s, saying %s', async (instrumentType, word) => {
    chartWith({ instrumentType, fullExchangeName: undefined, exchangeName: undefined });
    const { meta } = await fetchChart('AAPL', '1d', signal);
    const display = buildQuoteDisplay({ at: Date.now(), range: '1d', quotes: [{ ...meta, series: [] }] });
    expect(display?.quotes[0].exchange).toBe(word);
  });

  it.each([
    ['CURRENCY', 'CCY', 'Currency'],
    ['CRYPTOCURRENCY', 'CCC', 'Crypto'],
    ['INDEX', 'SNP', 'Index'],
  ])("says what a %s is, not Yahoo's code for it (%s)", async (instrumentType, code, word) => {
    chartWith({ instrumentType, fullExchangeName: code, exchangeName: code });
    expect((await fetchChart('ANY', '1d', signal)).meta.exchange).toBe(word);
  });

  it.each(['EQUITY', 'ETF', 'MUTUALFUND', 'FUTURE'])('keeps the exchange of a %s', async (instrumentType) => {
    chartWith({ instrumentType, fullExchangeName: 'COMEX' });
    expect((await fetchChart('ANY', '1d', signal)).meta.exchange).toBe('COMEX');
  });

  it("takes the exchange's short name before the kind", async () => {
    chartWith({ fullExchangeName: '\n', exchangeName: 'NMS' });
    expect((await fetchChart('AAPL', '1d', signal)).meta.exchange).toBe('NMS');
  });

  it('is still drawn for a company', async () => {
    summaryWith((r) => {
      delete r.price.exchangeName;
    });
    const company = await fetchSummary('AAPL', signal);
    expect(buildCompanyDisplay({ ...company, at: Date.now() })?.exchange).toBe('Stock');
  });
});

describe('a request that gets no answer', () => {
  it('names Yahoo when there is no connection', async () => {
    chart = () => Promise.reject(new TypeError('fetch failed'));
    await expect(fetchChart('AAPL', '1d', signal)).rejects.toThrow(UNREACHABLE);
  });

  it('names Yahoo when the connection drops partway through the answer', async () => {
    const body = new ReadableStream({ pull: (c) => c.error(new TypeError('terminated')) });
    chart = () => new Response(body);
    await expect(fetchChart('AAPL', '1d', signal)).rejects.toThrow(UNREACHABLE);
  });

  it('names Yahoo when it takes longer than 20 seconds', async () => {
    const timer = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
    chart = () => new Promise(() => {});
    const waiting = fetchChart('AAPL', '1d', signal);
    timer.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    await expect(waiting).rejects.toThrow(UNREACHABLE);
    expect(timeout).toHaveBeenCalledWith(20_000);
  });

  it('passes an interrupt on unchanged, whichever request it stops', async () => {
    const never = () => new Promise<Response>(() => {});
    chart = never;
    search = never;
    summary = never;
    const reason = new DOMException('Interrupted', 'AbortError');
    const calls = [
      (stop: AbortSignal) => fetchChart('AAPL', '1d', stop),
      (stop: AbortSignal) => searchSymbols('apple', stop),
      (stop: AbortSignal) => fetchSummary('AAPL', stop),
    ];
    for (const call of calls) {
      const interrupt = new AbortController();
      const waiting = call(interrupt.signal);
      interrupt.abort(reason);
      await expect(waiting).rejects.toBe(reason);
    }
  });
});

describe('an interrupt while company figures are fetched', () => {
  it.each(['/v1/test/getcrumb', '/v10/finance/quoteSummary/'])('is passed on unchanged during %s', async (path) => {
    const never = () => new Promise<Response>(() => {});
    if (path === '/v1/test/getcrumb') crumb = never;
    else summary = never;
    const reason = new DOMException('Interrupted', 'AbortError');
    const interrupt = new AbortController();
    const waiting = fetchSummary('AAPL', interrupt.signal);
    // The requests go one after another, so the interrupt has to wait for the one it is to stop.
    await vi.waitFor(() => expect(askedFor(path)).toHaveLength(1));
    interrupt.abort(reason);
    await expect(waiting).rejects.toBe(reason);
  });
});

describe('searchSymbols', () => {
  it('lists what was found, in order, and asks for no news', async () => {
    const found = await searchSymbols('apple', signal);
    expect(found[0]).toEqual({ symbol: 'AAPL', asset: 'stock', name: 'Apple Inc.' });
    expect(found.map((f) => f.asset)).toEqual(['stock', 'future', 'future', 'future', 'stock', 'stock']);
    expect(Object.fromEntries(asked[0].url.searchParams)).toEqual({ q: 'apple', quotesCount: '6', newsCount: '0' });
  });

  it('leaves out kinds it does not know and symbols that are not one plain word', async () => {
    search = () =>
      json({
        quotes: [
          { symbol: 'AAPL270115C00300000', quoteType: 'OPTION', shortname: 'Apple call' },
          { symbol: 'AA\nPL', quoteType: 'EQUITY' },
          { quoteType: 'EQUITY' },
          null,
          { symbol: 'AAPL', quoteType: 'EQUITY' },
        ],
      });
    expect(await searchSymbols('apple', signal)).toEqual([{ symbol: 'AAPL', asset: 'stock', name: 'AAPL' }]);
  });

  it('fails on a refusal and on a page', async () => {
    search = () => html(429);
    await expect(searchSymbols('apple', signal)).rejects.toThrow(TOO_MANY);
    search = () => html();
    await expect(searchSymbols('apple', signal)).rejects.toThrow(UNREADABLE);
  });
});

describe('fetchSummary', () => {
  it('reads a company, and the card accepts it', async () => {
    const company = await fetchSummary('AAPL', signal);
    expect(company).toMatchObject({
      symbol: 'AAPL',
      name: 'Apple Inc.',
      exchange: 'NasdaqGS',
      currency: 'USD',
      price: 342.43,
      previousClose: 341.54,
      sector: 'Technology',
      industry: 'Consumer Electronics',
      country: 'United States',
      employees: 167_000,
      website: 'https://www.apple.com',
      nextEarnings: '2027-01-28',
      financialCurrency: 'USD',
    });
    expect(company.facts).toEqual({
      marketCap: 4_976_254_910_464,
      pe: 38.175026,
      forwardPe: 32.387398,
      eps: 8.97,
      dividendYield: 0.0033000002,
      beta: 1.071,
      profitMargin: 0.27604,
      revenueGrowth: expect.any(Number),
      yearLow: 243.42,
      yearHigh: 360.83,
    });
    expect(company.years.map((y) => y.label)).toEqual(['2023', '2024', '2025', '2026']);
    expect(company.quarters.at(-1)).toEqual({
      label: '3Q2026',
      revenue: 114_477_000_000,
      earnings: 30_711_000_000,
    });
    expect(buildCompanyDisplay({ ...company, at: Date.now() })).toBeDefined();
  });

  it('cuts the description at a word', async () => {
    const full: string = fixture('summary-aapl').quoteSummary.result[0].assetProfile.longBusinessSummary;
    const { summary: text = '' } = await fetchSummary('AAPL', signal);
    expect(text.length).toBeLessThanOrEqual(600);
    expect(text.length).toBeGreaterThan(570);
    expect(text.endsWith('…')).toBe(true);
    const kept = text.slice(0, -1);
    expect(full.startsWith(kept)).toBe(true);
    expect(full[kept.length]).toMatch(/[\s,;.]/);
  });

  it.each(['http://www.apple.com', 'https://apple.com@evil.example/', 'javascript:alert(1)', 'apple.com'])(
    'drops the website %s and keeps the card',
    async (website) => {
      summaryWith((r) => {
        r.assetProfile.website = website;
      });
      const company = await fetchSummary('AAPL', signal);
      expect(company.website).toBeUndefined();
      expect(buildCompanyDisplay({ ...company, at: Date.now() })).toBeDefined();
    },
  );

  it('keeps the card when Yahoo leaves out everything but the price', async () => {
    summaryWith((r) => {
      for (const key of Object.keys(r)) if (key !== 'price') delete r[key];
      r.price.marketCap = {};
    });
    const company = await fetchSummary('AAPL', signal);
    expect(company).toMatchObject({ years: [], quarters: [] });
    expect(buildCompanyDisplay({ ...company, at: Date.now() })?.facts).toEqual({});
  });

  it('keeps a loss, and leaves out a period with a figure missing', async () => {
    summaryWith((r) => {
      r.earnings.financialsChart.yearly[3].earnings.raw = -5;
      r.earnings.financialsChart.yearly[0].revenue = {};
    });
    const { years } = await fetchSummary('AAPL', signal);
    expect(years.map((y) => y.label)).toEqual(['2024', '2025', '2026']);
    expect(years[2].earnings).toBe(-5);
  });

  it('leaves out an earnings date that has passed', async () => {
    vi.setSystemTime(new Date('2027-01-28T23:00:00Z'));
    expect((await fetchSummary('AAPL', signal)).nextEarnings).toBe('2027-01-28');
    vi.setSystemTime(new Date('2027-01-29T01:00:00Z'));
    expect((await fetchSummary('AAPL', signal)).nextEarnings).toBeUndefined();
  });

  it.each([FINANCE_MAX_TIME, Date.UTC(10_000, 0, 1), 1e300])(
    'leaves out an earnings date too far off to be written as a day (%s)',
    async (ms) => {
      summaryWith((r) => {
        r.calendarEvents.earnings.earningsDate[0].raw = ms / 1000;
      });
      const company = await fetchSummary('AAPL', signal);
      expect(company.nextEarnings).toBeUndefined();
      expect(buildCompanyDisplay({ ...company, at: Date.now() })).toBeDefined();
    },
  );

  it('says what kind of thing it is when it is not a company', async () => {
    summaryWith((r) => {
      r.price.quoteType = 'FUTURE';
    });
    const error = await fetchSummary('GC=F', signal).catch((e) => e);
    expect(error).toBeInstanceOf(NotACompany);
    expect(error.asset).toBe('future');
  });

  it('says which symbol was not found', async () => {
    summary = () => json({ quoteSummary: { result: null, error: { code: 'Not Found' } } }, 404);
    const error = await fetchSummary('NOTATHING', signal).catch((e) => e);
    expect(error).toBeInstanceOf(SymbolNotFound);
    expect(error).toMatchObject({
      text: 'NOTATHING',
      message: 'No market symbol found for "NOTATHING". Try the ticker.',
    });
  });
});

describe('the cookie and crumb', () => {
  const crumbsSent = () => askedFor('/v10/').map(({ url }) => url.searchParams.get('crumb'));

  it('are fetched once for two summaries, and sent with both', async () => {
    await fetchSummary('AAPL', signal);
    await fetchSummary('AAPL', signal);
    expect(crumbs).toBe(1);
    expect(crumbsSent()).toEqual(['crumb/1', 'crumb/1']);
    for (const path of ['/v1/test/getcrumb', '/v10/'])
      expect(askedFor(path)[0].headers.get('cookie')).toBe('A3=test-cookie');
  });

  it('are asked for as Yahoo requires: any type of answer, and not as quail', async () => {
    await fetchSummary('AAPL', signal);
    const { headers } = askedFor('/v1/test/getcrumb')[0];
    expect(headers.get('accept')).toBe('*/*');
    expect(headers.get('user-agent')).toBe('Mozilla/5.0');
  });

  it('are fetched again once after a 401', async () => {
    const answers = [invalidCrumb(), json(fixture('summary-aapl'))];
    summary = () => answers.shift()!;
    expect((await fetchSummary('AAPL', signal)).symbol).toBe('AAPL');
    expect(crumbsSent()).toEqual(['crumb/1', 'crumb/2']);
  });

  it('give up after a second 401, and start afresh the next time', async () => {
    summary = invalidCrumb;
    await expect(fetchSummary('AAPL', signal)).rejects.toThrow('Yahoo Finance refused the request (HTTP 401).');
    expect(crumbsSent()).toEqual(['crumb/1', 'crumb/2']);
    summary = () => json(fixture('summary-aapl'));
    await fetchSummary('AAPL', signal);
    expect(crumbsSent().at(-1)).toBe('crumb/3');
  });

  it('are not retried after a rate limit or a page', async () => {
    summary = () => html(429);
    await expect(fetchSummary('AAPL', signal)).rejects.toThrow(TOO_MANY);
    summary = () => html();
    await expect(fetchSummary('AAPL', signal)).rejects.toThrow(UNREADABLE);
    expect(crumbs).toBe(1);
  });

  it('do not blame the symbol when their own address is gone', async () => {
    crumb = () => new Response('', { status: 404 });
    await expect(fetchSummary('AAPL', signal)).rejects.toThrow('Yahoo Finance refused the request (HTTP 404).');
  });

  it('are not kept when Yahoo refuses the crumb or sends a page for it', async () => {
    crumb = () => new Response('Too Many Requests', { status: 429 });
    await expect(fetchSummary('AAPL', signal)).rejects.toThrow(TOO_MANY);
    crumb = () => html();
    await expect(fetchSummary('AAPL', signal)).rejects.toThrow(UNREADABLE);
    expect(askedFor('/v10/')).toEqual([]);
  });
});

describe('a return with dividends', () => {
  const since = async (day: string, sessions: Session[], meta: Json = {}) => {
    chart = () => json(dailyReply(sessions, meta));
    return fetchReturn('FXAIX', day, signal);
  };
  /** The first four sessions of a week, with a dividend on the Thursday. */
  const WEEK: Session[] = [
    ['2026-12-14', 256, 255.2],
    ['2026-12-15', 257.8, 256.94],
    ['2026-12-16', 258, 257.13],
    ['2026-12-17', 257.13, 257.13],
  ];
  beforeEach(() => vi.setSystemTime(Date.parse('2026-12-18T12:00:00Z')));

  it('loses nothing to a dividend, which takes the price down', async () => {
    expect(await since('2026-12-16', WEEK)).toMatchObject({
      meta: { symbol: 'FXAIX', asset: 'fund', currency: 'USD', name: 'Fidelity 500 Index Fund' },
      growth: 1,
      until: '2026-12-17',
    });
    expect((await since('2026-12-15', WEEK))?.growth).toBeCloseTo(257.13 / 256.94, 12);
  });

  it('starts at the last close on or before the day, over a weekend too', async () => {
    const sessions: Session[] = [
      ['2026-12-10', 90],
      ['2026-12-11', 100],
      ['2026-12-14', 110],
    ];
    for (const day of ['2026-12-11', '2026-12-12', '2026-12-13'])
      expect(await since(day, sessions), day).toMatchObject({ growth: 1.1, until: '2026-12-14' });
  });

  it('ends at the last close that has a figure', async () => {
    const sessions: Session[] = [
      ['2026-12-15', 100],
      ['2026-12-16', 120],
      ['2026-12-17', null],
    ];
    expect(await since('2026-12-15', sessions)).toMatchObject({ growth: 1.2, until: '2026-12-16' });
  });

  it('is 1 from the last close on', async () => {
    for (const day of ['2026-12-17', '2026-12-18'])
      expect(await since(day, WEEK), day).toMatchObject({ growth: 1, until: '2026-12-17' });
  });

  it('is unknown without a close by then', async () => {
    expect(await since('2026-12-13', WEEK)).toBeUndefined();
  });

  it('dates the closes in the market’s zone', async () => {
    const reply = dailyReply(
      [
        ['2026-12-15', 100],
        ['2026-12-16', 105],
      ],
      { exchangeTimezoneName: 'Australia/Sydney' },
    );
    // 10 AM in Sydney is still the day before in UTC.
    reply.chart.result[0].timestamp = ['2026-12-14T23:00:00Z', '2026-12-15T23:00:00Z'].map((t) => Date.parse(t) / 1000);
    chart = () => json(reply);
    expect(await fetchReturn('VAS.AX', '2026-12-14', signal)).toBeUndefined();
    expect(await fetchReturn('VAS.AX', '2026-12-15', signal)).toMatchObject({ growth: 1.05, until: '2026-12-16' });
  });

  it('can’t be read without adjusted closes, and says when there is no such symbol', async () => {
    chart = () => json(fixture('chart-aapl-1d'));
    await expect(fetchReturn('AAPL', '2026-12-15', signal)).rejects.toThrow(UNREADABLE);
    chart = () => json({}, 404);
    await expect(fetchReturn('NOPE', '2026-12-15', signal)).rejects.toThrow(SymbolNotFound);
  });

  it.each([
    ['2026-12-17', '1mo'],
    ['2026-12-01', '1mo'],
    ['2026-11-20', '3mo'],
    ['2026-09-15', '6mo'],
    ['2026-01-02', '1y'],
    ['2025-12-12', '2y'],
    ['2024-12-12', '5y'],
    ['2021-12-20', '10y'],
    ['2017-12-18', '10y'],
  ])('since %s is asked for as %s, without the day', async (day, range) => {
    await since(day, WEEK);
    expect(asked.map((a) => String(a.url))).toEqual([
      `https://query1.finance.yahoo.com/v8/finance/chart/FXAIX?range=${range}&interval=1d`,
    ]);
  });
});
