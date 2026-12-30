import { isDeepStrictEqual } from 'node:util';
import { localDay } from './dates';
import { backUpMoney, getMoneyDb, inMoneyTransaction } from './db';
import type { MoneyData } from './figures';
import { MoneyRefusal } from './refusal';
import {
  type Account,
  type AccountKind,
  type Budget,
  balanceNeeded,
  DEFAULT_LAYOUT,
  type FollowedFund,
  type Holding,
  isOwed,
  type Portfolio,
  type Rule,
  type Transaction,
  type TypedHolding,
  type WidgetPlace,
} from './types';

/** Reads and writes of the money records. Callers check what a person or a page sent before it gets here. */

type Value = string | number | null;

const all = <T>(sql: string, ...values: Value[]) =>
  getMoneyDb()
    .prepare(sql)
    .all(...values) as T[];
const get = <T>(sql: string, ...values: Value[]) =>
  getMoneyDb()
    .prepare(sql)
    .get(...values) as T | undefined;
const run = (sql: string, ...values: Value[]) =>
  getMoneyDb()
    .prepare(sql)
    .run(...values);
/** Whether the statement changed a row. */
const changed = (sql: string, ...values: Value[]) => run(sql, ...values).changes > 0;

/** Every account, oldest first, each with its latest balance. */
export function listAccounts(): Account[] {
  type Row = { id: number; name: string; kind: AccountKind; cents: number | null; day: string | null };
  return all<Row>(
    `SELECT a.id, a.name, a.kind, b.cents, b.day FROM accounts a
     LEFT JOIN balances b ON b.account_id = a.id
       AND b.day = (SELECT max(day) FROM balances WHERE account_id = a.id)
     ORDER BY a.id`,
  ).map(({ id, name, kind, cents, day }) => ({
    id,
    name,
    kind,
    ...(cents !== null && day !== null && { balance: { cents, on: day } }),
  }));
}

/** An account as it is typed, with its balance on a day when that was typed too. */
interface TypedAccount {
  /** Absent for a new one. */
  id?: number;
  name: string;
  kind: AccountKind;
  balance?: { cents: number; on: string };
  /** The one currency of all accounts, when it is chosen with the first of them. */
  currency?: string;
}

/** An account as it was saved. */
type SavedAccount = Pick<Account, 'id' | 'name' | 'kind'> & {
  /** Its kind changed sides, and its imported transactions still have the sign that the old kind gave them. */
  signsKept?: true;
};

/**
 * Adds an account, or changes the one with `id`, with the balance if there is one: all of it or nothing. A kind on the
 * other side, of what you own or of what you owe, makes the balances typed so far count the wrong way. So they go, after
 * a backup, and one that has a balance needs a new one. How its files were read goes too (forgetMappings).
 *
 * The backup can't be made inside the transaction, so another quail can write in between. What was looked at before is
 * looked at again there, since a balance typed in that moment would go and be in no backup.
 */
export function saveAccount({ id, name, kind, balance, currency }: TypedAccount): SavedAccount {
  const look = () => {
    const changesSides = id !== undefined && changesSide(id, kind, balance !== undefined);
    return { changesSides, lost: changesSides ? listBalances().filter((b) => b.accountId === id) : [] };
  };
  const seen = look();
  const { changesSides, lost } = seen;
  if (lost.length > 0) backUpMoney();
  return inMoneyTransaction(() => {
    if (!isStill(seen, look))
      throw new MoneyRefusal(
        `${name} was changed in another window or terminal just now, so nothing was saved. Try again.`,
      );
    if (currency !== undefined) setCurrency(currency);
    const saved = id ?? addAccount(name, kind);
    if (changesSides) {
      removeTypedBalances(saved);
      forgetMappings(saved);
    }
    if (id !== undefined) run('UPDATE accounts SET name = ?, kind = ? WHERE id = ?', name, kind, id);
    if (balance) setBalance(saved, balance.cents, balance.on);
    return { id: saved, name, kind, ...(changesSides && hasImported(saved) && { signsKept: true }) };
  });
}

/** Whether `look` finds what was `seen` before. A refusal is another answer too: trying again gives its sentence. */
function isStill<T>(seen: T, look: () => T): boolean {
  try {
    return isDeepStrictEqual(look(), seen);
  } catch (e) {
    if (e instanceof MoneyRefusal) return false;
    throw e;
  }
}

const addAccount = (name: string, kind: AccountKind): number =>
  Number(run('INSERT INTO accounts(name, kind) VALUES (?, ?)', name, kind).lastInsertRowid);

const hasBalance = (accountId: number) => get('SELECT 1 FROM balances WHERE account_id = ?', accountId) !== undefined;

const hasImported = (accountId: number) =>
  get(
    'SELECT 1 FROM transactions t JOIN sightings s ON s.transaction_id = t.id WHERE t.account_id = ? LIMIT 1',
    accountId,
  ) !== undefined;

/** Whether the change moves an account between owned and owed. Throws a sentence for one that can't be made. */
function changesSide(id: number, kind: AccountKind, hasNewBalance: boolean): boolean {
  const old = get<{ name: string; kind: AccountKind }>('SELECT name, kind FROM accounts WHERE id = ?', id);
  if (!old) throw new MoneyRefusal('That account is no longer there.');
  // The page shows holdings under an investment account only, so on another they would count and couldn't be changed.
  if (kind !== 'investment' && get('SELECT 1 FROM holdings WHERE account_id = ?', id))
    throw new MoneyRefusal(`Remove the holdings of ${old.name} under Investments first, then change its kind.`);
  if (isOwed(old.kind) === isOwed(kind)) return false;
  if (!hasNewBalance && hasBalance(id)) throw new MoneyRefusal(balanceNeeded(kind));
  return true;
}

/**
 * Forgets how the account's files were read. For an account you own money out surely has a minus, but a card's file can
 * write it either way, so an answer that was sure for the one kind is a question for the other.
 */
function forgetMappings(accountId: number): void {
  run('UPDATE imports SET header = NULL, mapping = NULL WHERE account_id = ?', accountId);
}

/**
 * Leaves the account's balances as if only its imports had happened, in their order: a day has the balance of the
 * latest import that gave one, and undoing that import goes back to the one before it, never to a typed one.
 */
function removeTypedBalances(accountId: number): void {
  run(
    `UPDATE imports SET replaced_cents = (
       SELECT earlier.balance_cents FROM imports AS earlier
       WHERE earlier.account_id = imports.account_id AND earlier.balance_day = imports.balance_day
         AND earlier.id < imports.id
       ORDER BY earlier.id DESC LIMIT 1)
     WHERE account_id = ? AND balance_day IS NOT NULL`,
    accountId,
  );
  run('DELETE FROM balances WHERE account_id = ?', accountId);
  run(
    `INSERT INTO balances(account_id, day, cents)
     SELECT account_id, balance_day, balance_cents FROM imports WHERE id IN (
       SELECT max(id) FROM imports WHERE account_id = ? AND balance_day IS NOT NULL GROUP BY balance_day)`,
    accountId,
  );
}

/** Removes the account with its balances, transactions and holdings, after a backup. Whether there was one. */
export function removeAccount(id: number): boolean {
  if (!get('SELECT 1 FROM accounts WHERE id = ?', id)) return false;
  backUpMoney();
  return changed('DELETE FROM accounts WHERE id = ?', id);
}

/** One balance is kept for each account and day; a second one that day replaces the first. */
export function setBalance(accountId: number, cents: number, on: string): void {
  run(
    `INSERT INTO balances(account_id, day, cents) VALUES (?, ?, ?)
     ON CONFLICT(account_id, day) DO UPDATE SET cents = excluded.cents`,
    accountId,
    on,
    cents,
  );
}

/** Every known balance, oldest first, for net worth over time. */
export function listBalances(): { accountId: number; cents: number; on: string }[] {
  return all<{ accountId: number; cents: number; on: string }>(
    'SELECT account_id AS accountId, cents, day AS "on" FROM balances ORDER BY day, account_id',
  ).map((row) => ({ ...row }));
}

export interface TransactionFilter {
  /** Words to find in the description, merchant or note, ignoring case. */
  q?: string;
  accountId?: number;
  /** Null for those without one. Transfers are left out either way, as the Overview leaves them out of its sums. */
  category?: string | null;
  /** The first and last day to include. */
  from?: string;
  to?: string;
  /** Below zero for no limit. */
  limit: number;
  /** The last row of the page before: only rows that come after it are returned. */
  before?: { on: string; id: number };
}

interface TransactionRow {
  id: number;
  account_id: number;
  day: string;
  cents: number;
  description: string;
  merchant: string;
  category: string | null;
  suggested: number;
  note: string | null;
  transfer_id: number | null;
}

const toTransaction = (row: TransactionRow): Transaction => ({
  id: row.id,
  accountId: row.account_id,
  on: row.day,
  cents: row.cents,
  description: row.description,
  merchant: row.merchant,
  ...(row.category !== null && { category: row.category }),
  suggested: row.suggested === 1,
  ...(row.note !== null && { note: row.note }),
  ...(row.transfer_id !== null && { transferId: row.transfer_id }),
});

/** What a filter asks of a row, as SQL and the values it binds. */
function conditionsOf(filter: Omit<TransactionFilter, 'limit'>): { sql: string; values: Value[] } {
  const wheres: string[] = [];
  const values: Value[] = [];
  const where = (sql: string, ...bound: Value[]) => {
    wheres.push(sql);
    values.push(...bound);
  };
  const { q, accountId, category, from, to, before } = filter;
  if (q) {
    const sought = q.toLowerCase();
    where('(instr(fold(description), ?) OR instr(fold(merchant), ?) OR instr(fold(note), ?))', sought, sought, sought);
  }
  if (accountId !== undefined) where('account_id = ?', accountId);
  if (category === null) where('category IS NULL AND transfer_id IS NULL');
  else if (category !== undefined) where('category = ? AND transfer_id IS NULL', category);
  if (from !== undefined) where('day >= ?', from);
  if (to !== undefined) where('day <= ?', to);
  if (before) where('(day, id) < (?, ?)', before.on, before.id);
  return { sql: wheres.length ? `WHERE ${wheres.join(' AND ')}` : '', values };
}

/** Newest first; rows of one day are newest-added first, so the order is the same on every page. */
export function listTransactions({ limit, ...filter }: TransactionFilter): Transaction[] {
  const { sql, values } = conditionsOf(filter);
  return all<TransactionRow>(
    `SELECT * FROM transactions ${sql} ORDER BY day DESC, id DESC LIMIT ?`,
    ...values,
    limit,
  ).map(toTransaction);
}

/** How many transactions the filter finds, on every page together. */
export function countTransactions(filter: Omit<TransactionFilter, 'limit' | 'before'>): number {
  const { sql, values } = conditionsOf(filter);
  return get<{ count: number }>(`SELECT count(*) AS count FROM transactions ${sql}`, ...values)!.count;
}

/** An account by name, and the first and last day it has transactions of; no days when it has none. */
export interface RecordedDays {
  name: string;
  days?: { from: string; to: string };
}

/**
 * The days each account has transactions of, oldest account first: outside them nothing is known, which is not zero.
 */
export function recordedDays(): RecordedDays[] {
  return all<{ name: string; first: string | null; last: string | null }>(
    `SELECT a.name, min(t.day) AS first, max(t.day) AS last FROM accounts a
     LEFT JOIN transactions t ON t.account_id = a.id
     GROUP BY a.id ORDER BY a.id`,
  ).map(({ name, first, last }) => ({
    name,
    ...(first !== null && last !== null && { days: { from: first, to: last } }),
  }));
}

/**
 * Sets the category, the note or both on the rows `ids`; null clears one. A category set here is yours, so it is no
 * longer a suggestion, also when it is the one suggested. Returns how many rows changed.
 */
export function editTransactions(ids: number[], change: { category?: string | null; note?: string | null }): number {
  const sets: string[] = [];
  const values: Value[] = [];
  if (change.category !== undefined) {
    sets.push('category = ?', 'suggested = 0');
    values.push(change.category);
  }
  if (change.note !== undefined) {
    sets.push('note = ?');
    values.push(change.note);
  }
  if (!sets.length) return 0;
  const sql = `UPDATE transactions SET ${sets.join(', ')} WHERE id IN (SELECT value FROM json_each(?))`;
  return Number(run(sql, ...values, JSON.stringify(ids)).changes);
}

/**
 * Gives the rows `ids` the category, as editTransactions does, and makes it their merchant's from now on, as saveRule
 * does. They have to be of one merchant. Returns how many of the rows themselves changed.
 */
export function alwaysCategorise(ids: number[], change: { category: string; note?: string | null }): number {
  return inMoneyTransaction(() => {
    const merchants = all<{ merchant: string }>(
      'SELECT DISTINCT merchant FROM transactions WHERE id IN (SELECT value FROM json_each(?)) LIMIT 2',
      JSON.stringify(ids),
    );
    const [first, another] = merchants;
    if (!first) throw new MoneyRefusal('Those transactions are no longer there.');
    if (another)
      throw new MoneyRefusal(
        'Those transactions are from more than one merchant. Pick those of one, then choose its category for good.',
      );
    const count = editTransactions(ids, change);
    saveRule({ merchant: first.merchant, category: change.category });
    return count;
  });
}

/** Splits the transfer that `id` is one side of, on both sides, and notes it so that no import pairs them again. */
export function unpairTransfer(id: number): boolean {
  return inMoneyTransaction(() => {
    run(
      `INSERT OR IGNORE INTO unpaired_transfers
         (out_account, out_day, out_description, in_account, in_day, in_description, in_cents)
       SELECT o.account_id, o.day, o.description, i.account_id, i.day, i.description, i.cents
       FROM transactions o JOIN transactions i ON i.id = o.transfer_id WHERE o.cents < 0 AND (o.id = ? OR i.id = ?)`,
      id,
      id,
    );
    return changed(
      'UPDATE transactions SET transfer_id = NULL WHERE (id = ? OR transfer_id = ?) AND transfer_id IS NOT NULL',
      id,
      id,
    );
  });
}

/** A pair by what it is, as unpaired_transfers holds it: `o` is the side where money went out, `i` the other. */
const SPLIT_OF = `out_account = o.account_id AND out_day = o.day AND out_description = o.description
  AND in_account = i.account_id AND in_day = i.day AND in_description = i.description AND in_cents = i.cents`;

/**
 * Takes a split back: pairs the two again and forgets the split, so that an import would pair them too. Whether it did.
 * Only two that were split from each other, and that nothing was paired with since, are taken.
 */
export function pairAgain(id: number, otherId: number): boolean {
  return inMoneyTransaction(() => {
    const isSplit = get(
      `SELECT 1 FROM transactions o JOIN transactions i ON i.cents = -o.cents JOIN unpaired_transfers ON ${SPLIT_OF}
       WHERE o.cents < 0 AND o.transfer_id IS NULL AND i.transfer_id IS NULL
         AND ((o.id = ?1 AND i.id = ?2) OR (o.id = ?2 AND i.id = ?1))`,
      id,
      otherId,
    );
    if (!isSplit) return false;
    run('UPDATE transactions SET transfer_id = CASE id WHEN ?1 THEN ?2 ELSE ?1 END WHERE id IN (?1, ?2)', id, otherId);
    // Another pair can be just like this one, and it stays split.
    run(
      `DELETE FROM unpaired_transfers WHERE EXISTS (
         SELECT 1 FROM transactions o JOIN transactions i ON i.id = o.transfer_id
         WHERE o.cents < 0 AND o.id IN (?1, ?2) AND ${SPLIT_OF})
       AND NOT EXISTS (
         SELECT 1 FROM transactions o JOIN transactions i ON i.cents = -o.cents
         WHERE o.cents < 0 AND o.transfer_id IS NULL AND i.transfer_id IS NULL AND ${SPLIT_OF})`,
      id,
      otherId,
    );
    return true;
  });
}

/** Every rule, by merchant. */
export function listRules(): Rule[] {
  return all<Rule>('SELECT id, merchant, category FROM rules ORDER BY merchant').map((row) => ({ ...row }));
}

/**
 * Makes `category` the merchant's (one rule a merchant), and gives it to that merchant's rows that have no category or
 * only a suggested one. A category you chose stays.
 */
export function saveRule({ merchant, category }: { merchant: string; category: string }): Rule {
  return inMoneyTransaction(() => {
    const { id } = get<{ id: number }>(
      `INSERT INTO rules(merchant, category) VALUES (?, ?)
       ON CONFLICT(merchant) DO UPDATE SET category = excluded.category RETURNING id`,
      merchant,
      category,
    )!;
    run(
      `UPDATE transactions SET category = ?, suggested = 0
       WHERE merchant = ? AND (category IS NULL OR suggested = 1)`,
      category,
      merchant,
    );
    return { id, merchant, category };
  });
}

/** Removes the rule; the rows it categorised keep their category. Whether there was one. */
export function removeRule(id: number): boolean {
  return changed('DELETE FROM rules WHERE id = ?', id);
}

/** Gives the rows without a category the one of their merchant's rule. */
export function applyRules(): void {
  run(
    `UPDATE transactions SET suggested = 0, category = (SELECT category FROM rules WHERE merchant = transactions.merchant)
     WHERE category IS NULL AND merchant IN (SELECT merchant FROM rules)`,
  );
}

/** A merchant's transactions in one direction. */
export interface MerchantMoves {
  merchant: string;
  isOut: boolean;
}

/** Whose transactions have no category, transfers aside, latest first. */
export function uncategorisedMerchants(): MerchantMoves[] {
  return all<{ merchant: string; out: number }>(
    `SELECT merchant, cents < 0 AS out FROM transactions WHERE category IS NULL AND transfer_id IS NULL
     GROUP BY merchant, out ORDER BY max(day) DESC, merchant, out DESC`,
  ).map(({ merchant, out }) => ({ merchant, isOut: out === 1 }));
}

/**
 * Gives the category as a suggestion to those of the transactions that still have none. Returns how many. Money in on an
 * account you owe on is a payment of the card or a refund. It is never suggested to be income, nor Other, which would
 * lower spending by a payment. A refund's shop has a category of its own.
 */
export function suggestCategory({ merchant, isOut }: MerchantMoves, category: string): number {
  const owedIds = listAccounts().flatMap(({ id, kind }) => (isOwed(kind) ? [id] : []));
  const { changes } = run(
    `UPDATE transactions SET category = ?1, suggested = 1
     WHERE merchant = ?2 AND (cents < 0) = ?3 AND category IS NULL AND transfer_id IS NULL
       AND NOT (?1 IN ('Income', 'Other') AND cents > 0 AND account_id IN (SELECT value FROM json_each(?4)))`,
    category,
    merchant,
    Number(isOut),
    JSON.stringify(owedIds),
  );
  return Number(changes);
}

/** The monthly limits, by category. */
export function listBudgets(): Budget[] {
  return all<Budget>('SELECT category, cents FROM budgets ORDER BY category').map((row) => ({ ...row }));
}

/** Sets the monthly limit of a category; null removes it. */
export function setBudget(category: string, cents: number | null): void {
  if (cents === null) run('DELETE FROM budgets WHERE category = ?', category);
  else
    run(
      `INSERT INTO budgets(category, cents) VALUES (?, ?)
       ON CONFLICT(category) DO UPDATE SET cents = excluded.cents`,
      category,
      cents,
    );
}

/** Every holding, oldest first. */
export function listHoldings(): Holding[] {
  type Row = { id: number; accountId: number; symbol: string; units: string; costCents: number };
  const funds = new Map(
    all<FollowedFund & { id: number }>(
      `SELECT holding_id AS id, name, balance_cents AS balanceCents, day AS "on", fee, followed_fee AS followedFee
       FROM followed_funds`,
    ).map(({ id, ...fund }) => [id, fund]),
  );
  return all<Row>(
    'SELECT id, account_id AS accountId, symbol, units, cost_cents AS costCents FROM holdings ORDER BY id',
  ).map(({ units, ...row }) => {
    const fund = funds.get(row.id);
    return fund ? { ...row, fund } : { ...row, units };
  });
}

/** Makes the holding a fund without a ticker, or one that has a ticker when there is no `fund`. */
function saveFund(holdingId: number, fund: FollowedFund | undefined): void {
  run('DELETE FROM followed_funds WHERE holding_id = ?', holdingId);
  if (!fund) return;
  const { name, balanceCents, on, fee, followedFee } = fund;
  run(
    'INSERT INTO followed_funds(holding_id, name, balance_cents, day, fee, followed_fee) VALUES (?, ?, ?, ?, ?, ?)',
    holdingId,
    name,
    balanceCents,
    on,
    fee,
    followedFee,
  );
}

/**
 * Adds a holding, or changes the one with `id`. When that moves the last one out of an account, the account's values
 * end today; one added to an account whose values ended today lets them go on.
 */
export function saveHolding(holding: TypedHolding): Holding {
  const { id, accountId, symbol, units = '', costCents, fund } = holding;
  const values = [accountId, symbol, units, costCents];
  return inMoneyTransaction(() => {
    run(
      'DELETE FROM investment_values WHERE account_id = ? AND day = ? AND cents IS NULL',
      accountId,
      localDay(Date.now()),
    );
    if (id === undefined) {
      const added = run('INSERT INTO holdings(account_id, symbol, units, cost_cents) VALUES (?, ?, ?, ?)', ...values);
      const newId = Number(added.lastInsertRowid);
      saveFund(newId, fund);
      return { ...holding, id: newId };
    }
    const before = get<{ accountId: number }>('SELECT account_id AS accountId FROM holdings WHERE id = ?', id);
    if (!before) throw new MoneyRefusal('That holding is no longer there.');
    run('UPDATE holdings SET account_id = ?, symbol = ?, units = ?, cost_cents = ? WHERE id = ?', ...values, id);
    saveFund(id, fund);
    endValues(before.accountId);
    return { ...holding, id };
  });
}

/** Removes the holding; when it was its account's last, the account's values end today. Whether there was one. */
export function removeHolding(id: number): boolean {
  return inMoneyTransaction(() => {
    const removed = get<{ accountId: number }>(
      'DELETE FROM holdings WHERE id = ? RETURNING account_id AS accountId',
      id,
    );
    if (removed) endValues(removed.accountId);
    return removed !== undefined;
  });
}

/**
 * Marks today as the day the account's holdings were gone, if they are. Values that only began today are deleted
 * without a mark: the holding was a slip.
 */
function endValues(accountId: number): void {
  if (get('SELECT 1 FROM holdings WHERE account_id = ?', accountId)) return;
  const today = localDay(Date.now());
  run('DELETE FROM investment_values WHERE account_id = ? AND day >= ?', accountId, today);
  // Not the cents themselves: one too large to read must not stop a removal.
  const last = get<{ isMark: number }>(
    'SELECT cents IS NULL AS isMark FROM investment_values WHERE account_id = ? ORDER BY day DESC LIMIT 1',
    accountId,
  );
  if (last?.isMark === 0) saveInvestmentValue(accountId, today, null);
}

/** What the account's holdings are worth on a day, in place of what was stored for it; null: they are gone. */
export function saveInvestmentValue(accountId: number, on: string, cents: number | null): void {
  run(
    `INSERT INTO investment_values(account_id, day, cents) VALUES (?, ?, ?)
     ON CONFLICT(account_id, day) DO UPDATE SET cents = excluded.cents`,
    accountId,
    on,
    cents,
  );
}

/** What each account's holdings were worth by day, oldest first; null on the day they were gone. */
export function listInvestmentValues(): { accountId: number; on: string; cents: number | null }[] {
  return all<{ accountId: number; on: string; cents: number | null }>(
    'SELECT account_id AS accountId, day AS "on", cents FROM investment_values ORDER BY day, account_id',
  ).map((row) => ({ ...row }));
}

/** A symbol's last known price. */
export interface Price {
  name: string;
  currency: string;
  /** In whole units of the currency: pounds, not pence. */
  price: number;
  /** When it was fetched, in ms. */
  at: number;
}

export function getPrice(symbol: string): Price | undefined {
  const row = get<Price>('SELECT name, currency, price, fetched AS at FROM prices WHERE symbol = ?', symbol);
  return row && { ...row };
}

export function savePrice(symbol: string, { name, currency, price, at }: Price): void {
  run(
    'INSERT OR REPLACE INTO prices(symbol, name, currency, price, fetched) VALUES (?, ?, ?, ?, ?)',
    symbol,
    name,
    currency,
    price,
    at,
  );
}

/** What a symbol made of its money since the end of a day, as last known. */
export interface StoredReturn {
  name: string;
  currency: string;
  /** What one became, with dividends: 1.02 is a gain of 2%. */
  growth: number;
  /** The day of the last close in it. */
  until: string;
  /** When it was fetched, in ms. */
  at: number;
}

export function getReturn(symbol: string, since: string): StoredReturn | undefined {
  const row = get<StoredReturn>(
    'SELECT name, currency, growth, until, fetched AS at FROM returns WHERE symbol = ? AND since = ?',
    symbol,
    since,
  );
  return row && { ...row };
}

export function saveReturn(symbol: string, since: string, { name, currency, growth, until, at }: StoredReturn): void {
  run(
    'INSERT OR REPLACE INTO returns(symbol, since, name, currency, growth, until, fetched) VALUES (?, ?, ?, ?, ?, ?, ?)',
    symbol,
    since,
    name,
    currency,
    growth,
    until,
    at,
  );
}

const setting = (key: string) => get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value;

const saveSetting = (key: string, value: string) =>
  run(
    'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    value,
  );

const WIDTHS: readonly unknown[] = [1, 2, 4] satisfies WidgetPlace['columns'][];

/**
 * The widgets of `saved` that the page can draw: a widget quail doesn't know or has already is dropped, and an unknown
 * width becomes the widget's first one. An empty list is a page with every widget removed.
 */
function drawable(saved: unknown[]): WidgetPlace[] {
  const places = new Map<string, WidgetPlace>();
  for (const entry of saved) {
    const { id, columns } = (entry ?? {}) as { id?: unknown; columns?: unknown };
    const known = DEFAULT_LAYOUT.find((w) => w.id === id);
    if (!known || places.has(known.id)) continue;
    places.set(known.id, {
      id: known.id,
      columns: WIDTHS.includes(columns) ? (columns as WidgetPlace['columns']) : known.columns,
    });
  }
  return [...places.values()];
}

/** The saved layout, or the first one when none is saved or it can't be read. */
export function getLayout(): WidgetPlace[] {
  try {
    const saved: unknown = JSON.parse(setting('layout') ?? 'null');
    if (Array.isArray(saved)) return drawable(saved);
  } catch {}
  return DEFAULT_LAYOUT.map((w) => ({ ...w }));
}

/** Saves the layout and returns it as getLayout will. */
export function setLayout(layout: WidgetPlace[]): WidgetPlace[] {
  saveSetting('layout', JSON.stringify(drawable(layout)));
  return getLayout();
}

/** The currency of every amount; undefined until one is chosen. */
export function getCurrency(): string | undefined {
  return setting('currency');
}

/** Refused once there is an account: the amounts on record would silently change their meaning. */
export function setCurrency(currency: string): void {
  inMoneyTransaction(() => {
    if (currency === getCurrency()) return;
    if (get('SELECT 1 FROM accounts LIMIT 1'))
      throw new MoneyRefusal(
        "The currency can't change once you have an account. To choose another, remove your accounts first.",
      );
    saveSetting('currency', currency);
  });
}

/** All that the figures are worked out from; undefined without an account. */
export function moneyData(investments?: Portfolio): MoneyData | undefined {
  const accounts = listAccounts();
  if (!accounts.length) return undefined;
  const currency = getCurrency();
  // The engine adds no account without one.
  if (!currency) throw new Error('There are accounts without a currency.');
  return {
    currency,
    accounts,
    balances: listBalances(),
    transactions: listTransactions({ limit: -1 }),
    budgets: listBudgets(),
    ...(investments && { investments }),
    investmentValues: listInvestmentValues(),
  };
}
