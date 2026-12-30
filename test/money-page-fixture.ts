import type { MethodResult } from '../src/engine/protocol/results';
import { addDays, addMonths, dayIn } from '../src/money/dates';
import { type MoneyData, overviewOf, usualSpending } from '../src/money/figures';
import { DEFAULT_LAYOUT, type Transaction } from '../src/money/types';
import type { Shown } from '../web/src/money';

/**
 * Made-up money for the tests of the Money page, worked out by the engine's own functions so that the page is tested
 * on what it will be sent. It is Tuesday 22 December 2026.
 */
export const TODAY = '2026-12-22';
export const MONTH = '2026-12';

export type MoneyReply = MethodResult<'money.overview'>;

const LONG_MERCHANT = 'The Very Long Named Artisan Sourdough Bakery and Coffee Roasting Company of Upper Harbor Street';

type Move = [on: string, cents: number, merchant: string, category?: string];

const rows = (moves: Move[]): Transaction[] =>
  moves
    .filter(([on]) => on <= TODAY)
    .map(([on, cents, merchant, category], i) => ({
      id: i + 1,
      accountId: 1,
      on,
      cents,
      description: merchant.toUpperCase(),
      merchant,
      ...(category && { category }),
      suggested: false,
    }));

/** One ordinary month: pay, rent, bills that repeat, and spending that differs a little from month to month. */
function monthOfMoves(month: string, i: number): Move[] {
  return [
    [dayIn(month, 1), -145000, 'Rent', 'Housing'],
    [dayIn(month, 4), -8000 - i * 100, 'Power and Gas', 'Utilities'],
    [dayIn(month, 6), -6420 - i * 310, 'Greenleaf Market', 'Groceries'],
    [dayIn(month, 9), -4800, 'Fibre Internet', 'Utilities'],
    [dayIn(month, 12), i > 11 ? -1799 : -1499, 'Streamly', 'Subscriptions'],
    [dayIn(month, 13), -2350, LONG_MERCHANT, 'Eating out'],
    [dayIn(month, 15), 520000, 'Payroll', 'Income'],
    [dayIn(month, 18), -3115 - i * 90, 'Harbor Foods', 'Groceries'],
    [dayIn(month, 20), -1275, 'City Transit'],
    [dayIn(month, 21), i === 13 ? -31000 : -4000, 'Homeward', 'Shopping'],
  ];
}

const HOLDINGS = [
  { symbol: 'WLD', name: 'World index fund', cents: 2412000, costCents: 2010000 },
  { symbol: 'USM', name: 'US total market', cents: 1286000, costCents: 1090000 },
  { symbol: 'BND', name: 'Bond fund', cents: 743000, costCents: 760000 },
].map((h, i) => ({ ...h, id: i + 1, accountId: 4, units: '10', price: h.cents / 1000 }));

/** Fourteen months of records in four accounts. */
export const DATA: MoneyData = {
  currency: 'GBP',
  accounts: [
    { id: 1, name: 'Everyday checking', kind: 'checking' },
    { id: 2, name: 'Savings', kind: 'savings' },
    { id: 3, name: 'Credit card', kind: 'card' },
    { id: 4, name: 'Brokerage', kind: 'investment' },
  ],
  balances: [
    { accountId: 1, cents: 812345, on: '2026-12-20' },
    { accountId: 2, cents: 1420000, on: '2025-11-01' },
    { accountId: 3, cents: -61240, on: '2025-11-01' },
  ],
  transactions: rows(Array.from({ length: 14 }, (_, i) => monthOfMoves(addMonths(MONTH, i - 13), i)).flat()),
  budgets: [
    { category: 'Groceries', cents: 60000 },
    { category: 'Shopping', cents: 30000 },
    { category: 'Subscriptions', cents: 1900 },
  ],
  investments: {
    cents: 4441000,
    costCents: 3860000,
    asOf: Date.UTC(2026, 11, 22, 15, 4),
    holdings: HOLDINGS,
  },
  investmentValues: Array.from({ length: 416 }, (_, i) => ({
    accountId: 4,
    on: addDays('2025-11-01', i),
    cents: 3900000 + i * 1300,
  })),
};

/** What `money.overview` answers for `data`. */
export function replyFor(data: MoneyData, month = MONTH, today = TODAY): MoneyReply {
  return {
    overview: overviewOf(data, month, today),
    layout: [...DEFAULT_LAYOUT],
    usual: usualSpending(data, month, today),
    invested: [],
  };
}

/** A month's figures as the page holds them: with the day they were asked for. */
export const shownFor = (data: MoneyData, month = MONTH, today = TODAY): Shown => ({
  ...overviewOf(data, month, today),
  today,
});

export const fullReply = (month = MONTH): MoneyReply => replyFor(DATA, month);

/** The first days with quail: one account without a balance, one purchase, nothing before it. */
export const FIRST: MoneyData = {
  currency: 'GBP',
  accounts: [{ id: 1, name: 'Everyday checking', kind: 'checking' }],
  balances: [],
  transactions: rows([['2026-12-19', -1240, 'Noodle Bar', 'Eating out']]),
  budgets: [],
};

export const firstReply = (month = MONTH): MoneyReply => replyFor(FIRST, month);

export const emptyReply = (): MoneyReply => ({
  overview: null,
  layout: [...DEFAULT_LAYOUT],
  usual: [],
  invested: [],
});
