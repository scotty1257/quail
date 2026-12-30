import { describe, expect, it } from 'vitest';
import {
  balanceOn,
  investedByDay,
  type MoneyData,
  movedBy,
  type Overview,
  overviewOf,
  usualSpending,
} from '../src/money/figures';
import type { Account, Portfolio, Transaction } from '../src/money/types';

let nextId = 1;
const tx = (on: string, cents: number, category?: string, more: Partial<Transaction> = {}): Transaction => ({
  id: nextId++,
  accountId: 1,
  on,
  cents,
  description: 'Shop',
  merchant: 'Shop',
  suggested: false,
  ...(category !== undefined && { category }),
  ...more,
});
const account = (id: number, kind: Account['kind'] = 'checking'): Account => ({ id, name: `Account ${id}`, kind });
const known = (accountId: number, on: string, cents: number) => ({ accountId, on, cents });
const money = (data: Partial<MoneyData>): MoneyData => ({
  currency: 'EUR',
  accounts: [account(1)],
  balances: [],
  transactions: [],
  budgets: [],
  ...data,
});
const overview = (transactions: Transaction[], month: string, today: string, more: Partial<MoneyData> = {}) =>
  overviewOf(money({ transactions, ...more }), month, today);

/** A portfolio with one holding for each [account, value]; no value: no price. */
const portfolio = (...holdings: [accountId: number, cents?: number][]): Portfolio => ({
  cents: holdings.reduce((sum, [, cents]) => sum + (cents ?? 0), 0),
  costCents: 0,
  asOf: 0,
  holdings: holdings.map(([accountId, cents], i) => ({
    id: i + 1,
    accountId,
    symbol: `S${i}`,
    name: `S${i}`,
    units: '1',
    costCents: 0,
    ...(cents !== undefined && { cents, price: cents / 100 }),
  })),
});

/** Every number in `value`, however deep. */
const numbersIn = (value: unknown): number[] =>
  typeof value === 'number'
    ? [value]
    : value && typeof value === 'object'
      ? Object.values(value).flatMap(numbersIn)
      : [];

/** What has to hold in every overview whose month has begun. */
function expectAgreement(o: Overview): void {
  for (const n of numbersIn(o)) expect(Number.isFinite(n) && !Object.is(n, -0)).toBe(true);
  expect(o.pace.now.at(-1)).toBe(o.out.now);
  expect(o.months).toHaveLength(12);
  expect(o.months.at(-1)).toEqual({ month: o.month, in: o.in.now, out: o.out.now });
  expect(o.left.now).toBe(o.in.now - o.out.now);
}

describe('money in and out', () => {
  it('counts a transfer in neither, nor as uncategorised', () => {
    const o = overview(
      [tx('2026-03-02', -50000, undefined, { transferId: 99 }), tx('2026-03-02', 50000, undefined, { transferId: 98 })],
      '2026-03',
      '2026-03-31',
    );
    expect([o.in.now, o.out.now, o.uncategorised]).toEqual([0, 0, 0]);
    expect([o.categories, o.merchants]).toEqual([[], []]);
    expectAgreement(o);
  });

  it('takes Income and uncategorised positive amounts for money in, less Income taken back', () => {
    const o = overview(
      [
        tx('2026-03-01', 200000, 'Income'),
        tx('2026-03-02', 5000),
        tx('2026-03-03', -1000, 'Income'),
        tx('2026-03-04', -30000, 'Housing'),
        tx('2026-03-05', -700),
      ],
      '2026-03',
      '2026-03-31',
    );
    expect(o.in.now).toBe(204000); // 200000 + 5000 - 1000
    expect(o.out.now).toBe(30700); // 30000 + 700
    expect(o.left.now).toBe(173300);
    expect(o.rate?.now).toBeCloseTo(173300 / 204000, 10);
    expect(o.uncategorised).toBe(2);
    expect(o.categories).toEqual([
      { category: 'Housing', cents: 30000 },
      { category: 'Uncategorised', cents: 700 },
    ]);
    expectAgreement(o);
  });

  it('lets a refund lower its category, merchant, day and budget', () => {
    const o = overview(
      [tx('2026-03-02', -8000, 'Shopping'), tx('2026-03-02', 3000, 'Shopping')],
      '2026-03',
      '2026-03-31',
      { budgets: [{ category: 'Shopping', cents: 10000 }] },
    );
    expect(o.in.now).toBe(0);
    expect(o.out.now).toBe(5000);
    expect(o.categories).toEqual([{ category: 'Shopping', cents: 5000 }]);
    expect(o.merchants).toEqual([{ merchant: 'Shop', cents: 5000 }]);
    expect(o.days[1]).toEqual({ on: '2026-03-02', cents: 5000 });
    expect(o.budgets).toEqual([{ category: 'Shopping', limit: 10000, spent: 5000 }]);
  });

  it('leaves out a category refunded past zero, which still lowers what went out', () => {
    const o = overview(
      [
        tx('2026-03-02', -2000, 'Groceries', { merchant: 'Lidl' }),
        tx('2026-03-03', 9000, 'Travel', { merchant: 'Airline' }),
      ],
      '2026-03',
      '2026-03-31',
      { budgets: [{ category: 'Travel', cents: 10000 }] },
    );
    expect(o.out.now).toBe(-7000); // 2000 - 9000
    expect(o.left.now).toBe(7000);
    expect(o.categories).toEqual([{ category: 'Groceries', cents: 2000 }]);
    expect(o.merchants).toEqual([{ merchant: 'Lidl', cents: 2000 }]);
    expect(o.budgets[0]?.spent).toBe(0);
    expect(o.days[2]).toEqual({ on: '2026-03-03', cents: 0 });
    expect(o.pace.now.slice(0, 4)).toEqual([0, 2000, -7000, -7000]);
    expectAgreement(o);
  });

  it('has no savings rate without income', () => {
    expect(overview([tx('2026-03-02', -2000, 'Travel')], '2026-03', '2026-03-31')).not.toHaveProperty('rate');
    expect(overview([tx('2026-03-02', -2000, 'Income')], '2026-03', '2026-03-31')).not.toHaveProperty('rate');
    // Income this month but not the one before: the rate stands without a comparison.
    const o = overview([tx('2026-02-02', -5, 'Travel'), tx('2026-03-02', 2000, 'Income')], '2026-03', '2026-03-31');
    expect(o.rate).toEqual({ now: 1 });
  });

  it('shows ten merchants, the most paid first', () => {
    const paid = Array.from({ length: 12 }, (_, i) => tx('2026-03-02', -100 * (i + 1), 'Other', { merchant: `M${i}` }));
    const { merchants } = overview(paid, '2026-03', '2026-03-31');
    expect(merchants).toHaveLength(10);
    expect(merchants[0]).toEqual({ merchant: 'M11', cents: 1200 });
    expect(merchants[9]).toEqual({ merchant: 'M2', cents: 300 });
  });
});

describe('money in on an account you owe on', () => {
  const MARCH = ['2026-03', '2026-03-31'] as const;
  const onCard = { accounts: [account(1, 'card')] };
  const payment = tx('2026-03-10', 81240, undefined, { merchant: 'Payment Received' });
  const refund = tx('2026-03-12', 6000);
  const spent = [tx('2026-03-02', -9500), tx('2026-03-05', -12000)];

  it('counts neither in nor out without a category, and as having none', () => {
    const o = overview([payment, refund, ...spent], ...MARCH, onCard);
    expect([o.in.now, o.out.now, o.left.now, o.uncategorised]).toEqual([0, 21500, -21500, 4]);
    expect(o).not.toHaveProperty('rate');
    expect(o.categories).toEqual([{ category: 'Uncategorised', cents: 21500 }]);
    expect(o.merchants).toEqual([{ merchant: 'Shop', cents: 21500 }]);
    expectAgreement(o);
    expect(overview([payment], ...MARCH, { accounts: [account(1, 'loan')] }).in.now).toBe(0);
  });

  it('lowers spending once it has the category of its shop', () => {
    const sorted = [
      payment,
      { ...refund, category: 'Shopping' },
      ...spent.map((t) => ({ ...t, category: 'Shopping' })),
    ];
    const o = overview(sorted, ...MARCH, onCard);
    expect([o.in.now, o.out.now, o.uncategorised]).toEqual([0, 15500, 1]);
    expect(o.categories).toEqual([{ category: 'Shopping', cents: 15500 }]);
    expectAgreement(o);
  });

  it('is income once you say so, and always is on an account you own', () => {
    expect(overview([{ ...payment, category: 'Income' }], ...MARCH, onCard).in.now).toBe(81240);
    for (const kind of ['checking', 'savings', 'cash', 'property', 'investment'] as const)
      expect(overview([payment], ...MARCH, { accounts: [account(1, kind)] }).in.now, kind).toBe(81240);
  });

  it('counts the same in the months before, in the pace, and in what is usual', () => {
    const earlier = ['2025-12', '2026-01', '2026-02'].flatMap((month) => [
      tx(`${month}-02`, -3000),
      tx(`${month}-20`, 50000),
    ]);
    const data = money({ transactions: [...earlier, payment, ...spent], ...onCard });
    const o = overviewOf(data, ...MARCH);
    expect(o.in).toEqual({ now: 0, before: 0 });
    expect(o.out.before).toBe(3000);
    expect(o.months.map((m) => m.in)).toEqual(Array(12).fill(0));
    expect(o.pace.before.at(-1)).toBe(3000);
    expect(o.unusual).toEqual([{ category: 'Uncategorised', cents: 21500, usual: 3000 }]);
    expect(usualSpending(data, ...MARCH)).toEqual([{ category: 'Uncategorised', cents: 3000 }]);
  });

  it('is told apart by movedBy, which the chat reads', () => {
    expect(movedBy([payment, refund, ...spent], onCard.accounts)).toMatchObject({
      in: { cents: 0, count: 0 },
      out: { cents: 21500, count: 2 },
      unsorted: { cents: 87240, count: 2 },
    });
  });
});

describe('periods', () => {
  it('gives zeros for an empty month', () => {
    const o = overview([], '2026-02', '2026-03-10');
    expect(o).toMatchObject({
      in: { now: 0 },
      out: { now: 0 },
      left: { now: 0 },
      categories: [],
      merchants: [],
      unusual: [],
      upcoming: [],
      netWorth: [],
    });
    for (const figure of [o.in, o.out, o.left]) expect(figure).not.toHaveProperty('before');
    expect(o.days).toHaveLength(28);
    expect(o.pace.now).toEqual(Array(28).fill(0));
    expectAgreement(o);
  });

  it('compares the month so far with the same days of the one before', () => {
    const rows = [
      tx('2026-02-10', -100, 'Travel'),
      tx('2026-02-10', 1000, 'Income'),
      tx('2026-02-11', -900, 'Travel'),
      tx('2026-03-10', -300, 'Travel'),
      tx('2026-03-10', 2000, 'Income'),
      tx('2026-03-11', -5000, 'Travel'), // Still to come: ignored.
    ];
    const o = overview(rows, '2026-03', '2026-03-10');
    expect(o.out).toEqual({ now: 300, before: 100 });
    expect(o.in).toEqual({ now: 2000, before: 1000 });
    expect(o.left).toEqual({ now: 1700, before: 900 });
    expect(o.rate).toEqual({ now: 0.85, before: 0.9 });
    expect(o.pace.now).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 300]);
    expect(o.pace.before).toHaveLength(28);
    expect(o.pace.before[9]).toBe(100);
    expect(o.pace.before[27]).toBe(1000);
    expect(o.days).toHaveLength(10);
    expectAgreement(o);
  });

  it("compares the 31st with a shorter month's last day", () => {
    const rows = [tx('2026-04-30', -700, 'Travel'), tx('2026-05-31', -200, 'Travel')];
    expect(overview(rows, '2026-05', '2026-05-31').out).toEqual({ now: 200, before: 700 });
  });

  it('compares the last day of a short month with the same day, not with the whole month before', () => {
    const rows = [tx('2026-01-28', -50, 'Travel'), tx('2026-01-31', -700, 'Travel'), tx('2026-02-28', -9, 'Travel')];
    expect(overview(rows, '2026-02', '2026-02-28').out).toEqual({ now: 9, before: 50 });
    expect(overview(rows, '2026-02', '2026-03-01').out).toEqual({ now: 9, before: 750 });
  });

  it('compares a month that is over whole with whole', () => {
    // On 5 April, March still counts to its 31st, and February to its 28th.
    const rows = [tx('2026-02-28', -700, 'Travel'), tx('2026-03-31', -200, 'Travel')];
    const o = overview(rows, '2026-03', '2026-04-05');
    expect(o.out).toEqual({ now: 200, before: 700 });
    expect(o.pace.now).toHaveLength(31);
    // February over: 28 days against the whole of January.
    expect(overview([tx('2026-01-31', -50, 'Travel')], '2026-02', '2026-04-05').out).toEqual({ now: 0, before: 50 });
  });

  it('has nothing to compare with before the first transaction', () => {
    const rows = [tx('2026-02-20', -700, 'Travel'), tx('2026-03-01', -200, 'Travel')];
    const early = overview(rows, '2026-03', '2026-03-19');
    expect(early.out).toEqual({ now: 200 });
    expect(early.pace.before).toEqual([]);
    const later = overview(rows, '2026-03', '2026-03-20');
    expect(later.out).toEqual({ now: 200, before: 700 });
    expect(later.pace.before).toHaveLength(28);
    // An empty month after the first transaction was a real zero.
    expect(overview(rows, '2026-05', '2026-05-20').out).toEqual({ now: 0, before: 0 });
  });

  it('lists 12 months, oldest first, across a year', () => {
    const rows = [tx('2025-03-31', -1, 'Travel'), tx('2025-04-01', -20, 'Travel'), tx('2026-01-05', 300, 'Income')];
    const { months } = overview(rows, '2026-03', '2026-03-10');
    expect(months).toHaveLength(12);
    expect(months[0]).toEqual({ month: '2025-04', in: 0, out: 20 });
    expect(months[9]).toEqual({ month: '2026-01', in: 300, out: 0 });
    expect(months[11]).toEqual({ month: '2026-03', in: 0, out: 0 });
  });

  it('gives zeros and no comparison for a month still to come', () => {
    const o = overview([tx('2026-03-01', -200, 'Travel'), tx('2026-04-02', -5, 'Travel')], '2026-04', '2026-03-10');
    expect([o.in, o.out, o.left]).toEqual([{ now: 0 }, { now: 0 }, { now: 0 }]);
    expect([o.pace.now, o.days, o.categories, o.unusual]).toEqual([[], [], [], []]);
    expect(o.uncategorised).toBe(0);
    expect(o.pace.before).toEqual([]);
  });
});

describe('unusual', () => {
  it('compares each category with its average over the same days of three months', () => {
    const rows = [
      tx('2025-12-01', -300, 'Travel'),
      tx('2026-01-02', -300, 'Travel'),
      tx('2026-01-25', -9999, 'Travel'), // After the 10th: not in the same days.
      tx('2026-02-03', -100, 'Travel'),
      tx('2026-02-03', -600, 'Gifts'),
      tx('2026-03-04', -900, 'Travel'),
      tx('2026-03-04', -70),
    ];
    expect(overview(rows, '2026-03', '2026-03-10').unusual).toEqual([
      { category: 'Travel', cents: 900, usual: 233 }, // (300 + 300 + 100) / 3
      { category: 'Gifts', cents: 0, usual: 200 }, // 600 / 3
      { category: 'Uncategorised', cents: 70, usual: 0 },
    ]);
  });

  it('counts a month refunded past zero as nothing', () => {
    const rows = [
      tx('2025-12-01', -300, 'Travel'),
      tx('2026-01-02', 5000, 'Travel'),
      tx('2026-02-03', -300, 'Travel'),
      tx('2026-03-04', 100, 'Travel'),
    ];
    expect(overview(rows, '2026-03', '2026-03-10').unusual).toEqual([{ category: 'Travel', cents: 0, usual: 200 }]);
  });

  it('is empty without transactions in or before the first of the three months', () => {
    const rows = [tx('2026-01-01', -300, 'Travel'), tx('2026-03-04', -900, 'Travel')];
    expect(overview(rows, '2026-03', '2026-03-10').unusual).toEqual([]);
    // Late in the first month is enough.
    expect(overview([tx('2025-12-31', -1, 'Fees'), ...rows], '2026-03', '2026-03-10').unusual).toEqual([
      { category: 'Travel', cents: 900, usual: 100 },
    ]);
  });

  it('shows six, and none that is as usual', () => {
    const same = ['2025-12-01', '2026-01-01', '2026-02-01', '2026-03-01'].map((on) => tx(on, -500, 'Housing'));
    const odd = Array.from({ length: 7 }, (_, i) => tx('2026-03-02', -100 * (i + 1), `C${i}`));
    const { unusual } = overview([...same, ...odd], '2026-03', '2026-03-10');
    expect(unusual.map((u) => u.category)).toEqual(['C6', 'C5', 'C4', 'C3', 'C2', 'C1']);
  });
});

describe('the day that anything is known from', () => {
  it('is that of the oldest transaction, however long ago and also a transfer', () => {
    const old = [tx('2026-02-03', -100), tx('2019-05-06', -100, undefined, { transferId: 9 }), tx('2024-01-01', -100)];
    const o = overview(old, '2026-03', '2026-03-31');
    expect(o.knownFrom).toBe('2019-05-06');
    expect(o.out.before).toBe(100);
  });

  it('is absent without a transaction up to today', () => {
    expect(overview([], '2026-03', '2026-03-31')).not.toHaveProperty('knownFrom');
    expect(overview([tx('2026-04-01', -100)], '2026-03', '2026-03-31')).not.toHaveProperty('knownFrom');
  });
});

describe('usualSpending', () => {
  const usual = (transactions: Transaction[], month = '2026-04', today = '2026-04-10') =>
    usualSpending({ transactions, accounts: [account(1)] }, month, today);
  const three = [
    tx('2026-01-31', -3000, 'Groceries'),
    tx('2026-02-28', -6000, 'Groceries'),
    tx('2026-03-31', -10000, 'Travel'),
  ];

  it('is the average of each category over three whole months, largest first', () => {
    expect(usual(three)).toEqual([
      { category: 'Travel', cents: 3333 },
      { category: 'Groceries', cents: 3000 },
    ]);
  });

  it('leaves out the month itself, transfers and money in, and takes refunds off', () => {
    const more = [
      tx('2026-04-01', -99900, 'Groceries'),
      tx('2026-03-01', -99900, 'Groceries', { transferId: 1 }),
      tx('2026-03-01', 99900, 'Income'),
      tx('2026-03-01', 3000, 'Travel'),
    ];
    expect(usual([...three, ...more])[0]).toEqual({ category: 'Groceries', cents: 3000 });
    expect(usual([...three, ...more])[1]).toEqual({ category: 'Travel', cents: 2333 });
  });

  it('is empty without data for all three, or before they are over', () => {
    expect(usual(three.slice(1))).toEqual([]);
    expect(usual([])).toEqual([]);
    expect(usual(three, '2026-04', '2026-03-31')).toEqual([]);
    expect(usual(three, '2026-04', '2026-04-01')).toHaveLength(2);
  });
});

describe('investedByDay', () => {
  const value = (accountId: number, on: string, cents: number | null) => ({ accountId, on, cents });
  const invested = (investmentValues: ReturnType<typeof value>[], investments?: Portfolio) =>
    investedByDay({ investmentValues, ...(investments && { investments }) }, '2026-03-10');

  it('adds up the accounts, and takes the prices of today', () => {
    const stored = [value(1, '2026-03-01', 100), value(2, '2026-03-01', 50), value(1, '2026-03-10', 1)];
    expect(invested(stored, portfolio([1, 120], [2, 60]))).toEqual([
      { on: '2026-03-01', cents: 150 },
      { on: '2026-03-10', cents: 180 },
    ]);
  });

  it('has no point for a day on which an account that held something has no value', () => {
    const stored = [value(1, '2026-03-01', 100), value(2, '2026-03-01', 50), value(1, '2026-03-05', 110)];
    expect(invested(stored, portfolio([1, 120], [2]))).toEqual([{ on: '2026-03-01', cents: 150 }]);
  });

  it('counts an account from its first value on, and no longer once its holdings went', () => {
    const stored = [
      value(1, '2026-03-01', 100),
      value(1, '2026-03-04', 110),
      value(2, '2026-03-04', 50),
      value(1, '2026-03-06', null),
      value(2, '2026-03-06', 55),
    ];
    expect(invested(stored, portfolio([2, 60]))).toEqual([
      { on: '2026-03-01', cents: 100 },
      { on: '2026-03-04', cents: 160 },
      { on: '2026-03-06', cents: 55 },
      { on: '2026-03-10', cents: 60 },
    ]);
  });

  it('has one point a month, its last, for what is older than ten years', () => {
    const stored = ['2015-12-01', '2015-12-02', '2016-01-05', '2016-01-06', '2016-02-29', '2016-03-01', '2016-03-02'];
    expect(invested(stored.map((on) => value(1, on, 100))).map((point) => point.on)).toEqual([
      '2015-12-01',
      '2015-12-02',
      '2016-01-06',
      '2016-02-29',
      '2016-03-01',
      '2016-03-02',
    ]);
  });

  it('is empty without holdings, and ignores what comes after today', () => {
    expect(invested([])).toEqual([]);
    expect(invested([value(1, '2026-03-11', 5)])).toEqual([]);
  });
});

describe('balanceOn', () => {
  const data = money({
    balances: [known(1, '2026-03-20', 5000), known(1, '2026-03-10', 1000)],
    transactions: [
      tx('2026-03-05', -100),
      tx('2026-03-08', -200),
      tx('2026-03-10', -400),
      tx('2026-03-12', 50),
      tx('2026-03-25', -1000),
      tx('2026-03-12', 7777, undefined, { accountId: 2 }),
    ],
  });
  it.each([
    ['2026-03-04', undefined], // Before the first transaction.
    ['2026-03-05', 1600], // 1000 + 400 + 200
    ['2026-03-07', 1600],
    ['2026-03-08', 1400], // 1000 + 400
    ['2026-03-10', 1000], // Known at the end of the day, that day's transaction included.
    ['2026-03-12', 1050],
    ['2026-03-19', 1050],
    ['2026-03-20', 5000], // The later known balance takes over.
    ['2026-03-25', 4000],
    ['2027-01-01', 4000],
  ])('is worked out for %s', (on, cents) => {
    expect(balanceOn(1, data, on)).toBe(cents);
  });

  it('starts at the balance when no transaction comes before it, and is unknown without one', () => {
    const later = money({ balances: [known(1, '2026-03-10', 1000)], transactions: [tx('2026-03-12', 50)] });
    expect(balanceOn(1, later, '2026-03-09')).toBeUndefined();
    expect(balanceOn(1, later, '2026-03-10')).toBe(1000);
    expect(balanceOn(2, later, '2026-03-10')).toBeUndefined();
  });

  it('counts transfers', () => {
    const moved = money({
      balances: [known(1, '2026-03-10', 1000)],
      transactions: [tx('2026-03-12', -300, undefined, { transferId: 9 })],
    });
    expect(balanceOn(1, moved, '2026-03-12')).toBe(700);
  });
});

describe('net worth', () => {
  const sumOf = (o: Overview) => o.accounts.reduce((sum, a) => sum + (a.balance?.cents ?? Number.NaN), 0);

  it('adds up every account by day, with loans and cards lowering it', () => {
    const o = overviewOf(
      money({
        accounts: [account(1), account(2, 'loan'), account(3, 'card')],
        balances: [known(1, '2026-03-02', 10000), known(2, '2026-03-03', -7000), known(3, '2026-03-04', -500)],
        transactions: [
          tx('2026-03-01', -100),
          tx('2026-03-05', -1000, undefined, { transferId: 9 }),
          tx('2026-03-05', 1000, undefined, { accountId: 2, transferId: 8 }),
          tx('2026-03-06', -40, 'Travel', { accountId: 3 }),
          tx('2026-03-08', -9999), // Still to come.
        ],
      }),
      '2026-01', // Whatever month is shown.
      '2026-03-07',
    );
    expect(o.netWorth).toEqual([
      { on: '2026-03-04', cents: 2500 }, // The first day all three are known: 10000 - 7000 - 500
      { on: '2026-03-05', cents: 2500 }, // Paying off a loan moves nothing.
      { on: '2026-03-06', cents: 2460 },
      { on: '2026-03-07', cents: 2460 },
    ]);
    expect(o.accounts.map((a) => a.balance)).toEqual([
      { cents: 9000, on: '2026-03-02' },
      { cents: -6000, on: '2026-03-03' },
      { cents: -540, on: '2026-03-04' },
    ]);
    expect(sumOf(o)).toBe(2460);
  });

  it('has one point a month, its last known day, for what is older than ten years', () => {
    const { netWorth } = overview([tx('2016-02-10', 500)], '2026-03', '2026-03-10', {
      balances: [known(1, '1970-01-15', 1000)],
    });
    const days = netWorth.map((point) => point.on);
    expect(days.slice(0, 3)).toEqual(['1970-01-15', '1970-01-31', '1970-02-28']);
    const cut = days.indexOf('2016-02-29');
    expect(days.slice(cut - 1, cut + 3)).toEqual(['2016-01-31', '2016-02-29', '2016-03-01', '2016-03-02']);
    expect(netWorth.slice(cut - 1, cut + 1).map((point) => point.cents)).toEqual([1000, 1500]);
    expect(days.at(-1)).toBe('2026-03-10');
    expect(new Set(days).size).toBe(days.length);
  });

  it('is empty when an account has no balance, or none yet', () => {
    const accounts = [account(1), account(2)];
    const transactions = [tx('2026-03-01', -5, undefined, { accountId: 2 })];
    const of = (...balances: MoneyData['balances']) =>
      overviewOf(money({ accounts, balances, transactions }), '2026-03', '2026-03-07');
    const o = of(known(1, '2026-03-02', 100));
    expect(o.netWorth).toEqual([]);
    expect(o.accounts[0]?.balance).toEqual({ cents: 100, on: '2026-03-02' });
    expect(o.accounts[1]).not.toHaveProperty('balance');
    // A balance dated tomorrow isn't known today, though the account carries it.
    const early = overviewOf(
      money({
        accounts: [account(1), { ...account(2), balance: { cents: 1, on: '2026-03-08' } }],
        balances: [known(1, '2026-03-02', 100), known(2, '2026-03-08', 1)],
        transactions,
      }),
      '2026-03',
      '2026-03-07',
    );
    expect(early.netWorth).toEqual([]);
    expect(early.accounts[1]).not.toHaveProperty('balance');
    expect(overviewOf(money({ accounts: [] }), '2026-03', '2026-03-07').netWorth).toEqual([]);
  });

  it('agrees with balanceOn on every day', () => {
    const data = money({
      accounts: [account(1), account(2)],
      balances: [known(1, '2026-02-20', 900), known(1, '2026-03-03', 150), known(2, '2026-02-10', 40)],
      transactions: [
        tx('2026-02-05', 11),
        tx('2026-02-05', 12),
        tx('2026-02-05', 5, undefined, { accountId: 2 }),
        tx('2026-02-20', 13),
        tx('2026-02-28', -14),
        tx('2026-03-03', 15),
        tx('2026-03-04', -16),
        tx('2026-03-04', -17, undefined, { accountId: 2 }),
      ],
    });
    const { netWorth } = overviewOf(data, '2026-03', '2026-03-10');
    expect(netWorth[0]?.on).toBe('2026-02-05');
    expect(netWorth).toHaveLength(34); // 24 days of February and 10 of March
    for (const { on, cents } of netWorth) {
      expect(cents).toBe((balanceOn(1, data, on) as number) + (balanceOn(2, data, on) as number));
    }
  });

  describe('with investments', () => {
    const accounts = [account(1), account(2, 'investment'), account(3, 'investment')];
    const balances = [known(1, '2026-03-01', 1000), known(2, '2026-03-01', 200), known(3, '2026-03-01', 30)];
    const investmentValues = [known(2, '2026-03-04', 500), known(2, '2026-03-02', 400), known(3, '2026-03-03', 40)];
    const of = (more: Partial<MoneyData>, today = '2026-03-06') =>
      overviewOf(money({ accounts, balances, ...more }), '2026-03', today);
    const cents = (o: Overview) => o.netWorth.map((p) => p.cents);
    /** Each day of March that has a point, and its value. */
    const points = (o: Overview) => Object.fromEntries(o.netWorth.map((p) => [Number(p.on.slice(8)), p.cents]));

    it("uses each account's stored values, and the prices of today", () => {
      const o = of({ investmentValues, investments: portfolio([2, 350], [2, 200], [3, 50]) });
      // Account 1 has 1000 throughout.
      expect(cents(o)).toEqual([
        1230, // 200 + 30, typed
        1430, // 400 stored + 30 typed
        1440, // 400 + 40
        1540, // 500 + 40
        1540,
        1600, // 550 + 50 at today's prices
      ]);
      expect(o.accounts.map((a) => a.balance)).toEqual([
        { cents: 1000, on: '2026-03-01' },
        { cents: 550, on: '2026-03-06' },
        { cents: 50, on: '2026-03-06' },
      ]);
      expect(sumOf(o)).toBe(o.netWorth.at(-1)?.cents);
      expect(o.investments?.cents).toBe(600);
    });

    it('keeps the typed balance of an account until its own first stored value', () => {
      // Account 2 is worth 1000 all along. Account 3 has a typed 500, and its first holding on the 4th.
      const o = of(
        {
          accounts: accounts.slice(1),
          balances: [known(3, '2026-03-01', 500)],
          investmentValues: [known(2, '2026-03-01', 1000), known(2, '2026-03-04', 1000), known(3, '2026-03-04', 500)],
          investments: portfolio([2, 1000], [3, 500]),
        },
        '2026-03-05',
      );
      expect(cents(o)).toEqual([1500, 1500, 1500, 1500, 1500]);
      expect(sumOf(o)).toBe(1500);
    });

    describe('when the holdings of an account are gone', () => {
      // Account 2 had a typed 1000 before its holdings, which go on the 4th. Account 3 keeps its own.
      const gone = (more: Partial<MoneyData> = {}) =>
        of({
          accounts: accounts.slice(1),
          balances: [known(2, '2026-03-01', 1000)],
          investmentValues: [
            ...['01', '02', '03'].map((day) => known(2, `2026-03-${day}`, 1000)),
            ...['01', '02', '03', '04'].map((day) => known(3, `2026-03-${day}`, 500)),
          ],
          investments: portfolio([3, 500]),
          ...more,
        });

      it('counts it once while it had them, and not at all after without a later balance', () => {
        const o = gone();
        expect(points(o)).toEqual({ 1: 1500, 2: 1500, 3: 1500 });
        expect(o.accounts[0]).not.toHaveProperty('balance');
        expect(o.accounts[1]?.balance).toEqual({ cents: 500, on: '2026-03-06' });
      });

      it('leaves a gap until a later typed balance', () => {
        const o = gone({ balances: [known(2, '2026-03-01', 1000), known(2, '2026-03-05', 700)] });
        expect(points(o)).toEqual({ 1: 1500, 2: 1500, 3: 1500, 5: 1200, 6: 1200 });
        expect(o.accounts[0]?.balance).toEqual({ cents: 700, on: '2026-03-05' });
        expect(sumOf(o)).toBe(1200);
      });

      it('runs back from the later balance, no further than the day after the last stored one', () => {
        const o = gone({
          balances: [known(2, '2026-03-05', 700)],
          transactions: [
            tx('2026-02-20', 5, undefined, { accountId: 2 }),
            tx('2026-03-05', -100, undefined, { accountId: 2 }),
            tx('2026-03-06', -50, undefined, { accountId: 2 }),
          ],
        });
        // On the 4th 700 + 100, and on the 6th 700 - 50.
        expect(points(o)).toEqual({ 1: 1500, 2: 1500, 3: 1500, 4: 1300, 5: 1200, 6: 1150 });
        expect(sumOf(o)).toBe(1150);
      });

      it('counts stored values also when no account has holdings any more', () => {
        const o = gone({ investments: undefined });
        expect(points(o)).toEqual({ 1: 1500, 2: 1500, 3: 1500 });
        expect(o).not.toHaveProperty('investments');
      });
    });

    it('keeps an investment account without holdings an ordinary one', () => {
      const o = of({ investmentValues: investmentValues.slice(0, 2), investments: portfolio([2, 600]) });
      expect(cents(o)).toEqual([1230, 1430, 1430, 1530, 1530, 1630]);
      expect(sumOf(o)).toBe(1630);
    });

    it('keeps the days before the first holding, without its account', () => {
      const typed = balances.slice(0, 1);
      const o = of({ balances: typed, investmentValues, investments: portfolio([2, 600], [3, 0]) });
      // 1000, then 400 more on the 2nd, 40 on the 3rd, and 500 for the 400 on the 4th.
      expect(points(o)).toEqual({ 1: 1000, 2: 1400, 3: 1440, 4: 1540, 5: 1540, 6: 1600 });
      expect(o.joined).toEqual([
        { accountId: 2, on: '2026-03-02', cents: 400 },
        { accountId: 3, on: '2026-03-03', cents: 40 },
      ]);
      // Nothing stored yet: today is the first day they are known.
      const today = of({ balances: typed, investments: portfolio([2, 600], [3, 0]) });
      expect(points(today)).toEqual({ 1: 1000, 2: 1000, 3: 1000, 4: 1000, 5: 1000, 6: 1600 });
      expect(today.joined).toEqual([
        { accountId: 2, on: '2026-03-06', cents: 600 },
        { accountId: 3, on: '2026-03-06', cents: 0 },
      ]);
    });

    it('still has no point before an account without holdings is known', () => {
      const o = of({ balances: [known(1, '2026-03-04', 1000)], accounts: accounts.slice(0, 2), investmentValues });
      expect(o.netWorth[0]?.on).toBe('2026-03-04');
      // One of the two is without holdings and without a balance.
      expect(of({ balances: balances.slice(0, 1), investments: portfolio([2, 600]) }).netWorth).toEqual([]);
    });

    it('counts an account by its balance before its holdings, and leaves the step between the two out too', () => {
      const o = of({ accounts: accounts.slice(0, 2), investmentValues, investments: portfolio([2, 600]) });
      expect(points(o)).toEqual({ 1: 1200, 2: 1400, 3: 1400, 4: 1500, 5: 1500, 6: 1600 });
      expect(o.joined).toEqual([{ accountId: 2, on: '2026-03-02', cents: 200, hadBalance: true }]);
      // A holding bought with what was there changes nothing, so there is nothing to say.
      const same = of({
        accounts: accounts.slice(0, 2),
        investmentValues: [known(2, '2026-03-02', 200)],
        investments: portfolio([2, 600]),
      });
      expect(same.joined).toEqual([]);
      // Nor does it bring back days from before that balance, with a price or without.
      for (const held of [portfolio([2, 200]), portfolio([2])]) {
        const typedLater = of({
          accounts: accounts.slice(0, 2),
          balances: [known(1, '2026-03-01', 1000), known(2, '2026-03-03', 200)],
          investments: held,
        });
        expect(typedLater.netWorth[0]?.on).toBe('2026-03-03');
      }
    });

    it('has no point on a day a new holding has no price, and keeps those before', () => {
      const o = of({ balances: balances.slice(0, 1), accounts: accounts.slice(0, 2), investments: portfolio([2]) });
      expect(points(o)).toEqual({ 1: 1000, 2: 1000, 3: 1000, 4: 1000, 5: 1000 });
      expect(o.joined).toEqual([]);
    });

    it('ends on the last stored day of an account with a holding that has no price', () => {
      const investments = portfolio([2, 600], [2], [3, 50]);
      const o = of({ investmentValues, investments });
      expect(o.netWorth.at(-1)).toEqual({ on: '2026-03-04', cents: 1540 }); // 1000 + 500 + 40
      expect(o.accounts[1]).not.toHaveProperty('balance');
      expect(o.accounts[2]?.balance).toEqual({ cents: 50, on: '2026-03-06' });
      // Nothing stored: the typed balances hold until the day before.
      expect(of({ investments }).netWorth.at(-1)).toEqual({ on: '2026-03-05', cents: 1230 });
    });

    it('runs no balance back across the time an account had holdings', () => {
      // Account 2 moved 10 on the 1st, and its first value was stored on the 3rd.
      const from = (on: string, investments?: Portfolio) =>
        points(
          of({
            accounts: accounts.slice(1, 2),
            balances: [known(2, on, 700)],
            transactions: [tx('2026-03-01', 10, undefined, { accountId: 2 })],
            investmentValues: [known(2, '2026-03-03', 400), known(2, '2026-03-04', 500)],
            investments,
          }),
        );
      const held = portfolio([2, 600]);
      // Typed while it has holdings: nothing is known before the 3rd.
      expect(from('2026-03-04', held)).toEqual({ 3: 400, 4: 500, 5: 500, 6: 600 });
      // Typed after they are gone: it counts from the 5th only.
      expect(from('2026-03-06')).toEqual({ 3: 400, 4: 500, 5: 700, 6: 700 });
      // Typed on the first stored day: it still runs back.
      expect(from('2026-03-03', held)).toEqual({ 1: 700, 2: 700, 3: 400, 4: 500, 5: 500, 6: 600 });
    });

    describe('when an end mark says which day the holdings went', () => {
      const only2 = { accounts: accounts.slice(1, 2), balances: [known(2, '2026-03-05', 700)] };
      const mark = (on: string) => ({ accountId: 2, on, cents: null });

      it('is an ordinary account from the mark to the next holdings', () => {
        const investmentValues = [known(2, '2026-03-03', 1000), mark('2026-03-05'), known(2, '2026-03-08', 900)];
        const o = of({ ...only2, investmentValues, investments: portfolio([2, 900]) }, '2026-03-08');
        expect(points(o)).toEqual({ 3: 1000, 4: 1000, 5: 700, 6: 700, 7: 700, 8: 900 });
        // Bought back today, with nothing stored yet.
        const today = of({
          ...only2,
          investmentValues: investmentValues.slice(0, 2),
          investments: portfolio([2, 900]),
        });
        expect(points(today)).toEqual({ 3: 1000, 4: 1000, 5: 700, 6: 900 });
        // The same without a price: today isn't known.
        const unpriced = of({ ...only2, investmentValues: investmentValues.slice(0, 2), investments: portfolio([2]) });
        expect(points(unpriced)).toEqual({ 3: 1000, 4: 1000, 5: 700 });
        expect(unpriced.accounts[0]).not.toHaveProperty('balance');
      });

      it('counts only balances from the mark on and by the next first day', () => {
        const values = (on: string) =>
          points(
            of(
              {
                ...only2,
                balances: [known(2, '2026-03-04', 50), known(2, on, 700)],
                transactions: ['2026-03-01', '2026-03-07'].map((day) => tx(day, -100, undefined, { accountId: 2 })),
                investmentValues: [known(2, '2026-03-03', 1000), mark('2026-03-05'), known(2, '2026-03-08', 900)],
                investments: portfolio([2, 900]),
              },
              '2026-03-09',
            ),
          );
        // Run back from the 8th to the mark, and no further.
        expect(values('2026-03-08')).toEqual({ 3: 1000, 4: 1000, 5: 800, 6: 800, 7: 700, 8: 900, 9: 900 });
        expect(values('2026-03-09')).toEqual({ 3: 1000, 4: 1000, 8: 900, 9: 900 });
      });

      it('shows the balance typed since, or none', () => {
        const investmentValues = [known(2, '2026-03-03', 1000), mark('2026-03-06')];
        const before = of({ ...only2, investmentValues });
        expect(points(before)).toEqual({ 3: 1000, 4: 1000, 5: 1000 });
        expect(before.accounts[0]).not.toHaveProperty('balance');
        const after = of({ ...only2, balances: [known(2, '2026-03-06', 700)], investmentValues }, '2026-03-07');
        expect(points(after)).toEqual({ 3: 1000, 4: 1000, 5: 1000, 6: 700, 7: 700 });
        expect(after.accounts[0]?.balance).toEqual({ cents: 700, on: '2026-03-06' });
      });
    });

    it('ignores stored values after today', () => {
      const o = of({ investmentValues, investments: portfolio([2, 1], [3, 2]) }, '2026-03-02');
      expect(cents(o)).toEqual([1230, 1003]);
    });
  });
});

describe('upcoming', () => {
  it('holds the bills due within 30 days, late ones too, soonest first', () => {
    const paid = (merchant: string, ...days: string[]) => days.map((on) => tx(on, -1000, 'Other', { merchant }));
    const rows = [
      ...paid('Insurance', '2025-07-20', '2025-10-20', '2026-01-20'), // 20 April: 31 days off.
      ...paid('Water', '2025-07-19', '2025-10-19', '2026-01-19'), // 19 April: 30 days off.
      ...paid('Rent', '2025-12-28', '2026-01-28', '2026-02-28'),
      ...paid('Gym', '2025-12-15', '2026-01-15', '2026-02-15'), // Five days late.
    ];
    expect(overview(rows, '2026-01', '2026-03-20').upcoming.map((b) => [b.merchant, b.on])).toEqual([
      ['Gym', '2026-03-15'],
      ['Rent', '2026-03-28'],
      ['Water', '2026-04-19'],
    ]);
  });
});

describe('a large example', () => {
  it('gives an overview of 20,000 transactions in 10 accounts quickly', () => {
    const start = Date.UTC(2017, 0, 1);
    const day = (n: number) => new Date(start + n * 86_400_000).toISOString().slice(0, 10);
    const categories = ['Groceries', 'Travel', 'Income', undefined];
    const transactions = Array.from({ length: 20_000 }, (_, i) =>
      tx(day((i * 7) % 3640), ((i * 37) % 9001) - 6000, categories[i % 4], {
        accountId: (i % 10) + 1,
        merchant: `M${i % 400}`,
      }),
    );
    const accounts = Array.from({ length: 10 }, (_, i) => account(i + 1));
    const balances = accounts.flatMap((a) => [known(a.id, day(1000), 5000), known(a.id, day(3000), 7000)]);
    const investmentValues = Array.from({ length: 1200 }, (_, i) => known((i % 2) + 1, day(2400 + (i >> 1) * 2), i));
    const investments = portfolio([1, 900], [2, 800]);
    const data = money({ accounts, balances, transactions, investmentValues, investments });
    overviewOf(data, '2026-12', '2026-12-20');
    const began = performance.now();
    const o = overviewOf(data, '2026-12', '2026-12-20');
    const took = performance.now() - began;
    expectAgreement(o);
    expect(o.netWorth.length).toBeGreaterThan(3500);
    expect(o.netWorth.at(-1)?.cents).toBe(o.accounts.reduce((sum, a) => sum + (a.balance?.cents ?? 0), 0));
    // Far above the few milliseconds it takes, so that a busy machine passes and a sum afresh for each day doesn't.
    expect(took).toBeLessThan(1000);
  });
});
