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
  lowAndHigh,
  MOVE_GLYPH,
  MOVE_WORD,
  moveOf,
  noChangeText,
  periodsTitle,
  periodText,
  RANGE_WORDS,
  STATE_WORD,
  sessionOf,
  shownMove,
  signedPercent,
  spokenChangeWhen,
  spokenMove,
  unitOf,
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
  const NEW_YORK = 'America/New_York';
  /** A Wednesday: the price is from 3:00 PM in New York, and was fetched a minute later. */
  const PRICED = Date.parse('2026-12-23T20:00:00Z');
  const AT = PRICED + 60_000;
  const HALF_A_YEAR_ON = Date.parse('2027-06-23T16:00:00Z');
  const priced = (state: MarketState, marketTime = PRICED, zone: string | undefined = NEW_YORK) => ({
    state,
    marketTime,
    zone,
  });

  it('is today only once the market has opened today', () => {
    expect(STATES.map((state) => sessionOf(priced(state), AT, AT))).toEqual(['today', 'today', 'last', 'last']);
    const whens = ['today', 'today', 'last session', 'last session'];
    expect(STATES.map((state) => changeWhen('1d', priced(state), AT, AT))).toEqual(whens);
    expect(STATES.map((state) => spokenChangeWhen('1d', priced(state), AT, AT))).toEqual(whens);
  });

  it('is the last session for a price from an earlier day, though the market is open', () => {
    const halted = priced('open', Date.parse('2026-12-22T23:00:00Z'));
    expect(sessionOf(halted, AT, AT)).toBe('last');
    expect(changeWhen('1d', halted, AT, AT)).toBe('last session');
  });

  it('is that day on a card read on a later one, whatever the market was doing', () => {
    for (const state of STATES) {
      expect(sessionOf(priced(state), AT, HALF_A_YEAR_ON)).toBe('past');
      expect(changeWhen('1d', priced(state), AT, HALF_A_YEAR_ON)).toBe('that day');
      expect(spokenChangeWhen('1d', priced(state), AT, HALF_A_YEAR_ON)).toBe('that day');
    }
  });

  it('counts days on the market’s calendar, not the viewer’s', () => {
    const before = Date.parse('2026-12-24T04:59:59Z');
    // Midnight in New York; in Tokyo it has been the 24th since the card was fetched.
    expect(sessionOf(priced('open'), AT, before)).toBe('today');
    expect(sessionOf(priced('open'), AT, before + 1000)).toBe('past');
    // The same two moments are one day in Tokyo.
    const tokyo = priced('open', PRICED, 'Asia/Tokyo');
    expect(sessionOf(tokyo, AT, before + 1000)).toBe('today');
    // With no zone it is UTC's day.
    expect(sessionOf({ state: 'open', marketTime: PRICED }, AT, Date.parse('2026-12-24T00:00:00Z'))).toBe('past');
  });

  it('does not take a clock set back for a later day', () => {
    expect(sessionOf(priced('open'), AT, AT - 86_400_000)).toBe('today');
  });

  it('is this year only while it is, on the market’s calendar', () => {
    const when = (now: string, zone = NEW_YORK) => {
      const q = priced('closed', PRICED, zone);
      return [changeWhen('ytd', q, AT, Date.parse(now)), spokenChangeWhen('ytd', q, AT, Date.parse(now))];
    };
    expect(when('2027-01-01T04:59:59Z')).toEqual(['this year', 'this year']);
    expect(when('2027-01-01T05:00:00Z')).toEqual(['in 2026', 'in 2026']);
    expect(when('2026-12-31T15:00:00Z', 'Asia/Tokyo')).toEqual(['in 2026', 'in 2026']);
  });

  it('is the range in words, and as a sentence says it', () => {
    const longer = FINANCE_RANGES.filter((range) => range !== '1d');
    const words = ['5 days', '1 month', '6 months', 'this year', '1 year', '5 years', 'all time'];
    expect(longer.map((range) => RANGE_WORDS[range])).toEqual(words);
    expect(longer.map((range) => changeWhen(range, priced('open'), AT, AT))).toEqual(words);
    expect(longer.map((range) => spokenChangeWhen(range, priced('open'), AT, AT))).toEqual([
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
        states.map((state) => priced(state)),
        AT,
        AT,
      );
    expect(when('open', 'post')).toBe('today');
    expect(when('pre', 'closed')).toBe('last session');
    expect(when('closed', 'open')).toBe('today or last session');
    expect(comparedWhen('1y', [priced('open'), priced('closed')], AT, AT)).toBe('1 year');
  });

  it('is judged on the first compared symbol’s calendar once the card is old', () => {
    const [newYork, tokyo] = [priced('open'), priced('open', PRICED, 'Asia/Tokyo')];
    const evening = Date.parse('2026-12-24T05:00:00Z');
    expect(comparedWhen('1d', [newYork, tokyo], AT, evening)).toBe('that day');
    expect(comparedWhen('1d', [tokyo, newYork], AT, evening)).toBe('today');
    expect(comparedWhen('1d', [newYork, priced('closed')], AT, HALF_A_YEAR_ON)).toBe('that day');
    const newYear = Date.parse('2026-12-31T15:00:00Z');
    expect(comparedWhen('ytd', [newYork, tokyo], AT, newYear)).toBe('this year');
    expect(comparedWhen('ytd', [tokyo, newYork], AT, newYear)).toBe('in 2026');
  });

  it('has words for a market that is not open, and for a change that cannot be measured', () => {
    expect(STATES.map((state) => STATE_WORD[state])).toEqual([undefined, 'after hours', 'pre-market', 'closed']);
    for (const hasSeries of [true, false])
      expect(noChangeText('1d', hasSeries)).toBe('No previous close to compare with');
    expect(noChangeText('5y', false)).toBe('No price history for 5 years');
    // A future whose first close was exactly zero has a history, only no percentage.
    expect(noChangeText('5y', true)).toBe('No starting price to compare with');
    expect(capitalized('after hours')).toBe('After hours');
  });
});

describe('the unit a price is in', () => {
  it('is its currency, and none for an index, which is a level in points', () => {
    expect(unitOf(apple)).toBe('USD');
    for (const asset of ['etf', 'fund', 'future', 'currency', 'crypto'] as const)
      expect(unitOf({ ...apple, asset })).toBe('USD');
    expect(unitOf({ ...apple, asset: 'index' })).toBeUndefined();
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

  /** A New York share's closes for this year, each stamped at the open of its day. */
  const ytd = (days: Record<string, number>, zone = 'America/New_York'): Quote => {
    const t = Object.keys(days).map((day) => Date.parse(day.includes('T') ? day : `${day}T14:30:00Z`) / 1000);
    return { ...apple, zone, series: [{ range: 'ytd', t, c: Object.values(days) }] };
  };

  it("leave out last year's final close, which this year's change is measured from", () => {
    const from = (base: number) => ytd({ '2025-12-31': base, '2026-01-02': 370, '2026-01-05': 380 });
    expect(lowAndHigh(from(365), 'ytd')).toEqual({ low: 370, high: 380 });
    expect(lowAndHigh(from(400), 'ytd')).toEqual({ low: 370, high: 380 });
    // On the year's first session there is only one close after it, which is no span.
    expect(lowAndHigh(ytd({ '2025-12-31': 365, '2026-01-02': 370 }), 'ytd')).toEqual({ low: 365, high: 370 });
    // Any other range starts with a close of its own.
    expect(lowAndHigh(apple, '1y')).toEqual({ low: 266.69, high: 342.43 });
  });

  it('keep the first close of a share listed this year, by the calendar of its market', () => {
    const listed = ytd({ '2026-03-10': 20, '2026-03-11': 25, '2026-03-12': 30 });
    expect(lowAndHigh(listed, 'ytd')).toEqual({ low: 20, high: 30 });
    // 10:00 on 1 January in Sydney is still 31 December in UTC.
    const newYear = { '2025-12-31T23:00:00Z': 20, '2026-01-01T23:00:00Z': 25, '2026-01-04T23:00:00Z': 30 };
    expect(lowAndHigh(ytd(newYear, 'Australia/Sydney'), 'ytd')).toEqual({ low: 20, high: 30 });
    expect(lowAndHigh(ytd(newYear, 'UTC'), 'ytd')).toEqual({ low: 25, high: 30 });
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
