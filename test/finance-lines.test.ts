import { renderToString } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type CompanyDisplay,
  FINANCE_MAX_TIME,
  type FinanceDisplay,
  type FinanceRange,
  type Quote,
  type QuoteDisplay,
  readFinanceDisplay,
} from '../src/interaction/finance';
import { ToolLine } from '../src/ui/components';
import { brailleChart, type FinanceLine, financeCard } from '../src/ui/financelines';

const text = (line: { text: string }[]) => line.map((s) => s.text).join('');
const lines = (d: FinanceDisplay, width: number, plain = false, now = AT) =>
  financeCard(d, { width, now, plain, light: false }).map((line) => text(line).trimEnd());
const toneOf = (card: FinanceLine[], part: string) => card.flat().find((s) => s.text.includes(part))?.tone;

/** Wednesday 23 December 2026, 5:14 PM on the clock of whoever runs the test, as the card prints it. */
const AT = new Date(2026, 11, 23, 17, 14).getTime();
const CLOSE = new Date(2026, 11, 23, 16, 0).getTime();

const series = (range: FinanceRange, c: number[]) => ({ range, t: c.map((_, i) => 1_798_036_200 + i * 300), c });

const apple: Quote = {
  symbol: 'AAPL',
  name: 'Apple Inc.',
  exchange: 'NasdaqGS',
  asset: 'stock',
  currency: 'USD',
  decimals: 2,
  price: 342.43,
  previousClose: 341.54,
  marketTime: CLOSE,
  // The times above are on this machine's clock, so its zone is the one they are the same day in.
  zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  state: 'closed',
  yearLow: 243.42,
  yearHigh: 360.83,
  series: [series('1d', [341, 340, 342, 344, 343, 342.43]), series('1y', [250, 300, 280, 342.43])],
};
const nvidia: Quote = {
  ...apple,
  symbol: 'NVDA',
  name: 'NVIDIA Corporation',
  price: 150,
  previousClose: 148,
  series: [series('1y', [100, 120, 150])],
};
const amd: Quote = {
  ...apple,
  symbol: 'AMD',
  name: 'Advanced Micro Devices, Inc.',
  price: 90,
  previousClose: 91,
  series: [series('1y', [120, 110, 90])],
};
const quote = (change: Partial<Quote> = {}, range: FinanceRange = '1d'): QuoteDisplay => ({
  kind: 'quote',
  at: AT,
  range,
  quotes: [{ ...apple, ...change }],
});
const comparison: QuoteDisplay = { kind: 'quote', at: AT, range: '1y', quotes: [nvidia, amd] };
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
  years: [
    { label: '2024', revenue: 391_035_000_000, earnings: 93_736_000_000 },
    { label: '2025', revenue: 195_517_500_000, earnings: -2_100_000 },
  ],
  quarters: [{ label: '3Q2026', revenue: 102_466_000_000, earnings: 27_466_000_000 }],
};
const DRAWN = /[\u2800-\u28ff─━●▲▼]/;

describe('the braille chart', () => {
  it('puts two dots across and four down in a cell, from the first value to the last column', () => {
    expect(brailleChart([0, 1], 2, 1)).toEqual(['⡠⠊']);
    expect(brailleChart([1, 0], 2, 1)).toEqual(['⠑⢄']);
  });

  it('draws the last value in the last column however many values there are', () => {
    for (const n of [2, 7, 300]) {
      const values = Array.from({ length: n }, (_, i) => i);
      const rows = brailleChart(values, 20, 6);
      expect(rows).toHaveLength(6);
      expect(rows.every((r) => stringWidth(r) === 20)).toBe(true);
      // The highest value is the last: the top right dot of the top right cell.
      expect((rows[0].codePointAt(19) ?? 0) & 0x08).toBe(0x08);
    }
  });

  it('keeps a spike between two columns', () => {
    const values = Array.from({ length: 300 }, (_, i) => (i === 151 ? 10 : 0));
    expect(brailleChart(values, 10, 6)[0].trim()).not.toBe('');
  });

  it('draws equal values as a line through the middle', () => {
    expect(brailleChart([5, 5, 5], 4, 1)).toEqual(['⠤⠤⠤⠤']);
    const rows = brailleChart([5, 5], 3, 6);
    expect(rows.map((r) => r.trim() !== '')).toEqual([false, false, false, true, false, false]);
  });

  it('draws nothing for fewer than two values or no room', () => {
    expect(brailleChart([], 10, 6)).toEqual([]);
    expect(brailleChart([1], 10, 6)).toEqual([]);
    expect(brailleChart([1, 2], 0, 6)).toEqual([]);
  });
});

describe('the exact lines', () => {
  it('of a quote', () => {
    expect(lines(quote(), 60)).toEqual([
      'Apple Inc. (AAPL) · NasdaqGS · closed             342.43 USD',
      '▲ 0.89 (+0.26%) last session  52-wk 243.42 ━━━━━━━━●─ 360.83',
      '                                 ⢀⡠⠔⠊⠑⠒⠢⠤⢄⣀⡀',
      '                             ⢀⡠⠔⠊⠁         ⠈⠉⠑⠒⠢⠤⠤⣀⣀⣀⣀',
      '                         ⢀⡠⠔⠊⠁                        ⠉⠉⠉⠉⠒⠒',
      '                     ⢀⡠⠔⠊⠁',
      '  ⠒⠤⠤⣀⣀          ⢀⡠⠔⠊⠁',
      '       ⠉⠉⠒⠒⠤⠤⣀⡠⠔⠊⠁',
      'As of Wed 23 Dec, 4:00 PM',
    ]);
    expect(lines(quote({}, '1y'), 100)).toEqual([
      'Apple Inc. (AAPL) · NasdaqGS · closed                                 342.43 USD',
      '▲ 92.43 (+36.97%) 1 year                52-wk 243.42 ━━━━━━━━━━━━━━━━●─── 360.83',
      '                                                                          ⣀⡠⠤⠔⠒⠉',
      '                                                                   ⢀⣀⠤⠤⠒⠊⠉',
      '                           ⣀⣀⣀⣀                              ⣀⡠⠤⠔⠒⠉⠁',
      '                  ⢀⣀⡠⠤⠤⠒⠒⠉⠉    ⠉⠉⠉⠉⠉⠒⠒⠒⠒⠒⠤⠤⠤⠤⠤⣀⣀⣀⣀⣀   ⢀⣀⠤⠤⠒⠊⠉',
      '          ⣀⣀⠤⠤⠒⠒⠊⠉⠁                                ⠉⠉⠉⠁',
      '  ⣀⡠⠤⠔⠒⠊⠉⠉',
      'As of Wed 23 Dec, 4:00 PM',
    ]);
  });

  it('of a comparison', () => {
    expect(lines(comparison, 60)).toEqual([
      'Percent change, 1 year',
      'NVDA  NVIDIA Corporation     150.00 USD  ▲ +50.00%  ───━━━━━',
      'AMD   Advanced Micro Devic…   90.00 USD  ▼ -25.00%  ━━━─────',
      'Fetched Wed 23 Dec, 5:14 PM',
    ]);
    expect(lines(comparison, 100)).toEqual([
      'Percent change, 1 year',
      'NVDA  NVIDIA Corporation            150.00 USD  ▲ +50.00%  ───────━━━━━━━━━━━━━━',
      'AMD   Advanced Micro Devices, Inc.   90.00 USD  ▼ -25.00%  ━━━━━━━──────────────',
      'Fetched Wed 23 Dec, 5:14 PM',
    ]);
  });

  it('of a company', () => {
    expect(lines(company, 60)).toEqual([
      'Apple Inc. (AAPL) · NasdaqGS                      342.43 USD',
      '▲ 0.89 (+0.26%) since last close',
      '52-wk 243.42 ━━━━━━━━━━━━━━━━●─── 360.83',
      'Technology · Consumer Electronics · United States',
      'Market cap      4.98T         P/E             41.20',
      'Forward P/E     36.50         EPS             8.31',
      'Dividend yield  0.30%         Beta            1.10',
      'Profit margin   27.00%        Revenue growth  +8.00%',
      'Next earnings   Thu 28 Jan 2027',
      'Revenue and earnings by year, USD',
      '2024  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━  391.04B  earnings 93.74B',
      '2025  ━━━━━━━━━━━━━━──────────────  195.52B  earnings -2.1M',
      'Fetched Wed 23 Dec, 5:14 PM',
    ]);
    expect(lines(company, 100)).toEqual([
      'Apple Inc. (AAPL) · NasdaqGS                                          342.43 USD',
      '▲ 0.89 (+0.26%) since last close        52-wk 243.42 ━━━━━━━━━━━━━━━━●─── 360.83',
      'Technology · Consumer Electronics · United States',
      'Market cap      4.98T                   P/E             41.20',
      'Forward P/E     36.50                   EPS             8.31',
      'Dividend yield  0.30%                   Beta            1.10',
      'Profit margin   27.00%                  Revenue growth  +8.00%',
      'Next earnings   Thu 28 Jan 2027',
      'Revenue and earnings by year, USD',
      '2024  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━  391.04B  earnings 93.74B',
      '2025  ━━━━━━━━━━━━━━━───────────────  195.52B  earnings -2.1M',
      'Fetched Wed 23 Dec, 5:14 PM',
    ]);
  });
});

describe('the quote card', () => {
  it('has the name and price, the change and the 52-week range, six chart rows and the time of the price', () => {
    const card = lines(quote(), 60);
    expect(card).toHaveLength(9);
    expect(card[0]).toBe('Apple Inc. (AAPL) · NasdaqGS · closed             342.43 USD');
    expect(card[1]).toBe('▲ 0.89 (+0.26%) last session  52-wk 243.42 ━━━━━━━━●─ 360.83');
    expect(card.slice(2, 8).every((l) => /^ {2}[\u2800-\u28ff ]+$/.test(l))).toBe(true);
    expect(card[8]).toBe('As of Wed 23 Dec, 4:00 PM');
  });

  it('names the range in words, and only the open and after-hours day is today', () => {
    const second = (change: Partial<Quote>, range: FinanceRange = '1d') => lines(quote(change, range), 100)[1];
    for (const state of ['open', 'post'] as const) expect(second({ state })).toContain('(+0.26%) today');
    // Before the open the price is still yesterday's close.
    for (const state of ['pre', 'closed'] as const) expect(second({ state })).toContain('(+0.26%) last session');
    const words = { '5d': '5 days', '1mo': '1 month', '6mo': '6 months', ytd: 'this year', '1y': '1 year' } as const;
    for (const [range, word] of Object.entries({ ...words, '5y': '5 years', max: 'all time' }))
      expect(second({ series: [series(range as FinanceRange, [300, 342.43])] }, range as FinanceRange)).toContain(
        `▲ 42.43 (+14.14%) ${word}`,
      );
  });

  it('says pre-market and after hours in the header', () => {
    expect(lines(quote({ state: 'pre' }), 100)[0]).toContain('· pre-market');
    expect(lines(quote({ state: 'post' }), 100)[0]).toContain('· after hours');
  });

  it('says nothing of a market that is open', () => {
    expect(lines(quote({ state: 'open' }), 60)[0]).toMatch(/^Apple Inc\. \(AAPL\) · NasdaqGS +342\.43 USD$/);
    expect(lines(quote({ state: 'open' }), 200, true)[0]).toBe('Apple Inc. (AAPL), NasdaqGS: 342.43 USD.');
  });

  it('marks a rise and a fall by shape and tone, and no change by neither', () => {
    const card = (price: number) => financeCard(quote({ price }), { width: 80, now: AT, plain: false, light: false });
    expect(toneOf(card(342.43), '▲ 0.89 (+0.26%)')).toBe('up');
    expect(toneOf(card(336.76), '▼ 4.78 (-1.40%)')).toBe('down');
    expect(text(card(341.54)[1])).toMatch(/^0\.00 \(0\.00%\) last session/);
    expect(toneOf(card(341.54), '0.00 (0.00%)')).toBe('muted');
  });

  it('leaves the 52-week bar out when its ends are missing or equal, and keeps the dot on the bar', () => {
    for (const change of [{ yearLow: undefined }, { yearHigh: undefined }, { yearLow: 300, yearHigh: 300 }])
      expect(lines(quote(change), 80).join('\n')).not.toMatch(/52-wk|●/);
    expect(lines(quote({ yearLow: 350, yearHigh: 360 }), 80)[1]).toMatch(/350\.00 ●─+ 360\.00$/);
    expect(lines(quote({ yearLow: 300, yearHigh: 310 }), 80)[1]).toMatch(/300\.00 ━+● 310\.00$/);
  });
});

describe('a series that cannot be charted', () => {
  it('shows the numbers with no chart when there is no series', () => {
    const card = lines(quote({ series: [] }), 80);
    expect(card).toHaveLength(3);
    expect(card[1]).toContain('▲ 0.89 (+0.26%)');
  });

  it('says so when a longer range has no prices, and does not draw another range', () => {
    const card = lines(quote({}, '5y'), 80);
    expect(card).toHaveLength(3);
    expect(card[1]).toMatch(/^No price history for 5 years/);
    expect(lines(quote({}, '5y'), 80, true).join(' ')).toContain('No price history for 5 years.');
  });

  it('says there is no starting price when a longer range begins at zero, and still draws it', () => {
    const oil = quote({ asset: 'future', series: [series('1y', [0, 5, 342.43])] }, '1y');
    const card = lines(oil, 80);
    expect(card[1]).toMatch(/^No starting price to compare with/);
    expect(card.slice(2, 8).join('')).toMatch(DRAWN);
    expect(lines(oil, 200, true)).toContain('No starting price to compare with.');
  });

  it('draws a flat line when every close is equal, and never divides by zero', () => {
    const card = lines(quote({ price: 5, previousClose: 5, series: [series('1d', [5, 5, 5])] }), 60);
    expect(card.slice(2, 8).filter((l) => l.trim())).toEqual([`  ${'⠉'.repeat(58)}`]);
    const zero = lines(quote({ asset: 'future', price: 1, previousClose: 0, series: [] }), 60);
    expect(zero[1]).toMatch(/^No previous close to compare with/);
    expect([...card, ...zero].join('\n')).not.toMatch(/NaN|Infinity/);
  });

  it('compares symbols that did not move or have no history', () => {
    const still = { ...nvidia, price: 100, series: [series('1y', [100, 100])] };
    const card = lines({ ...comparison, quotes: [still, { ...amd, series: [] }] }, 80);
    expect(card[1]).toMatch(/^NVDA .* 0\.00%/);
    expect(card[2]).toMatch(/^AMD .* no history/);
    expect(card.join('\n')).not.toMatch(/NaN|Infinity|[▲▼━]/);
  });
});

describe('numbers that are not dollars and cents', () => {
  const first = (change: Partial<Quote>) => lines(quote({ series: [], ...change }), 80);

  it('writes each price with its own decimals and currency', () => {
    const toyota = first({ currency: 'JPY', decimals: 0, price: 3565, previousClose: 3600 });
    expect(toyota[0]).toMatch(/ 3,565 JPY$/);
    expect(toyota[1]).toMatch(/^▼ 35 \(-0\.97%\)/);
    const euro = first({ asset: 'currency', decimals: 4, price: 1.1734, previousClose: 1.17 });
    expect(euro[0]).toMatch(/ 1\.1734 USD$/);
    expect(euro[1]).toMatch(/^▲ 0\.0034 \(\+0\.29%\)/);
    expect(first({ asset: 'crypto', price: 87_654.321 })[0]).toMatch(/ 87,654\.32 USD$/);
  });

  it('writes an index without a currency, alone, compared and in sentences', () => {
    const sp500 = { symbol: '^GSPC', name: 'S&P 500', exchange: 'Index', asset: 'index' as const, price: 7428.41 };
    expect(first(sp500)[0]).toMatch(/^S&P 500 \(\^GSPC\) · Index · closed +7,428\.41$/);
    expect(lines(quote(sp500), 200, true)[0]).toBe('S&P 500 (^GSPC), Index, closed: 7,428.41.');
    const compared = { ...comparison, quotes: [{ ...nvidia, ...sp500 }, amd] };
    expect(lines(compared, 100)[1]).toMatch(/ 7,428\.41 {2}▲/);
    expect(lines(compared, 100)[2]).toMatch(/ 90\.00 USD +▼/);
    expect(lines(compared, 200, true)[1]).toContain('(^GSPC): 7,428.41, up');
  });

  it('shows a future below zero as a fall', () => {
    const oil = first({ asset: 'future', price: -37.63, previousClose: 18.27, yearLow: -40.32, yearHigh: 60 });
    expect(oil[0]).toMatch(/ -37\.63 USD$/);
    expect(oil[1]).toMatch(/^▼ 55\.90 \(-305\.97%\)/);
    expect(oil[1]).toMatch(/52-wk -40\.32 ━*●─+ 60\.00$/);
  });

  it('writes a company in yen without decimals, and pence with them', () => {
    const yen = {
      ...company,
      currency: 'JPY',
      price: 3565,
      previousClose: 3600,
      facts: { yearLow: 2686, yearHigh: 4000 },
    };
    expect(lines(yen, 80)[0]).toMatch(/ 3,565 JPY$/);
    expect(lines(yen, 80)[1]).toMatch(/^▼ 35 \(-0\.97%\).* 2,686 .* 4,000$/);
    expect(lines({ ...company, currency: 'GBp', price: 3565 }, 80)[0]).toMatch(/ 3,565\.00 GBp$/);
  });

  it('writes a company in fractions of a yen with its digits', () => {
    const card = lines({ ...company, currency: 'JPY', price: 155.9, previousClose: 155.6, facts: {} }, 80);
    expect(card[0]).toMatch(/ 155\.90 JPY$/);
    expect(card[1]).toMatch(/^▲ 0\.30 \(\+0\.19%\)/);
  });

  it('writes a market cap in trillions and a loss with its minus sign, in the down tone', () => {
    const card = financeCard(company, { width: 80, now: AT, plain: false, light: false });
    expect(card.map(text).join('\n')).toMatch(/Market cap +4\.98T/);
    expect(toneOf(card, '-2.1M')).toBe('down');
    expect(toneOf(card, '93.74B')).toBe('text');
  });
});

describe('the comparison card', () => {
  it('has one row a symbol, with its change and a bar from a shared zero', () => {
    const card = lines(comparison, 60);
    expect(card).toHaveLength(4);
    expect(card[0]).toBe('Percent change, 1 year');
    // -25% to +50%: zero is a third of the way along both bars.
    const bars = card.slice(1, 3).map((l) => l.match(/[─━]+/)?.[0] ?? '');
    expect(bars[0].length).toBe(bars[1].length);
    expect(bars[0]).toMatch(/^─+━+$/);
    expect(bars[1]).toMatch(/^━+─+$/);
    expect(bars[0].indexOf('━')).toBe(bars[1].indexOf('─'));
    expect(card[3]).toBe('Fetched Wed 23 Dec, 5:14 PM');
  });

  it('keeps names shorter than the least a long one is cut to', () => {
    const tesla = { ...nvidia, symbol: 'TSLA', name: 'Tesla, Inc.' };
    const card = lines({ ...comparison, quotes: [{ ...nvidia, symbol: 'AAPL', name: 'Apple Inc.' }, tesla] }, 80);
    expect(card[1]).toMatch(/^AAPL {2}Apple Inc\. {3}150\.00 USD /);
    expect(card[2]).toMatch(/^TSLA {2}Tesla, Inc\. {2}150\.00 USD /);
  });

  it('says which day a 1d change is about, whichever markets are open', () => {
    const title = (...states: Quote['state'][]) =>
      lines({ ...comparison, range: '1d', quotes: states.map((state) => ({ ...nvidia, state })) }, 80)[0];
    expect(title('open', 'post')).toBe('Percent change, today');
    expect(title('closed', 'closed')).toBe('Percent change, last session');
    expect(title('pre', 'closed')).toBe('Percent change, last session');
    expect(title('pre', 'open')).toBe('Percent change, today or last session');
    expect(title('open', 'closed')).toBe('Percent change, today or last session');
  });
});

describe('the company card', () => {
  it('has a row a year and never the quarters', () => {
    const card = lines(company, 80).join('\n');
    expect(card).toMatch(/^2024 +━+ +391\.04B +earnings 93\.74B$/m);
    expect(card).toMatch(/^2025 +━+─+ +195\.52B +earnings -2\.1M$/m);
    expect(card).not.toContain('3Q2026');
  });

  it('leaves out what Yahoo did not give', () => {
    const { sector: _s, industry: _i, country: _c, nextEarnings: _n, financialCurrency: _f, ...rest } = company;
    expect(lines({ ...rest, facts: {}, years: [], quarters: [] }, 80)).toEqual([
      `Apple Inc. (AAPL) · NasdaqGS${' '.repeat(42)}342.43 USD`,
      '▲ 0.89 (+0.26%) since last close',
      'Fetched Wed 23 Dec, 5:14 PM',
    ]);
  });
});

describe('a card read again later', () => {
  const nextJune = new Date(2027, 5, 1, 12).getTime();
  const all = (d: FinanceDisplay, now: number) =>
    [lines(d, 80, false, now), lines(d, 200, true, now)].flat().join('\n');

  it('no longer calls its day today', () => {
    expect(all(quote({ state: 'open' }), AT)).toContain('Up 0.89 (+0.26%) today.');
    const later = all(quote({ state: 'open' }), nextJune);
    expect(later).toContain('▲ 0.89 (+0.26%) that day');
    expect(later).toContain('Up 0.89 (+0.26%) that day.\nThat day: from a low of');
    expect(later).not.toMatch(/today/i);
    const compared = all({ ...comparison, range: '1d', quotes: [{ ...nvidia, state: 'open' }, amd] }, nextJune);
    expect(compared).toContain('Percent change, that day');
    expect(compared).not.toMatch(/today|last session/i);
  });

  it('no longer calls its year this one', () => {
    const ytd = { series: [series('ytd', [300, 342.43])] };
    const later = all(quote(ytd, 'ytd'), nextJune);
    expect(later).toContain('▲ 42.43 (+14.14%) in 2026');
    expect(later).toContain('Up 42.43 (+14.14%) in 2026.\nIn 2026: from a low of');
    expect(later).not.toMatch(/this year/i);
    expect(all({ ...comparison, range: 'ytd' }, nextJune)).toContain('Percent change, in 2026');
  });

  it('calls a price from the day before the last session’s, though the market is open', () => {
    const stale = quote({ state: 'open', marketTime: CLOSE - 86_400_000 });
    expect(all(stale, AT)).toContain('▲ 0.89 (+0.26%) last session');
  });
});

describe('when the numbers are from', () => {
  const last = (d: FinanceDisplay, plain: boolean, now: number) => lines(d, 80, plain, now).at(-1);

  it('leaves the year out while it is still that year', () => {
    const now = new Date(2026, 11, 31, 23, 59).getTime();
    expect(last(quote(), false, now)).toBe('As of Wed 23 Dec, 4:00 PM');
    expect(last(company, false, now)).toBe('Fetched Wed 23 Dec, 5:14 PM');
  });

  it('names the year on a card reopened in another one, drawn or in sentences', () => {
    const now = new Date(2027, 0, 1, 0, 1).getTime();
    for (const plain of [false, true]) {
      const stop = plain ? '.' : '';
      expect(last(quote(), plain, now)).toBe(`As of Wed 23 Dec 2026, 4:00 PM${stop}`);
      expect(last(comparison, plain, now)).toBe(`Fetched Wed 23 Dec 2026, 5:14 PM${stop}`);
      expect(last(company, plain, now)).toBe(`Fetched Wed 23 Dec 2026, 5:14 PM${stop}`);
    }
  });
});

describe('a card from the last moment a Date holds', () => {
  const end = FINANCE_MAX_TIME / 1000;
  const last = {
    ...apple,
    marketTime: FINANCE_MAX_TIME,
    series: [{ range: '1d' as const, t: [-end, end], c: [1, 2] }],
  };
  const cards: FinanceDisplay[] = [
    { ...quote(), at: FINANCE_MAX_TIME, quotes: [last] },
    { ...quote({}, 'ytd'), at: FINANCE_MAX_TIME, quotes: [last] },
    { ...comparison, at: FINANCE_MAX_TIME, quotes: [last, last] },
    { ...company, at: FINANCE_MAX_TIME, nextEarnings: '9999-12-31' },
  ];

  it.each(cards)('is drawn and said without NaN or undefined ($kind, $range)', (d) => {
    expect(readFinanceDisplay(d)).toBeDefined();
    for (const plain of [false, true])
      for (const now of [AT, FINANCE_MAX_TIME]) {
        const said = lines(d, 80, plain, now).join('\n');
        if (now === AT) expect(said).toContain('275760');
        expect(said).not.toMatch(/NaN|undefined/);
      }
  });
});

describe('for a screen reader', () => {
  it('says a quote in sentences, with every number and no drawing', () => {
    expect(lines(quote(), 200, true)).toEqual([
      'Apple Inc. (AAPL), NasdaqGS, closed: 342.43 USD.',
      'Up 0.89 (+0.26%) last session.',
      'Last session: from a low of 340.00 to a high of 344.00.',
      '52-week range: 243.42 to 360.83.',
      'As of Wed 23 Dec, 4:00 PM.',
    ]);
  });

  it("says a day's own low and high, as the answer does, not those of its closes", () => {
    const range = (change: Partial<Quote>, r: FinanceRange = '1d') => lines(quote(change, r), 200, true)[2];
    const day = { dayLow: 339.5, dayHigh: 344.75 };
    expect(range(day)).toBe('Last session: from a low of 339.50 to a high of 344.75.');
    expect(range({ ...day, series: [] })).toBe('Last session: from a low of 339.50 to a high of 344.75.');
    expect(range({ dayLow: 339.5 })).toBe('Last session: from a low of 340.00 to a high of 344.00.');
    expect(range(day, '1y')).toBe('Over 1 year: from a low of 250.00 to a high of 342.43.');
  });

  it('says a price that did not move is unchanged', () => {
    expect(lines(quote({ price: 341.54 }), 200, true)[1]).toBe('Unchanged last session.');
    const still = { ...nvidia, price: 100, series: [series('1y', [100, 100])] };
    expect(lines({ ...comparison, quotes: [still, amd] }, 200, true)[1]).toBe(
      'NVIDIA Corporation (NVDA): 100.00 USD, unchanged.',
    );
  });

  it('says all time as it is, without "over"', () => {
    const said = lines(quote({ series: [series('max', [300, 342.43])] }, 'max'), 200, true);
    expect(said[1]).toBe('Up 42.43 (+14.14%) all time.');
    expect(said[2]).toBe('All time: from a low of 300.00 to a high of 342.43.');
  });

  it('says a longer range as a sentence would', () => {
    const said = lines(quote({}, '1y'), 200, true);
    expect(said[1]).toBe('Up 92.43 (+36.97%) over 1 year.');
    expect(said[2]).toBe('Over 1 year: from a low of 250.00 to a high of 342.43.');
  });

  it('says a comparison and a company in sentences', () => {
    expect(lines(comparison, 200, true)).toEqual([
      'Percent change, 1 year.',
      'NVIDIA Corporation (NVDA): 150.00 USD, up +50.00%.',
      'Advanced Micro Devices, Inc. (AMD): 90.00 USD, down -25.00%.',
      'Fetched Wed 23 Dec, 5:14 PM.',
    ]);
    expect(lines(company, 200, true)).toEqual([
      'Apple Inc. (AAPL), NasdaqGS: 342.43 USD.',
      'Up 0.89 (+0.26%) since last close.',
      '52-week range: 243.42 to 360.83.',
      'Technology, Consumer Electronics, United States.',
      'Market cap: 4.98T.',
      'P/E: 41.20.',
      'Forward P/E: 36.50.',
      'EPS: 8.31.',
      'Dividend yield: 0.30%.',
      'Beta: 1.10.',
      'Profit margin: 27.00%.',
      'Revenue growth: +8.00%.',
      'Next earnings: Thu 28 Jan 2027.',
      'Revenue and earnings by year, USD.',
      '2024: revenue 391.04B, earnings 93.74B.',
      '2025: revenue 195.52B, earnings -2.1M.',
      'Fetched Wed 23 Dec, 5:14 PM.',
    ]);
  });

  it('never draws, and carries every number the drawn card does', () => {
    const cards = [quote(), quote({}, '1y'), quote({ series: [] }), comparison, company];
    for (const d of cards) {
      const said = lines(d, 80, true).join(' ');
      expect(said).not.toMatch(DRAWN);
      for (const number of lines(d, 100)
        .join(' ')
        .match(/[+-]?\d[\d,.]*[%TBM]?/g) ?? [])
        expect(said).toContain(number);
    }
  });
});

describe('the width', () => {
  const long = 'A Very Long Company Name of the Kind That Fills Its Eighty Characters 日本語株式会社';
  const cards: FinanceDisplay[] = [
    quote(),
    quote({}, '5y'),
    quote({ name: long, currency: 'JPY', price: 123_456_789, yearLow: 100_000_000, yearHigh: 200_000_000 }),
    comparison,
    { ...comparison, quotes: [nvidia, amd, { ...amd, name: long, price: 87_654.32 }, { ...nvidia, series: [] }] },
    company,
    { ...company, name: long, industry: long, years: [{ label: 'x'.repeat(40), revenue: -5, earnings: -1 }] },
  ];

  it('is never passed, drawn or in sentences', () => {
    for (const d of cards)
      for (const plain of [false, true])
        for (let width = 1; width <= 130; width++)
          for (const line of lines(d, width, plain)) expect(stringWidth(line)).toBeLessThanOrEqual(width);
  });

  it('cuts a long name before the price, and stops growing on a wide terminal', () => {
    expect(lines(quote({ name: long }), 60)[0]).toMatch(/^A Very Long .*… \(AAPL\).* 342\.43 USD$/);
    expect(lines(quote(), 200)).toEqual(lines(quote(), 100));
  });

  it('puts what does not fit beside the change on a line of its own', () => {
    const card = lines(quote(), 40);
    expect(card[1]).toBe('▲ 0.89 (+0.26%) last session');
    expect(card[2]).toMatch(/^52-wk 243\.42 [━●─]+ 360\.83$/);
  });
});

describe('the card under a tool row', () => {
  const render = (result: Record<string, unknown>, compact = false) =>
    renderToString(
      createElement(ToolLine, { name: 'quote', label: 'apple', risk: 'network', result, compact, width: 80 } as never),
      { columns: 100 },
    ).replace(/\x1b\[[0-9;]*m/g, '');
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(AT);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('is drawn on the normal and the compact row, and for a replayed result', () => {
    const live = { output: 'text', summary: 'AAPL 342.43', finance: quote() };
    for (const out of [render(live), render(live, true), render({ ...live, output: '' })]) {
      expect(out).toContain('▲ 0.89 (+0.26%) last session');
      expect(out).toMatch(/[\u2801-\u28ff]/);
    }
  });

  it('judges the year by the clock when it is drawn', () => {
    vi.setSystemTime(new Date(2028, 0, 1));
    expect(render({ output: 'text', finance: quote() })).toContain('As of Wed 23 Dec 2026, 4:00 PM');
  });

  it('is left out for a failed call or numbers that do not check out', () => {
    expect(render({ output: 'no', isError: true, finance: quote() })).not.toContain('0.89');
    expect(render({ output: 'text', finance: { ...quote(), quotes: [] } })).not.toContain('Fetched');
    expect(render({ output: 'text', finance: 'up' })).toMatch(/⎿ done\s*$/);
  });

  it('is sentences for a screen reader', () => {
    vi.stubEnv('INK_SCREEN_READER', 'true');
    const out = render({ output: 'text', finance: quote() });
    expect(out).toContain('Up 0.89 (+0.26%) last session.');
    expect(out).not.toMatch(/[\u2800-\u28ff━─]/);
  });
});
