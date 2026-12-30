/**
 * The Money page's records, as quail stores and serves them. This module imports nothing, so the browser page can use
 * it too. Amounts are whole cents and dates are `YYYY-MM-DD` text, so neither a float nor a time zone can move them.
 */

/**
 * The most any one amount may be, either side of zero. SQLite can hold more than a number can, and won't read it back.
 */
export const MAX_CENTS = 1_000_000_000_000;

/** The first day a balance can be of: net worth has a value for each day or month since. */
export const FIRST_BALANCE_DAY = '1970-01-01';

/**
 * How many characters a text from a statement keeps. A bank's are far shorter, and a page of them has to fit a reply.
 */
export const STATEMENT_TEXT_CHARS = 500;

export type AccountKind = 'checking' | 'savings' | 'card' | 'cash' | 'loan' | 'property' | 'investment';

/** The kinds of account whose balance is money you owe, which counts below zero. */
export const isOwed = (kind: AccountKind): boolean => kind === 'card' || kind === 'loan';

/** Why an account whose kind changes between owned and owed can't be saved without its balance. */
export const balanceNeeded = (kind: AccountKind): string =>
  `Type ${isOwed(kind) ? 'what you owe' : 'the balance'}, since it counts the other way now.`;

/** Why a statement can't be imported whose transactions the account has already with the opposite sign. */
export const READ_THE_OTHER_WAY =
  'This looks like a statement that the account has already, read the other way round: what was money out is money in. Importing it would count it twice. If it is read right this time, undo the earlier import first, under Imports in Transactions.';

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

/** A fund without a ticker, like one of a workplace plan. Its value is worked out from a public fund that it follows. */
export interface FollowedFund {
  name: string;
  balanceCents: number;
  /** The day the balance is from, at its end. */
  on: string;
  /** Yearly fees in percent, as text so they stay as typed: its own, and that of what it follows. */
  fee: string;
  followedFee: string;
}

/** A holding as it is typed: so many units of what has a ticker, or a fund that follows it. */
export type TypedHolding = {
  /** Absent for a new one. */
  id?: number;
  accountId: number;
  /** Of what is held, or of what the fund follows. */
  symbol: string;
  costCents: number;
} & (
  | {
      /** Text, so that up to 8 decimals are kept exactly. */
      units: string;
      fund?: undefined;
    }
  | { units?: undefined; fund: FollowedFund }
);

export type Holding = TypedHolding & { id: number };

export interface Portfolio {
  cents: number;
  costCents: number;
  /** When the oldest price in it was fetched; absent when no holding has one. */
  asOf?: number;
  /** One that follows a fund has no `price`, and its `cents` are an estimate. */
  holdings: (Holding & { name: string; price?: number; cents?: number; stale?: true })[];
}

/** One transaction as a statement gives it. */
export interface StatementRow {
  on: string;
  /** Negative: money out. */
  cents: number;
  description: string;
  /** The bank's own id for it (FITID), which OFX files have. */
  bankId?: string;
}

/** How the columns of a CSV file are read. Columns count from 0. */
export interface CsvMapping {
  date: number;
  /** Joined with spaces when there are several. */
  description: number[];
  dateOrder: 'ymd' | 'dmy' | 'mdy';
  decimal: '.' | ',';
  /** `flip`: the file writes money out as positive, as many card statements do. */
  amount: { column: number; flip: boolean } | { debit: number; credit: number };
}

/** A line of a statement that was left out. `why` never quotes it. */
export interface SkippedLine {
  /** Counted from 1, as an editor shows it. */
  line: number;
  why: string;
}

/** What reading a statement gives: its rows, or a question that only a person can answer. */
export type Read =
  | {
      kind: 'rows';
      rows: StatementRow[];
      skipped: SkippedLine[];
      /** How a CSV file was read. */
      mapping?: CsvMapping;
      /**
       * The lines of a CSV file leave out empty cells at their end. A comma that belongs to a cell can then have moved
       * an amount without a sign of it, so the owner has to check the amounts. Also set when a transaction was skipped
       * for having more cells than the header: the same may have happened to others.
       */
      uneven?: true;
      /** An OFX file's. A CSV file can name one for each row, and rows in another than the accounts' are skipped. */
      currency?: string;
      balance?: { cents: number; on: string };
    }
  | {
      kind: 'ask';
      about: 'dateOrder' | 'columns';
      /** Empty when the file has no header line. */
      header: string[];
      /** The first lines below the header, then any further down that its answers read differently. */
      sample: string[][];
      guess: Partial<CsvMapping>;
      /**
       * Whether money out has a minus is open too: `flip` in the guess is none, and only a person's answer settles it.
       */
      sign?: true;
    };

/** What importing a statement would do. */
export interface Preview {
  /** How many rows are new, and how many the account has already. */
  fresh: number;
  known: number;
  skipped: SkippedLine[];
  /** The first rows. */
  sample: StatementRow[];
  /** The account has them already with the opposite sign, so it can't be imported (READ_THE_OTHER_WAY). */
  reversed?: true;
  /** The amounts have to be checked, as in Read. */
  uneven?: true;
  read: Read;
}

/** An import that can still be undone. */
export interface ImportRecord {
  id: number;
  accountId: number;
  /** When it was made. */
  at: number;
  /** How many transactions it brought that no earlier import had. */
  added: number;
  /** How many go when it is undone now: those that no other import had. */
  removes: number;
  /** The day of the balance that undoing it takes back, when it does. */
  balanceOn?: string;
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
