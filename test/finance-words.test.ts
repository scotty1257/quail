import { describe, expect, it } from 'vitest';
import { type CompanyDisplay, FINANCE_RANGES, type MarketState, type Quote } from '../src/interaction/finance';
import {
  COMPANY_FACTS,
  capitalized,
  changeSize,
  changeText,
  changeWhen,
  companyChange,
  comparedWhen,
  isLastSession,
  lowAndHigh,
  MOVE_GLYPH,
  MOVE_WORD,
  moveOf,
  noChangeText,
  periodsTitle,
  periodText,
  RANGE_WORDS,
  STATE_WORD,
  shownMove,
  signedPercent,
  spokenChangeWhen,
  spokenMove,
  withGlyph,
  yearRange,
} from '../src/interaction/financewords';

/** The words the terminal card, the page's card and the model's text share. */

const apple: Quote = {
  symbol: 'AAPL',
  name: 'Apple Inc.',
  exchange: 'NasdaqGS',
  asset: 'stock',
  currency: 'USD',
  decimals: 2,
  price: 342.43,
  previousClose: 341.54,
  marketTime: 1_798_059_601_000,
  state: 'closed',
  dayLow: 340.38,
  dayHigh: 343.11,
  series: [
    { range: '1d', t: [1, 2, 3], c: [341, 340.5, 343] },
    { range: '1y', t: [1, 2, 3], c: [300, 266.69, 342.43] },
  ],
};

describe('a move', () => {
  it('is up, down or flat, with a glyph and a word for each', () => {
    expect([moveOf(0.1), moveOf(-0.1), moveOf(0), moveOf(-0)]).toEqual(['up', 'down', 'flat', 'flat']);
    expect(MOVE_GLYPH).toEqual({ up: '▲', down: '▼', flat: '' });
    expect(MOVE_WORD).toEqual({ up: 'up', down: 'down', flat: 'unchanged' });
  });

  it('is judged by the digits shown, in either of its two numbers', () => {
    expect(shownMove(0.89, 0.26, 2)).toBe('up');
    expect(shownMove(-0.001, -0.001, 2)).toBe('flat');
    // A share of a cent is 1% of a coin worth less than one.
    expect(shownMove(0.001, 1, 2)).toBe('up');
    expect(shownMove(-1, -0.001, 0)).toBe('down');
  });

  it('is drawn with its glyph, and with none when flat', () => {
    expect(changeText(0.89, 0.2606, 2)).toBe('▲ 0.89 (+0.26%)');
    expect(changeText(-4.78, -1.4, 2)).toBe('▼ 4.78 (-1.40%)');
    expect(changeText(0, 0, 2)).toBe('0.00 (0.00%)');
    expect(changeText(-35, -0.972, 0)).toBe('▼ 35 (-0.97%)');
    expect([withGlyph('up', '+50.00%'), withGlyph('flat', '0.00%')]).toEqual(['▲ +50.00%', '0.00%']);
  });

  it('is said with its word, and as one word when flat', () => {
    expect(spokenMove('down', changeSize(-4.78, -1.4, 2))).toBe('down 4.78 (-1.40%)');
    expect(spokenMove('flat', changeSize(0, 0, 2))).toBe('unchanged');
  });

  it('has a percentage with its sign, and none when it rounds to nothing', () => {
    expect([0.2606, -1.4, 0, 0.001, -0.001, 1234.5].map(signedPercent)).toEqual([
      '+0.26%',
      '-1.40%',
      '0.00%',
      '0.00%',
      '0.00%',
      '+1,234.50%',
    ]);
  });
});

describe('what a change is over', () => {
  const STATES: MarketState[] = ['open', 'post', 'pre', 'closed'];

  it('is today only once the market has opened today', () => {
    expect(STATES.map(isLastSession)).toEqual([false, false, true, true]);
    const whens = ['today', 'today', 'last session', 'last session'];
    expect(STATES.map((state) => changeWhen('1d', state))).toEqual(whens);
    expect(STATES.map((state) => spokenChangeWhen('1d', state))).toEqual(whens);
  });

  it('is the range in words, and as a sentence says it', () => {
    const longer = FINANCE_RANGES.filter((range) => range !== '1d');
    const words = ['5 days', '1 month', '6 months', 'this year', '1 year', '5 years', 'all time'];
    expect(longer.map((range) => RANGE_WORDS[range])).toEqual(words);
    expect(longer.map((range) => changeWhen(range, 'open'))).toEqual(words);
    expect(longer.map((range) => spokenChangeWhen(range, 'open'))).toEqual([
      'over 5 days',
      'over 1 month',
      'over 6 months',
      'this year',
      'over 1 year',
      'over 5 years',
      'all time',
    ]);
  });

  it('covers both days when compared markets differ', () => {
    const when = (...states: MarketState[]) =>
      comparedWhen(
        '1d',
        states.map((state) => ({ state })),
      );
    expect(when('open', 'post')).toBe('today');
    expect(when('pre', 'closed')).toBe('last session');
    expect(when('closed', 'open')).toBe('today or last session');
    expect(comparedWhen('1y', [{ state: 'open' }, { state: 'closed' }])).toBe('1 year');
  });

  it('has words for a market that is not open, and for a change that cannot be measured', () => {
    expect(STATES.map((state) => STATE_WORD[state])).toEqual([undefined, 'after hours', 'pre-market', 'closed']);
    expect(noChangeText('1d')).toBe('No previous close to compare with');
    expect(noChangeText('5y')).toBe('No price history for 5 years');
    expect(capitalized('after hours')).toBe('After hours');
  });
});

describe('the lowest and highest', () => {
  it("are the day's own on 1d when both are known, else the closes'", () => {
    expect(lowAndHigh(apple, '1d')).toEqual({ low: 340.38, high: 343.11 });
    expect(lowAndHigh({ ...apple, dayLow: undefined }, '1d')).toEqual({ low: 340.5, high: 343 });
    expect(lowAndHigh({ ...apple, series: [] }, '1d')).toEqual({ low: 340.38, high: 343.11 });
    expect(lowAndHigh(apple, '1y')).toEqual({ low: 266.69, high: 342.43 });
    expect(lowAndHigh(apple, '5y')).toBeUndefined();
  });

  it('of a year need both ends, with something between them', () => {
    expect(yearRange({ yearLow: 1, yearHigh: 2 })).toEqual({ low: 1, high: 2 });
    expect(yearRange({ yearLow: -40, yearHigh: 0 })).toEqual({ low: -40, high: 0 });
    for (const ends of [{ yearLow: 1 }, { yearHigh: 2 }, {}, { yearLow: 2, yearHigh: 2 }, { yearLow: 3, yearHigh: 2 }])
      expect(yearRange(ends)).toBeUndefined();
  });
});

describe('a company', () => {
  it('has its figures in one order, each with its label and format', () => {
    const facts: CompanyDisplay['facts'] = {
      marketCap: 4_976_254_910_464,
      pe: 41.2,
      forwardPe: 36.5,
      eps: -0.06,
      dividendYield: 0.003,
      beta: 1.1,
      profitMargin: -0.005,
      revenueGrowth: 0.08,
    };
    expect(COMPANY_FACTS.map(({ key, label, format }) => `${label} ${format(facts[key] ?? 0)}`)).toEqual([
      'Market cap 4.98T',
      'P/E 41.20',
      'Forward P/E 36.50',
      'EPS -0.06',
      'Dividend yield 0.30%',
      'Beta 1.10',
      'Profit margin -0.50%',
      'Revenue growth +8.00%',
    ]);
  });

  it("has its change since the last close, in its currency's digits", () => {
    expect(companyChange({ price: 110, previousClose: 100, currency: 'USD' })).toEqual({
      abs: 10,
      pct: 10,
      decimals: 2,
    });
    expect(companyChange({ price: 90, previousClose: 100, currency: 'JPY' })).toEqual({
      abs: -10,
      pct: -10,
      decimals: 0,
    });
  });

  it('has a title and a line for its years and quarters', () => {
    expect(periodsTitle('years', 'USD')).toBe('Revenue and earnings by year, USD');
    expect(periodsTitle('quarters')).toBe('Revenue and earnings by quarter');
    const year = { label: '2024', revenue: 53.1e9, earnings: -18.76e9 };
    expect(periodText(year)).toBe('2024: revenue 53.1B, earnings -18.76B');
    expect(periodText(year, 'JPY')).toBe('2024: revenue 53.1B JPY, earnings -18.76B JPY');
  });
});
