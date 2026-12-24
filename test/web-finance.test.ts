import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  type CompanyDisplay,
  FINANCE_MAX_TIME,
  FINANCE_RANGES,
  type FinanceRange,
  type Quote,
  type QuoteDisplay,
  readFinanceDisplay,
} from '../src/interaction/finance';
import {
  axisIndexes,
  keyedIndex,
  labelSpot,
  linePath,
  nearestIndex,
  readAt,
  scaleTicks,
  spreadLabels,
} from '../web/src/chart';
import { companyCard, compareCard, quoteCard, startRange } from '../web/src/finance';
import { CompanyView } from '../web/src/views/CompanyView';
import { QuoteView } from '../web/src/views/QuoteView';
import { contrast, declared, paintToken, THEMES, token } from './css';

/** Wednesday 23 December 2026: the close at 21:00 UTC, and the fetch fourteen minutes after it. */
const CLOSE = Date.UTC(2026, 11, 23, 21, 0);
const AT = CLOSE + 14 * 60_000;
const SOON = AT + 60_000;
const DAY = 86_400;

const clock = (now = SOON) => ({ now, locale: 'en-US', timeZone: 'UTC' });
/** Intl writes a narrow no-break space before AM and PM; a test reads an ordinary one. */
const plain = (text: string) => text.replaceAll('\u202f', ' ');

const series = (range: FinanceRange, c: number[], step = 300) => ({
  range,
  t: c.map((_, i) => CLOSE / 1000 - (c.length - 1 - i) * step),
  c,
});

const APPLE: Quote = {
  symbol: 'AAPL',
  name: 'Apple Inc.',
  exchange: 'NasdaqGS',
  asset: 'stock',
  currency: 'USD',
  decimals: 2,
  price: 342.43,
  previousClose: 341.54,
  marketTime: CLOSE,
  state: 'closed',
  dayLow: 340.38,
  dayHigh: 343.11,
  yearLow: 243.42,
  yearHigh: 360.83,
  volume: 24_339_573,
  series: [
    series('1y', [266.69, 300, 280, 342.43], DAY),
    series('1d', [341, 340.5, 342, 343, 342.43]),
    series('5d', [330, 335, 342.43], 1800),
  ],
};
const other = (symbol: string, change: Partial<Quote> = {}): Quote => ({ ...APPLE, symbol, ...change });
const one = (change: Partial<Quote> = {}, range: FinanceRange = '1d'): QuoteDisplay => ({
  kind: 'quote',
  at: AT,
  range,
  quotes: [{ ...APPLE, ...change }],
});
const many = (quotes: Quote[], range: FinanceRange = '1y'): QuoteDisplay => ({ kind: 'quote', at: AT, range, quotes });
const FOUR = many([
  other('NVDA', { name: 'NVIDIA Corporation', price: 150, series: [series('1y', [100, 120, 150], DAY)] }),
  other('AMD', { name: 'Advanced Micro Devices, Inc.', price: 90, series: [series('1y', [120, 110, 90], DAY)] }),
  APPLE,
  other('INTC', { name: 'Intel Corporation', price: 20, series: [series('1y', [20, 25, 20], DAY)] }),
]);

const B = 1e9;
const INTEL: CompanyDisplay = {
  kind: 'company',
  at: AT,
  symbol: 'INTC',
  name: 'Intel Corporation',
  exchange: 'NasdaqGS',
  currency: 'USD',
  price: 58,
  previousClose: 56.87,
  sector: 'Technology',
  summary: 'Intel designs and makes processors.',
  website: 'https://www.intel.com',
  facts: { marketCap: 276.6 * B, forwardPe: 64.4, eps: -0.06, profitMargin: -0.005, yearLow: 34.95, yearHigh: 142.35 },
  nextEarnings: '2027-01-21',
  financialCurrency: 'USD',
  years: [
    { label: '2023', revenue: 54.23 * B, earnings: 1.69 * B },
    { label: '2024', revenue: 53.1 * B, earnings: -18.76 * B },
  ],
  quarters: [{ label: 'Q1 2025', revenue: 12.67 * B, earnings: -0.82 * B }],
};

const drawQuote = (d: QuoteDisplay, now = SOON) =>
  plain(renderToStaticMarkup(createElement(QuoteView, { quote: d, ...clock(now) })));
const drawCompany = (d: CompanyDisplay, now = SOON) =>
  plain(renderToStaticMarkup(createElement(CompanyView, { company: d, ...clock(now) })));
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const quote = (d: QuoteDisplay, range = startRange(d), now = SOON) => quoteCard(d, clock(now), range);

describe('a line through values', () => {
  it('runs from the left edge to the right, the highest at the top', () => {
    expect(linePath([1, 3, 2], 100, 50)).toBe('M0 50L50 0L100 25');
  });

  it('draws equal values and a single one flat through the middle, and nothing for none', () => {
    expect(linePath([5, 5, 5], 100, 50)).toBe('M0 25L50 25L100 25');
    expect(linePath([5], 100, 50)).toBe('M0 25L100 25');
    expect(linePath([], 100, 50)).toBe('');
  });

  it('keeps to a scale it is given, and joins across a place with no value', () => {
    expect(linePath([0, null, 10], 100, 50, { lo: 0, hi: 20 })).toBe('M0 50L100 25');
    expect(linePath([null, null], 100, 50)).toBe('');
  });
});

describe('the point under the pointer', () => {
  it('is the nearest one, held to the ends', () => {
    expect(nearestIndex(49, 100, 3)).toBe(1);
    expect(nearestIndex(76, 100, 3)).toBe(2);
    expect(nearestIndex(-20, 100, 3)).toBe(0);
    expect(nearestIndex(900, 100, 3)).toBe(2);
  });

  it('is the first of one point, of none, and of a chart with no width yet', () => {
    expect([nearestIndex(50, 100, 1), nearestIndex(50, 100, 0), nearestIndex(50, 0, 5)]).toEqual([0, 0, 0]);
  });
});

describe('the keys that move the crosshair', () => {
  it('step a point, ten with Shift, and jump to the ends, never past them', () => {
    const to = (key: string, big = false, from = 50) => keyedIndex(key, big, from, 100);
    expect([to('ArrowLeft'), to('ArrowRight'), to('ArrowLeft', true), to('ArrowRight', true)]).toEqual([
      49, 51, 40, 60,
    ]);
    expect([to('Home'), to('End')]).toEqual([0, 99]);
    expect([to('ArrowLeft', false, 0), to('ArrowRight', true, 95)]).toEqual([0, 99]);
    expect(to('a')).toBeUndefined();
  });
});

describe('the scale', () => {
  it('steps by round numbers and says how many digits they need', () => {
    expect(scaleTicks(340, 343.5, 4)).toEqual({ values: [340, 341, 342, 343], digits: 0 });
    expect(scaleTicks(1.171, 1.179, 4)).toEqual({ values: [1.172, 1.174, 1.176, 1.178], digits: 3 });
    expect(scaleTicks(-10, 10, 4).values).toEqual([-10, -5, 0, 5, 10]);
  });

  it('has no steps where there is no height', () => {
    expect(scaleTicks(5, 5, 4).values).toEqual([]);
  });

  it('labels an axis where its words change, at most as often as asked', () => {
    expect(axisIndexes(['Jan', 'Jan', 'Feb', 'Feb', 'Mar'], 6)).toEqual([2, 4]);
    expect(axisIndexes(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 3)).toHaveLength(3);
    expect(axisIndexes([], 3)).toEqual([]);
  });
});

describe('the labels on a chart', () => {
  it('put the baseline’s where the price line leaves room', () => {
    const points = Array.from({ length: 11 }, (_, i) => ({ x: i * 30, y: i < 6 ? 98 : 20 }));
    expect(labelSpot(points, 100, 80, 300).x).toBeGreaterThanOrEqual(150);
    expect(labelSpot([], 100, 80, 300)).toEqual({ x: 6, y: 94 });
  });

  it('keep the ends of lines that finish together apart, and on the chart', () => {
    expect(spreadLabels([10, 12, 50], 100, 15)).toEqual([10, 25, 50]);
    expect(spreadLabels([90, 95, 99], 100, 15)).toEqual([70, 85, 100]);
  });
});

describe('a quote card', () => {
  it('names the symbol, its price and its change since the previous close', () => {
    expect(quote(one())).toMatchObject({
      name: 'Apple Inc.',
      symbol: 'AAPL',
      exchange: 'NasdaqGS',
      state: 'closed',
      price: '342.43',
      currency: 'USD',
      change: { tone: 'up', text: '0.89 (+0.26%)', when: 'last session' },
      day: '340.38 – 343.11',
      volume: '24.34M',
      year: { low: '243.42', high: '360.83' },
    });
  });

  it('says today only once the market has opened today, and the state unless it is open', () => {
    const said = (state: Quote['state']) => {
      const view = quote(one({ state }));
      return [view.state, view.change?.when, plain(view.asOf)];
    };
    expect(said('open')).toEqual([undefined, 'today', 'As of Dec 23, 9:00 PM UTC']);
    expect(said('post')).toEqual(['after hours', 'today', 'After hours. As of Dec 23, 9:00 PM UTC']);
    expect(said('pre')).toEqual(['pre-market', 'last session', 'Pre-market. As of Dec 23, 9:00 PM UTC']);
    expect(said('closed')).toEqual(['closed', 'last session', 'Closed. As of Dec 23, 9:00 PM UTC']);
  });

  it('says last session for a price from an earlier day, though the market is open', () => {
    expect(quote(one({ state: 'open', marketTime: CLOSE - DAY * 1000 })).change?.when).toBe('last session');
  });

  it('has a tab for each range it holds, shortest first, starting at the one asked for', () => {
    expect(quote(one()).tabs.map((t) => t.label)).toEqual(['1D', '5D', '1Y']);
    expect(startRange(one({}, '1y'))).toBe('1y');
    // Before the open there is no day to draw: the first range there is stands in.
    expect(startRange(one({ series: [series('1y', [1, 2]), series('5d', [1, 2])] }))).toBe('5d');
  });

  it('switches the line, the baseline and the change with the range', () => {
    const [day, year] = [quote(one(), '1d'), quote(one(), '1y')];
    expect(day.chart).toMatchObject({ base: 341.54, basePrice: '341.54', baseLabel: 'Previous close', dashed: true });
    expect(year.chart).toMatchObject({ base: 266.69, basePrice: '266.69', baseLabel: 'Start', dashed: false });
    expect(year.change).toEqual({ tone: 'up', text: '75.74 (+28.40%)', when: '1 year' });
    const [a, b] = [drawQuote(one({}, '1d')), drawQuote(one({}, '1y'))];
    const line = (out: string) => out.match(/class="finance-line" d="([^"]+)"/)?.[1];
    expect(line(a)).toBeTruthy();
    expect(line(b)).not.toBe(line(a));
    expect(a).toContain('0.89 (+0.26%)');
    expect(b).toContain('75.74 (+28.40%)');
  });

  it('says every range in words', () => {
    const when = (range: FinanceRange) => quote(one({ series: [series(range, [300, 342.43])] }, range)).change?.when;
    expect((['5d', '1mo', '6mo', 'ytd', '1y', '5y', 'max'] as const).map(when)).toEqual([
      '5 days',
      '1 month',
      '6 months',
      'this year',
      '1 year',
      '5 years',
      'all time',
    ]);
  });

  it('tells up from down by a glyph as well as a colour, and gives no glyph to a price that did not move', () => {
    expect(drawQuote(one())).toMatch(/class="finance-move" data-tone="up">▲ 0\.89 \(\+0\.26%\)</);
    expect(drawQuote(one({ price: 340 }))).toMatch(/data-tone="down">▼ 1\.54 \(-0\.45%\)</);
    const still = drawQuote(one({ price: 341.54 }));
    expect(still).toMatch(/data-tone="flat">0\.00 \(0\.00%\)</);
    expect(still).not.toMatch(/[▲▼]/);
  });

  it('reads the numbers to a screen reader and hides only the drawing from it', () => {
    expect(plain(quote(one()).summary)).toBe(
      'Apple Inc. (AAPL), NasdaqGS, closed: 342.43 USD. Up 0.89 (+0.26%) last session. ' +
        'Last session: from a low of 340.38 to a high of 343.11. 52-week range: 243.42 to 360.83. ' +
        'Closed. As of Dec 23, 9:00 PM UTC.',
    );
    const out = drawQuote(one());
    expect(out).toContain('<figcaption class="sr-only">Apple Inc. (AAPL)');
    expect(out).toMatch(/<svg[^>]*aria-hidden="true"/);
    expect(out).not.toMatch(/aria-hidden="true"[^>]*><div class="finance-tabs"/);
  });

  it('reads out the closes’ range where the day’s own is not known, and on longer ranges', () => {
    const closes = quote(one({ dayLow: undefined })).summary;
    expect(closes).toContain('Last session: from a low of 340.50 to a high of 343.00.');
    const year = quote(one(), '1y').summary;
    expect(year).toContain('Up 75.74 (+28.40%) over 1 year. Over 1 year: from a low of 266.69 to a high of 342.43.');
    const early = quote(one({ series: [] })).summary;
    expect(early).toContain('Last session: from a low of 340.38 to a high of 343.11.');
  });

  it('says "over" only where a sentence needs it', () => {
    const said = (range: FinanceRange) => quote(one({ series: [series(range, [300, 342.43])] }, range)).summary;
    expect(said('max')).toContain(') all time. All time:');
    expect(said('5d')).toContain('over 5 days. Over 5 days:');
    expect(said('ytd')).toContain(') this year. This year:');
  });

  it('says a price that did not move is unchanged', () => {
    expect(quote(one({ price: 341.54 })).summary).toContain('341.54 USD. Unchanged last session.');
    const intel = 'Intel Corporation (INTC): 20.00 USD, unchanged.';
    expect(compareCard(FOUR, clock()).summary).toContain(intel);
  });

  it('switches ranges with real buttons and reads the chart as a slider the keyboard can move', () => {
    const out = drawQuote(one());
    expect(out.match(/<button type="button"[^>]*aria-pressed="(true|false)"/g)).toHaveLength(3);
    expect(count(out, 'aria-pressed="true"')).toBe(1);
    expect(out).toMatch(/role="slider"[^>]*tabindex="0"|tabindex="0"[^>]*role="slider"/i);
    expect(out).toContain('aria-valuemax="4"');
    expect(out).toContain('aria-valuetext="Dec 23, 9:00 PM, 342.43 USD"');
  });

  describe('a daily close stamped at 23:00 UTC the evening before, as Sydney’s is', () => {
    const stamps = [Date.UTC(2026, 11, 20, 23) / 1000, Date.UTC(2026, 11, 21, 23) / 1000];
    const daily = { range: '1mo' as const, t: stamps, c: [1, 2] };
    const reader = { now: SOON, locale: 'en-US', timeZone: 'America/New_York' };
    const lastDay = (zone?: string) => {
      const chart = quoteCard(one({ zone, series: [daily] }, '1mo'), reader, '1mo').chart;
      return [chart?.whens[1], chart?.axis[1]];
    };

    it('is dated by the market’s own calendar, on the crosshair and the axis', () => {
      expect(lastDay('Australia/Sydney')).toEqual(['Dec 22, 2026', 'Dec 22']);
      expect(drawQuote(one({ zone: 'Australia/Sydney', series: [daily] }, '1mo'))).toContain(
        'aria-valuetext="Dec 22, 2026, 2.00 USD"',
      );
    });

    it('is dated in UTC when the zone is not known, without failing', () => {
      expect(lastDay()).toEqual(['Dec 21, 2026', 'Dec 21']);
      expect(lastDay('Mars/Olympus')).toEqual(['Dec 21, 2026', 'Dec 21']);
    });

    it('is dated by the first symbol’s market in a comparison', () => {
      const [sydney, newYork] = [
        other('BHP.AX', { zone: 'Australia/Sydney', series: [daily] }),
        other('AAPL', { zone: 'America/New_York', series: [daily] }),
      ];
      expect(compareCard(many([sydney, newYork], '1mo'), reader).chart?.whens[1]).toBe('Dec 22, 2026');
      expect(compareCard(many([newYork, sydney], '1mo'), reader).chart?.whens[1]).toBe('Dec 21, 2026');
    });
  });

  it('gives a time of day in the reader’s zone, not the market’s', () => {
    const view = quoteCard(one({ zone: 'Australia/Sydney' }), { ...clock(), timeZone: 'America/New_York' }, '1d');
    expect(plain(view.chart?.whens.at(-1) ?? '')).toBe('Dec 23, 4:00 PM');
    expect(plain(view.asOf)).toBe('Closed. As of Dec 23, 4:00 PM EST');
  });

  it('dates a daily close by the market’s day, whatever the reader’s time zone', () => {
    const d = one({ series: [{ range: '1y', t: [Date.UTC(2026, 11, 22) / 1000, CLOSE / 1000], c: [1, 2] }] }, '1y');
    const view = quoteCard(d, { now: SOON, locale: 'en-US', timeZone: 'America/New_York' }, '1y');
    expect(view.chart?.whens[0]).toBe('Dec 22, 2026');
  });

  it('says so once the card is more than fifteen minutes old', () => {
    expect(quote(one(), '1d', AT + 15 * 60_000).age).toBeUndefined();
    const old = quote(one(), '1d', AT + DAY * 1000);
    expect(plain(old.age ?? '')).toBe('Prices from Wed, Dec 23, 9:14 PM');
    expect(old.summary).toContain('Prices from Wed');
    expect(drawQuote(one(), AT + DAY * 1000)).toContain('Prices from Wed, Dec 23, 9:14 PM');
    expect(drawQuote(one(), AT + DAY * 1000)).toContain('As of Dec 23, 9:00 PM UTC');
  });
});

describe('a card reopened in another year', () => {
  const LATER = Date.UTC(2027, 10, 24, 12);

  it('no longer calls its day today, on the card or to a screen reader', () => {
    const view = quote(one({ state: 'open' }), '1d', LATER);
    expect(view.change?.when).toBe('that day');
    expect(view.summary).toContain('Up 0.89 (+0.26%) that day. That day: from a low of');
    const compared = compareCard(many([other('A', { state: 'open' }), APPLE], '1d'), clock(LATER));
    expect(compared.subtitle).toBe('Percent change, that day');
    expect(compared.rows.map((r) => r.change?.when)).toEqual(['that day', 'that day']);
  });

  it('no longer calls its year this one, on its button either', () => {
    const d = one({ series: [series('ytd', [300, 342.43])] }, 'ytd');
    expect(quote(d).tabs[0].said).toBe('YTD, this year');
    const view = quote(d, 'ytd', LATER);
    expect(view.change?.when).toBe('in 2026');
    expect(view.tabs[0].said).toBe('YTD, in 2026');
    expect(view.summary).toContain(') in 2026. In 2026:');
    expect(drawQuote(d, LATER)).not.toMatch(/this year/i);
    expect(compareCard({ ...FOUR, range: 'ytd' }, clock(LATER)).subtitle).toBe('Percent change, in 2026');
  });

  it('dates its prices with their year', () => {
    const view = quote(one(), '1d', LATER);
    expect(plain(view.asOf)).toBe('Closed. As of Dec 23, 2026, 9:00 PM UTC');
    expect(plain(view.age ?? '')).toBe('Prices from Wed, Dec 23, 2026, 9:14 PM');
    expect(plain(companyCard(INTEL, clock(LATER)).asOf)).toBe('Fetched Wed, Dec 23, 2026, 9:14 PM');
  });

  it('dates the times of day under the crosshair with their year too', () => {
    const last = (range: FinanceRange) => plain(quote(one(), range, LATER).chart?.whens.at(-1) ?? '');
    expect(last('1d')).toBe('Dec 23, 2026, 9:00 PM');
    expect(last('5d')).toBe('Dec 23, 2026, 9:00 PM');
  });

  it('counts the year on the reader’s own clock', () => {
    // Half past midnight UTC on 1 January is still 2026 in New York and already 2027 in London.
    const now = Date.UTC(2027, 0, 1, 0, 30);
    const said = (timeZone: string) => quoteCard(one(), { now, locale: 'en-US', timeZone }, '1d').asOf;
    expect(said('America/New_York')).not.toContain('2026');
    expect(said('Europe/London')).toContain('2026');
  });
});

describe('a card from the last moment a Date holds', () => {
  const end = FINANCE_MAX_TIME / 1000;
  const at = FINANCE_MAX_TIME;
  const last = (range: FinanceRange) =>
    other('LAST', { marketTime: at, series: [{ range, t: [-end, end], c: [341, 342.43] }] });

  it.each(FINANCE_RANGES)('draws a quote and a comparison over %s', (range) => {
    for (const quotes of [[last(range)], [last(range), last(range)]]) {
      const d = { ...many(quotes, range), at };
      expect(readFinanceDisplay(d)).toBeDefined();
      for (const now of [SOON, at]) expect(drawQuote(d, now)).not.toMatch(/NaN|undefined|Invalid/);
    }
  });

  it('draws a company', () => {
    const d = { ...INTEL, at, nextEarnings: '9999-12-31' };
    expect(readFinanceDisplay(d)).toBeDefined();
    for (const now of [SOON, at]) expect(drawCompany(d, now)).not.toMatch(/NaN|undefined|Invalid/);
  });
});

describe('a series that cannot be charted', () => {
  it('shows the numbers with no tabs and no chart when there is none', () => {
    const d = one({ series: [] }, '1y');
    expect(startRange(d)).toBeUndefined();
    const out = drawQuote(d);
    expect(out).toContain('342.43');
    expect(out).toContain('0.89 (+0.26%)');
    expect(out).toContain('No price history to chart.');
    expect(out).not.toMatch(/<button|role="slider"|<path/);
  });

  it('draws equal closes as a flat line, with nothing that is not a number', () => {
    const out = drawQuote(one({ price: 5, previousClose: 5, series: [series('1d', [5, 5, 5])] }));
    expect(out).toContain('class="finance-line"');
    expect(out).not.toMatch(/NaN|Infinity|undefined/);
  });

  it('keeps the price when there is no previous close to measure from', () => {
    const view = quote(one({ asset: 'future', previousClose: 0, series: [] }));
    expect(view.change).toBeUndefined();
    expect(view.noChange).toBe('No previous close to compare with');
    const fromZero = one({ asset: 'future', series: [series('1y', [0, 5])] }, '1y');
    expect(quote(fromZero).noChange).toBe('No starting price to compare with');
    expect(quote(fromZero).summary).toContain('No starting price to compare with.');
  });

  it('leaves out a 52-week range with nothing between its ends, and a volume of none', () => {
    const view = quote(one({ yearLow: 5, yearHigh: 5, volume: 0, dayLow: undefined }));
    expect([view.year, view.volume, view.day]).toEqual([undefined, undefined, undefined]);
    expect(drawQuote(one({ yearLow: 5, yearHigh: 5 }))).not.toMatch(/52 weeks|NaN/);
  });
});

describe('numbers that are not dollars and cents', () => {
  it('writes yen whole, a currency pair to four places and thousands grouped', () => {
    expect(quote(one({ currency: 'JPY', decimals: 0, price: 3565, previousClose: 3500 }))).toMatchObject({
      price: '3,565',
      change: { text: '65 (+1.86%)' },
    });
    expect(quote(one({ asset: 'currency', decimals: 4, price: 1.1734, previousClose: 1.17 }))).toMatchObject({
      price: '1.1734',
      change: { text: '0.0034 (+0.29%)' },
    });
    expect(quote(one({ asset: 'crypto', price: 98_765.4, previousClose: 100_000 })).price).toBe('98,765.40');
  });

  it('writes an index without a currency, on the card, under the crosshair and to a screen reader', () => {
    const index = { symbol: '^GSPC', name: 'S&P 500', exchange: 'Index', asset: 'index' as const };
    const view = quote(one(index));
    expect(view).toMatchObject({ price: '342.43' });
    expect(view.currency).toBeUndefined();
    expect(view.summary).toContain('S&P 500 (^GSPC), Index, closed: 342.43. Up 0.89');
    const out = drawQuote(one(index));
    expect(out).toContain('aria-valuetext="Dec 23, 9:00 PM, 342.43"');
    expect(out).not.toContain('USD');
    const compared = many([other('^GSPC', index), other('AMD')]);
    const { rows, summary } = compareCard(compared, clock());
    expect(rows.map((r) => r.currency)).toEqual([undefined, 'USD']);
    expect(summary).toContain('(^GSPC): 342.43, up');
    expect(count(drawQuote(compared), '<small>')).toBe(1);
  });

  it('reads a rise from a price below zero as a rise, and draws it', () => {
    const oil = one({ asset: 'future', price: -30, previousClose: -40, series: [series('1d', [-40, -37.63, -30])] });
    expect(quote(oil)).toMatchObject({ price: '-30.00', change: { tone: 'up', text: '10.00 (+25.00%)' } });
    expect(drawQuote(oil)).not.toMatch(/NaN|Infinity/);
  });

  it('writes a company’s price by its currency and its amounts in the currency it reports in', () => {
    const toyota = companyCard(
      {
        ...INTEL,
        currency: 'JPY',
        price: 3565,
        previousClose: 3500,
        financialCurrency: undefined,
        facts: { marketCap: 4.98e12 },
      },
      clock(),
    );
    expect(toyota).toMatchObject({ price: '3,565', currency: 'JPY', reportsIn: 'JPY' });
    const adjusted = { yearLow: 2470.5, yearHigh: 3813 };
    const mufg = { ...INTEL, currency: 'JPY', price: 3061, previousClose: 3030, facts: adjusted };
    expect(companyCard(mufg, clock())).toMatchObject({ price: '3,061', change: { text: '31 (+1.02%)' } });
    expect(companyCard(mufg, clock()).facts.at(-1)).toEqual({ label: '52 weeks', value: '2,471 – 3,813' });
    const tenths = { ...INTEL, currency: 'JPY', price: 155.9, previousClose: 155.6, facts: {} };
    expect(companyCard(tenths, clock())).toMatchObject({ price: '155.90', change: { text: '0.30 (+0.19%)' } });
    expect(toyota.facts[0]).toEqual({ label: 'Market cap', value: '4.98T' });
    expect(companyCard({ ...INTEL, currency: 'USD', financialCurrency: 'TWD' }, clock()).reportsIn).toBe('TWD');
  });
});

describe('a long exchange name', () => {
  it('is cut like the name, so the market’s state keeps its place', () => {
    const out = drawQuote(one({ exchange: 'X'.repeat(40) }));
    expect(out).toMatch(/finance-exchange">X{40}<\/span><span class="finance-id-part">closed<\/span>/);
    for (const part of ['.finance-id > b', '.finance-exchange'])
      expect([declared(part, 'overflow'), declared(part, 'text-overflow')]).toEqual(['hidden', 'ellipsis']);
    expect(declared('.finance-id-part', 'flex')).toBe('none');
    expect(declared('.finance-exchange', 'flex')).toBe('0 1 auto');
  });
});

describe('a comparison', () => {
  it('draws each symbol from the start of the range, told apart by dash and mark as well as colour', () => {
    const view = compareCard(FOUR, clock());
    expect(view).toMatchObject({ title: 'NVDA, AMD, AAPL and INTC', subtitle: 'Percent change, 1 year' });
    expect(view.rows.map((r) => r.change?.text)).toEqual(['+50.00%', '-25.00%', '+28.40%', '0.00%']);
    expect(view.rows.map((r) => r.change?.tone)).toEqual(['up', 'down', 'up', 'flat']);
    expect(view.chart?.lines.map((l) => l.values.filter((v) => v !== null)[0])).toEqual([0, 0, 0, 0]);
    const out = drawQuote(FOUR);
    const dashes = [
      ...out.matchAll(/<path class="finance-compare-line" data-look="(\d)"[^>]*?stroke-dasharray="([^"]+)"/g),
    ];
    // The chart's four, then the same four beside the symbols they belong to.
    expect(dashes.map((m) => m[1])).toEqual(['0', '1', '2', '3', '0', '1', '2', '3']);
    expect(new Set(dashes.slice(0, 4).map((m) => m[2])).size).toBe(4);
    expect(dashes.slice(4).map((m) => m[2])).toEqual(dashes.slice(0, 4).map((m) => m[2]));
    for (const symbol of ['NVDA', 'AMD', 'AAPL', 'INTC'])
      expect(out).toMatch(new RegExp(`class="finance-end"[^>]*>${symbol}<`));
  });

  it('reads a change that rounds to nothing under the crosshair as the row does, with no sign', () => {
    const still = [series('1y', [100_000, 100_001], DAY)];
    const out = drawQuote(many([other('A', { price: 100_001, series: still }), other('B', { series: still })]));
    expect(out).toContain(': A 0.00%, B 0.00%"');
  });

  it('has no tabs', () => {
    expect(drawQuote(FOUR)).not.toContain('<button');
  });

  it('lists a symbol with no series by its price and says it has no chart', () => {
    const view = compareCard(many([APPLE, other('NEWCO', { series: [] })]), clock());
    expect(view.chart?.lines.map((l) => l.symbol)).toEqual(['AAPL']);
    expect(view.rows[1]).toMatchObject({ symbol: 'NEWCO', price: '342.43', charted: false });
    expect(drawQuote(many([APPLE, other('NEWCO', { series: [] })]))).toContain('>no chart<');
    expect(view.summary).toContain('342.43 USD, no chart.');
  });

  it('keeps every number when nothing can be charted, as before the open', () => {
    const early = many([other('A', { series: [], state: 'pre' }), other('B', { series: [], state: 'pre' })], '1d');
    expect(compareCard(early, clock())).toMatchObject({ chart: undefined, subtitle: 'Percent change, last session' });
    const out = drawQuote(early);
    expect(count(out, '+0.26%')).toBeGreaterThanOrEqual(2);
    expect(count(out, '>no chart<')).toBe(2);
    expect(out).not.toMatch(/role="slider"|NaN/);
  });

  it('lines up symbols that trade at different times by time, not by position', () => {
    const at = (t: number[], c: number[]) => [{ range: '1y' as const, t, c }];
    const view = compareCard(
      many([other('A', { series: at([10, 20, 30], [1, 2, 3]) }), other('B', { series: at([20, 25], [4, 8]) })]),
      clock(),
    );
    expect(view.chart?.lines.map((l) => l.values)).toEqual([
      [0, 100, null, 200],
      [null, 0, 100, null],
    ]);
    // The crosshair reads the last close at or before it, and none before a symbol's first.
    expect([0, 1, 2, 3].map((i) => readAt(view.chart?.lines[1].values ?? [], i))).toEqual([undefined, 0, 100, 100]);
  });

  it('gives the market time of each end when the symbols’ prices are from different days', () => {
    const asOf = (time: number) =>
      plain(compareCard(many([APPLE, other('BTC-USD', { state: 'open', marketTime: time })]), clock()).asOf);
    expect(asOf(CLOSE + 60_000)).toBe('As of Dec 23, 9:00 PM UTC');
    expect(asOf(CLOSE + DAY * 1000)).toBe('As of Dec 23, 9:00 PM UTC to Dec 24, 9:00 PM UTC');
    expect(plain(compareCard(FOUR, clock()).asOf)).toBe('Closed. As of Dec 23, 9:00 PM UTC');
  });
});

describe('a company card', () => {
  it('writes the figures as the terminal does, with a dash for one Yahoo did not give', () => {
    const view = companyCard(INTEL, clock());
    expect(view).toMatchObject({
      name: 'Intel Corporation',
      about: 'INTC · NasdaqGS · Technology',
      price: '58.00',
      change: { tone: 'up', text: '1.13 (+1.99%)', when: 'since last close' },
      nextEarnings: 'Jan 21, 2027',
      website: { href: 'https://www.intel.com', host: 'intel.com' },
    });
    expect(Object.fromEntries(view.facts.map((f) => [f.label, f.value]))).toEqual({
      'Market cap': '276.6B',
      'P/E': '–',
      'Forward P/E': '64.40',
      EPS: '-0.06',
      'Dividend yield': '–',
      Beta: '–',
      'Profit margin': '-0.50%',
      'Revenue growth': '–',
      '52 weeks': '34.95 – 142.35',
    });
    expect(companyCard({ ...INTEL, facts: {} }, clock()).facts).toEqual([]);
  });

  it('hangs a loss below the zero line in the down colour, and reads it out', () => {
    const out = drawCompany(INTEL);
    const bar = (label: string) =>
      out.match(
        new RegExp(
          `<path[^>]*data-loss="true"[^>]*d="M[\\d.]+ ([\\d.]+)V([\\d.]+)[^>]*>(?:</path>)?<text[^>]*>${label}<`,
        ),
      );
    const [, zero, foot] = bar('-18.76B') ?? [];
    expect(Number(foot)).toBeGreaterThan(Number(zero));
    expect(out).toContain('2024: revenue 53.1B, earnings -18.76B.');
  });

  it('switches between years and quarters, offering only the ones it has', () => {
    const both = drawCompany(INTEL);
    expect(both).toMatch(/aria-pressed="true"[^>]*>Years</);
    expect(both).toMatch(/aria-pressed="false"[^>]*>Quarters</);
    const quarters = drawCompany({ ...INTEL, years: [] });
    expect(quarters).not.toContain('>Years<');
    expect(quarters).toMatch(/aria-pressed="true"[^>]*>Quarters</);
    expect(quarters).toContain('Q1 2025: revenue 12.67B, earnings -820M.');
    const none = drawCompany({ ...INTEL, years: [], quarters: [] });
    expect(none).not.toMatch(/finance-bars|Revenue<|>Quarters</);
  });

  it('draws figures of nothing without dividing by zero', () => {
    const out = drawCompany({ ...INTEL, years: [{ label: '2025', revenue: 0, earnings: 0 }] });
    expect(out).not.toMatch(/NaN|Infinity/);
  });

  it('links the website safely, and only an https one', () => {
    const out = drawCompany(INTEL);
    expect(out).toMatch(
      /<a class="page-link" href="https:\/\/www\.intel\.com" target="_blank" rel="noreferrer noopener"/,
    );
    expect(companyCard({ ...INTEL, website: 'http://intel.com' }, clock()).website).toBeUndefined();
    expect(out).not.toContain('<img');
  });

  it('always says when it was fetched, since it has no market time', () => {
    expect(plain(companyCard(INTEL, clock(AT + DAY * 1000)).asOf)).toBe('Fetched Wed, Dec 23, 9:14 PM');
  });
});

describe('the colours', () => {
  it('read as text at 4.5:1 and as lines at 3:1 on the card, in both themes', () => {
    for (const theme of THEMES) {
      const card = token('color-background-surface')[theme];
      for (const name of ['quail-up', 'quail-down'])
        expect(contrast(paintToken(name, theme, card), card), `${theme} ${name}`).toBeGreaterThanOrEqual(4.5);
      const lines = [1, 2, 3, 4].map((n) => paintToken(`quail-compare-${n}`, theme, card));
      expect(new Set(lines).size).toBe(4);
      for (const line of lines) expect(contrast(line, card), `${theme} ${line}`).toBeGreaterThanOrEqual(3);
    }
  });
});
