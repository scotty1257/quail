import { describe, expect, it } from 'vitest';
import { findBills } from '../src/money/recurring';
import type { Transaction } from '../src/money/types';

/** Charges by one merchant: a day and the whole amounts paid, in cents. */
const charges = (merchant: string, ...paid: [on: string, cents: number][]): Transaction[] =>
  paid.map(([on, cents], i) => ({
    id: i + 1,
    accountId: 1,
    on,
    cents: -cents,
    description: merchant,
    merchant,
    suggested: false,
  }));
/** The same amount on each day. */
const every = (merchant: string, ...days: string[]) =>
  charges(merchant, ...days.map((on): [string, number] => [on, 1000]));
const nextOf = (today: string, ...days: string[]) => findBills(every('Gym', ...days), today)[0]?.on;

describe('findBills', () => {
  it('takes three charges 28 to 33 days apart for a monthly bill', () => {
    // 31 and 28 days apart.
    expect(findBills(every('Netflix', '2026-01-12', '2026-02-12', '2026-03-12'), '2026-03-20')).toEqual([
      { merchant: 'Netflix', cents: 1000, on: '2026-04-12', every: 'month' },
    ]);
  });

  describe('charged weekly', () => {
    const DAYS = ['2026-03-01', '2026-03-08', '2026-03-15', '2026-03-22', '2026-03-29'];
    const weekly = (...cents: number[]) =>
      findBills(charges('Lidl', ...cents.map((c, i): [string, number] => [DAYS[i]!, c])), DAYS[cents.length - 1]!)
        .length;

    it.each([
      ['three that are equal', [1000, 1000, 1000], 1],
      ['one a fifth above the middle one', [1000, 1000, 1200], 1],
      ['one more than a fifth above', [1000, 1000, 1201], 0],
      ['one a fifth below', [800, 1000, 1000], 1],
      ['one more than a fifth below', [799, 1000, 1000], 0],
      ['three shops of a week apart', [6690, 5120, 8765], 0],
      ['an odd one before the last four', [9000, 1000, 1010, 1000, 990], 1],
      ['an odd one among the last four', [1000, 9000, 1010, 1000, 990], 0],
    ])('is a bill when its charges are close: %s', (_, cents, count) => {
      expect(weekly(...cents)).toBe(count);
    });

    it('is another rule than for a monthly or a yearly bill', () => {
      const paid = (...days: string[]) =>
        findBills(charges('Power', ...days.map((on, i): [string, number] => [on, 1000 + i * 900])), days[2]);
      expect(paid('2026-01-12', '2026-02-12', '2026-03-12')).toHaveLength(1);
      expect(paid('2024-05-09', '2025-05-09', '2026-05-09')).toHaveLength(1);
      expect(paid('2026-03-01', '2026-03-15', '2026-03-29')).toHaveLength(1);
    });
  });

  it('wants three charges', () => {
    expect(findBills(every('Netflix', '2026-01-12', '2026-02-12'), '2026-02-20')).toEqual([]);
  });

  it.each([
    ['week', '2026-03-22', ['2026-03-01', '2026-03-08', '2026-03-15']],
    ['2 weeks', '2026-04-12', ['2026-03-01', '2026-03-15', '2026-03-29']],
    ['quarter', '2026-10-05', ['2026-01-05', '2026-04-05', '2026-07-05']],
    ['year', '2027-05-09', ['2024-05-09', '2025-05-09', '2026-05-09']],
  ] as const)('knows a bill paid every %s', (period, next, days) => {
    expect(findBills(every('Gym', ...days), days[2])).toEqual([
      { merchant: 'Gym', cents: 1000, on: next, every: period },
    ]);
  });

  it.each([
    [5, false],
    [6, true],
    [8, true],
    [9, false],
    [12, false],
    [13, true],
    [15, true],
    [16, false],
    [27, false],
    [28, true],
    [33, true],
    [34, false],
    [87, false],
    [88, true],
    [95, true],
    [96, false],
    [359, false],
    [360, true],
    [370, true],
    [371, false],
  ])('judges charges %i days apart: a bill is %s', (gap, isBill) => {
    const start = Date.UTC(2024, 0, 10);
    const days = [0, gap, 2 * gap].map((n) => new Date(start + n * 86_400_000).toISOString().slice(0, 10));
    expect(findBills(every('Gym', ...days), days[2] as string)).toHaveLength(isBill ? 1 : 0);
  });

  it('finds no bill in uneven spacing, or in two spacings that differ', () => {
    // 4, 9 and 7 days apart.
    expect(findBills(every('Lidl', '2026-03-01', '2026-03-05', '2026-03-14', '2026-03-21'), '2026-03-22')).toEqual([]);
    // A week, then two.
    expect(findBills(every('Lidl', '2026-03-01', '2026-03-08', '2026-03-22'), '2026-03-22')).toEqual([]);
  });

  it('judges the latest charges, whatever came before them', () => {
    const days = ['2025-11-02', '2025-11-20', '2026-01-12', '2026-02-12', '2026-03-12'];
    expect(nextOf('2026-03-20', ...days)).toBe('2026-04-12');
    // The latest gap is the odd one: 12 March to 20 March.
    expect(nextOf('2026-03-20', '2026-01-12', '2026-02-12', '2026-03-12', '2026-03-20')).toBeUndefined();
  });

  it('marks a rise of more than 3% over the usual charge', () => {
    const paid = (latest: number) =>
      findBills(
        charges('Netflix', ['2026-01-12', 1000], ['2026-02-12', 1000], ['2026-03-12', latest]),
        '2026-03-20',
      )[0];
    expect(paid(1040)).toMatchObject({ cents: 1040, roseFrom: 1000 });
    for (const latest of [1020, 1030, 900]) expect(paid(latest)).not.toHaveProperty('roseFrom');
  });

  it('takes the median of the three charges before for the usual one', () => {
    // 5000 is too long ago; the middle one of 900, 1002 and 1001 is 1001.
    const bill = findBills(
      charges(
        'Power',
        ['2026-01-12', 5000],
        ['2026-02-12', 900],
        ['2026-03-12', 1002],
        ['2026-04-12', 1001],
        ['2026-05-12', 1200],
      ),
      '2026-05-20',
    )[0];
    expect(bill?.roseFrom).toBe(1001);
  });

  it('averages the two charges before in whole cents when there are only two', () => {
    const paid = charges('Power', ['2026-01-12', 1000], ['2026-02-12', 1001], ['2026-03-12', 1200]);
    expect(findBills(paid, '2026-03-20')[0]?.roseFrom).toBe(1001); // 1000.5
  });

  it('stops marking a rise once two of the three charges before were at the new price', () => {
    const months = ['01', '02', '03', '04', '05', '06', '07', '08'];
    const paid = charges('Netflix', ...months.map((m, i): [string, number] => [`2026-${m}-12`, i < 5 ? 1000 : 1200]));
    const roseFrom = (count: number) => findBills(paid.slice(0, count), `2026-${months[count - 1]}-20`)[0]?.roseFrom;
    // Before June's: 1000 three times. Before July's: 1000, 1000, 1200. Before August's: 1000, 1200, 1200.
    expect([roseFrom(6), roseFrom(7), roseFrom(8)]).toEqual([1000, 1000, undefined]);
  });

  it('leaves charges from before the even run out of the usual amount', () => {
    const bill = findBills(
      charges(
        'Apple',
        ['2025-06-01', 90000],
        ['2025-07-20', 90000],
        ['2025-09-28', 90000],
        ['2026-01-12', 1000],
        ['2026-02-12', 1000],
        ['2026-03-12', 1100],
      ),
      '2026-03-20',
    )[0];
    expect(bill?.roseFrom).toBe(1000);
  });

  it('keeps the day of the month, clamped to a short month', () => {
    expect(nextOf('2026-01-31', '2025-11-30', '2025-12-31', '2026-01-31')).toBe('2026-02-28');
    // 28 February is that month's last day, so the 31st comes back.
    expect(nextOf('2026-02-28', '2025-12-31', '2026-01-31', '2026-02-28')).toBe('2026-03-31');
    // 27 February isn't, so the latest day counts.
    expect(nextOf('2026-02-27', '2025-12-30', '2026-01-28', '2026-02-27')).toBe('2026-03-27');
    // 29 February 2024, then the last day of two short Februaries.
    expect(nextOf('2026-02-28', '2024-02-29', '2025-02-28', '2026-02-28')).toBe('2027-02-28');
  });

  it('keeps a late bill until its second missed date', () => {
    const days = ['2026-01-12', '2026-02-12', '2026-03-12'];
    expect(nextOf('2026-05-11', ...days)).toBe('2026-04-12');
    expect(nextOf('2026-05-12', ...days)).toBeUndefined();
  });

  it('counts only money out, transfers aside, up to today', () => {
    const paid = every('Someone', '2026-01-12', '2026-02-12', '2026-03-12');
    const with_ = (change: Partial<Transaction>) =>
      findBills(
        paid.map((t) => ({ ...t, ...change })),
        '2026-03-20',
      );
    expect(with_({})).toHaveLength(1);
    expect(with_({ cents: 1000 })).toEqual([]);
    expect(with_({ transferId: 9 })).toEqual([]);
    expect(with_({ category: 'Income' })).toEqual([]);
    // Today only two of them have happened.
    expect(findBills(paid, '2026-03-11')).toEqual([]);
  });

  it('gives several bills soonest first, whatever the order of the transactions', () => {
    const rows = [
      ...every('Rent', '2026-01-28', '2026-02-28', '2026-03-28'),
      ...every('Gym', '2026-02-05', '2026-03-05', '2026-04-05'),
    ].reverse();
    expect(findBills(rows, '2026-04-06').map((b) => [b.merchant, b.on])).toEqual([
      ['Rent', '2026-04-28'],
      ['Gym', '2026-05-05'],
    ]);
  });
});
