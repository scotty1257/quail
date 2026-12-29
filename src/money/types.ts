/**
 * The Money page's records, as quail stores and serves them. This module imports nothing, so the browser page can use
 * it too. Amounts are whole cents and dates are `YYYY-MM-DD` text, so neither a float nor a time zone can move them.
 */

export type AccountKind = 'checking' | 'savings' | 'card' | 'cash' | 'loan' | 'property' | 'investment';

export interface Account {
  id: number;
  name: string;
  kind: AccountKind;
  /** The latest known balance, and the day it was known; absent until there is one. */
  balance?: { cents: number; on: string };
}

export interface Transaction {
  id: number;
  accountId: number;
  on: string;
  /** Negative: money out. */
  cents: number;
  description: string;
  merchant: string;
  category?: string;
  /** The category is the model's guess, which you have not accepted or changed. */
  suggested: boolean;
  note?: string;
  /** The transaction on the other side of a move between your own accounts. */
  transferId?: number;
}

export interface Rule {
  id: number;
  merchant: string;
  category: string;
}

export interface Budget {
  category: string;
  /** The limit for one month. */
  cents: number;
}

export interface Holding {
  id: number;
  accountId: number;
  symbol: string;
  /** Text, so that up to 8 decimals are kept exactly. */
  units: string;
  costCents: number;
}

export interface Portfolio {
  cents: number;
  costCents: number;
  /** When the prices were fetched. */
  asOf: number;
  holdings: (Holding & { name: string; price?: number; cents?: number; stale?: true })[];
}

export type WidgetId =
  | 'networth'
  | 'in'
  | 'out'
  | 'left'
  | 'rate'
  | 'cashflow'
  | 'pace'
  | 'categories'
  | 'budgets'
  | 'upcoming'
  | 'calendar'
  | 'merchants'
  | 'unusual'
  | 'accounts'
  | 'investments';

export interface WidgetPlace {
  id: WidgetId;
  columns: 1 | 2 | 4;
}

export const CATEGORIES: readonly string[] = [
  'Groceries',
  'Eating out',
  'Housing',
  'Utilities',
  'Transport',
  'Health',
  'Shopping',
  'Entertainment',
  'Travel',
  'Subscriptions',
  'Insurance',
  'Fees',
  'Gifts',
  'Education',
  'Income',
  'Other',
];

/** The widgets as the page first shows them, in the order of the design's table. */
export const DEFAULT_LAYOUT: readonly WidgetPlace[] = [
  { id: 'networth', columns: 4 },
  { id: 'in', columns: 1 },
  { id: 'out', columns: 1 },
  { id: 'left', columns: 1 },
  { id: 'rate', columns: 1 },
  { id: 'cashflow', columns: 2 },
  { id: 'pace', columns: 2 },
  { id: 'categories', columns: 2 },
  { id: 'budgets', columns: 2 },
  { id: 'upcoming', columns: 2 },
  { id: 'calendar', columns: 2 },
  { id: 'merchants', columns: 2 },
  { id: 'unusual', columns: 2 },
  { id: 'accounts', columns: 2 },
  { id: 'investments', columns: 2 },
];
