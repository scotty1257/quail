import { chmodSync, existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backUpMoney, closeMoneyDb, getMoneyDb, hasMoney } from '../src/money/db';
import { overviewOf } from '../src/money/figures';
import { applyImport } from '../src/money/import';
import {
  alwaysCategorise,
  countTransactions,
  editTransactions,
  getCurrency,
  getLayout,
  listAccounts,
  listBalances,
  listBudgets,
  listHoldings,
  listRules,
  listTransactions,
  moneyData,
  pairAgain,
  removeAccount,
  removeHolding,
  removeRule,
  saveAccount,
  saveHolding,
  saveRule,
  setBalance,
  setBudget,
  setCurrency,
  setLayout,
  unpairTransfer,
} from '../src/money/records';
import { DEFAULT_LAYOUT, type WidgetPlace } from '../src/money/types';
import { moneyBackupsDir, moneyDbPath } from '../src/paths';

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'quail-money-'));
  vi.stubEnv('QUAIL_MONEY_DB', join(folder, 'money.db'));
});
afterEach(() => {
  closeMoneyDb();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** A row as an import will write it; the tests have no other way to make one yet. */
function addRow(accountId: number, on: string, over: { merchant?: string; category?: string; suggested?: boolean }) {
  const { merchant = 'Lidl', category = null, suggested = false } = over;
  const added = getMoneyDb()
    .prepare(
      `INSERT INTO transactions(account_id, day, cents, description, merchant, category, suggested)
       VALUES (?, ?, -500, ?, ?, ?, ?)`,
    )
    .run(accountId, on, `CARD ${merchant.toUpperCase()}`, merchant, category, Number(suggested));
  return Number(added.lastInsertRowid);
}

const account = (name = 'Current') => saveAccount({ name, kind: 'checking' });
const ids = (rows: { id: number }[]) => rows.map((r) => r.id);
const all = () => listTransactions({ limit: 100 });
const byId = (id: number) => all().find((t) => t.id === id)!;

describe('the money file', () => {
  it('is money.db in the data folder unless QUAIL_MONEY_DB names another', () => {
    expect(moneyDbPath()).toBe(join(folder, 'money.db'));
    vi.stubEnv('QUAIL_MONEY_DB', undefined);
    vi.stubEnv('QUAIL_DATA_DIR', folder);
    expect(moneyDbPath()).toBe(join(folder, 'money.db'));
  });

  it('is not made by asking whether there is money', () => {
    expect(hasMoney()).toBe(false);
    expect(readdirSync(folder)).toEqual([]);
  });

  it('has money once there is an account', () => {
    listAccounts();
    expect(hasMoney()).toBe(false);
    account();
    expect(hasMoney()).toBe(true);
  });

  it('can be read by its owner alone', () => {
    account();
    for (const name of ['money.db', 'money.db-wal', 'money.db-shm'])
      expect(statSync(join(folder, name)).mode & 0o777, name).toBe(0o600);
  });

  it('is made readable by its owner alone again, when it was restored otherwise', () => {
    writeFileSync(moneyDbPath(), '');
    chmodSync(moneyDbPath(), 0o644);
    account();
    for (const name of ['money.db', 'money.db-wal', 'money.db-shm'])
      expect(statSync(join(folder, name)).mode & 0o777, name).toBe(0o600);
  });

  it('follows a changed path', () => {
    account();
    vi.stubEnv('QUAIL_MONEY_DB', join(folder, 'other', 'money.db'));
    expect(listAccounts()).toEqual([]);
    expect(existsSync(moneyDbPath())).toBe(true);
  });

  it('keeps the newest five backups, each readable by its owner alone', () => {
    const backups = join(dirname(moneyDbPath()), 'money-backups');
    const names = () => readdirSync(backups).sort();
    account();
    for (let i = 0; i < 5; i++) backUpMoney();
    const first = names();
    expect(first).toHaveLength(5);
    backUpMoney();
    expect(names()).toHaveLength(5);
    expect(names().slice(0, 4)).toEqual(first.slice(1));
    expect(statSync(backups).mode & 0o777).toBe(0o700);
    for (const name of names()) expect(statSync(join(backups, name)).mode & 0o777).toBe(0o600);
    vi.stubEnv('QUAIL_MONEY_DB', join(backups, names()[4]));
    expect(listAccounts().map((a) => a.name)).toEqual(['Current']);
  });

  it('keeps the copy just made as the newest when the clock was set back', () => {
    const backups = join(dirname(moneyDbPath()), 'money-backups');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-05-01T10:00:00Z') });
    account();
    for (let i = 0; i < 5; i++) backUpMoney();
    const before = readdirSync(backups).sort();
    writeFileSync(join(backups, 'money-mine.db'), '');
    vi.setSystemTime(new Date('2026-05-01T10:00:00Z'));
    backUpMoney();
    const made = readdirSync(backups).filter((name) => !before.includes(name) && name !== 'money-mine.db');
    expect(made).toHaveLength(1);
    expect(made[0] > before[4]).toBe(true);
    expect(readdirSync(backups).sort()).toEqual([...before.slice(1), made[0], 'money-mine.db'].sort());
  });

  it('has nothing to back up before it exists', () => {
    backUpMoney();
    expect(readdirSync(folder)).toEqual([]);
  });

  it('also keeps the last backup of each of the latest seven days that have one', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    account();
    const day = (n: number) => `2026-05-${String(n).padStart(2, '0')}`;
    // Two on each of nine days, then six on the tenth, as a batch of imports makes them.
    for (let n = 1; n <= 9; n++)
      for (const hour of [10, 15]) {
        vi.setSystemTime(new Date(`${day(n)}T${hour}:00:00`));
        saveAccount({ name: `Day ${n} at ${hour}`, kind: 'cash' });
        backUpMoney();
      }
    for (let minute = 0; minute < 6; minute++) {
      vi.setSystemTime(new Date(`${day(10)}T10:0${minute}:00`));
      backUpMoney();
    }
    const kept = readdirSync(moneyBackupsDir()).sort();
    // Days 4 to 9 have their last one, and the tenth is one of the seven.
    expect(kept).toHaveLength(6 + 5);
    vi.stubEnv('QUAIL_MONEY_DB', join(moneyBackupsDir(), kept[0]!));
    expect(listAccounts().at(-1)?.name).toBe('Day 4 at 15');
  });
});

describe('a change that takes records away', () => {
  const backups = () => (existsSync(moneyBackupsDir()) ? readdirSync(moneyBackupsDir()).sort() : []);
  /** The accounts that the newest backup holds. */
  function inBackup() {
    const db = moneyDbPath();
    vi.stubEnv('QUAIL_MONEY_DB', join(folder, 'money-backups', backups().at(-1)!));
    const held = listAccounts();
    vi.stubEnv('QUAIL_MONEY_DB', db);
    return held;
  }

  it('makes a backup first when an account is removed, and none when it is gone', () => {
    const { id } = account();
    setBalance(id, 5000, '2026-01-05');
    const before = listAccounts();
    expect(removeAccount(id)).toBe(true);
    expect(inBackup()).toEqual(before);
    removeAccount(id);
    expect(backups()).toHaveLength(1);
  });

  it('makes one when a kind changes sides and there are balances, and for no other change', () => {
    const { id } = saveAccount({ name: 'Current', kind: 'checking', currency: 'EUR' });
    saveAccount({ id, name: 'Visa', kind: 'card' });
    setBalance(id, -5, '2026-01-05');
    saveAccount({ id, name: 'Visa', kind: 'loan' });
    expect(() => saveAccount({ id, name: 'Mine', kind: 'cash' })).toThrow('Type the balance');
    expect(backups()).toEqual([]);
    const before = listAccounts();
    saveAccount({ id, name: 'Mine', kind: 'cash', balance: { cents: 5, on: '2026-02-05' } });
    expect(backups()).toHaveLength(1);
    expect(inBackup()).toEqual(before);
    expect(getCurrency()).toBe('EUR');
  });

  describe('and another quail writes between the backup and the change', () => {
    const AGAIN = 'Visa was changed in another window or terminal just now, so nothing was saved. Try again.';
    /** Has another process run `sql` as soon as this one starts its change. */
    const meanwhile = (sql: string) => {
      const exec = vi.spyOn(getMoneyDb(), 'exec').mockImplementationOnce((begin) => {
        const other = new DatabaseSync(moneyDbPath());
        other.exec(sql);
        other.close();
        exec.mockRestore();
        getMoneyDb().exec(begin);
      });
    };
    const kept = () => [listAccounts(), listBalances(), listHoldings()];
    const asCard = { name: 'Visa', kind: 'card', balance: { cents: -1, on: '2026-02-05' } } as const;

    it.each([
      ['a balance of another day', "INSERT INTO balances VALUES (1, '2026-01-09', 700)"],
      ['a balance in place of one', 'UPDATE balances SET cents = 700'],
    ])('keeps %s, which is in no backup', (_, sql) => {
      const { id } = saveAccount({ name: 'Visa', kind: 'checking' });
      setBalance(id, 5000, '2026-01-05');
      meanwhile(sql);
      expect(() => saveAccount({ id, ...asCard })).toThrow(AGAIN);
      expect(listAccounts()[0].kind).toBe('checking');
      expect(listBalances().map((b) => b.cents)).toContain(700);
      saveAccount({ id, ...asCard });
      expect(inBackup()[0].balance?.cents).toBe(700);
    });

    it('keeps the first balance of an account that had none', () => {
      const { id } = saveAccount({ name: 'Visa', kind: 'checking' });
      meanwhile("INSERT INTO balances VALUES (1, '2026-01-09', 700)");
      expect(() => saveAccount({ id, ...asCard })).toThrow(AGAIN);
      expect(listBalances()).toEqual([{ accountId: id, cents: 700, on: '2026-01-09' }]);
    });

    it('does not put a balance on the wrong side when the kind was changed there', () => {
      const { id } = saveAccount({ name: 'Visa', kind: 'checking' });
      setBalance(id, 5000, '2026-01-05');
      meanwhile("UPDATE accounts SET kind = 'card'");
      expect(() => saveAccount({ id, name: 'Visa', kind: 'savings' })).toThrow(AGAIN);
      expect(listAccounts()[0].kind).toBe('card');
    });

    it('keeps the kind of an account that got a holding there, and says what to do the next time', () => {
      const { id } = saveAccount({ name: 'Visa', kind: 'investment' });
      meanwhile("INSERT INTO holdings(account_id, symbol, units, cost_cents) VALUES (1, 'AAPL', '1', 1)");
      const toCard = () => saveAccount({ id, name: 'Visa', kind: 'card' });
      expect(toCard).toThrow(AGAIN);
      expect(toCard).toThrow('Remove the holdings of Visa');
      expect(kept()).toMatchObject([[{ kind: 'investment' }], [], [{ symbol: 'AAPL' }]]);
    });
  });

  it('changes nothing when the copy fails, and names no import', () => {
    const { id } = account();
    setBalance(id, 5000, '2026-01-05');
    writeFileSync(moneyBackupsDir(), '');
    const before = [listAccounts(), listBalances()];
    const why = `Quail could not make a backup in ${moneyBackupsDir()}, so it changed nothing. Check that the folder can be written to and the disk has room, then try again.`;
    expect(() => removeAccount(id)).toThrow(why);
    const asCard = { id, name: 'Visa', kind: 'card', balance: { cents: -1, on: '2026-02-05' } } as const;
    expect(() => saveAccount({ ...asCard, currency: 'EUR' })).toThrow(why);
    expect([listAccounts(), listBalances(), getCurrency()]).toEqual([...before, undefined]);
  });
});

describe('accounts and balances', () => {
  it('are saved, renamed and removed', () => {
    const saved = account();
    expect(listAccounts()).toEqual([{ id: saved.id, name: 'Current', kind: 'checking' }]);
    saveAccount({ id: saved.id, name: 'Joint', kind: 'savings' });
    expect(listAccounts()).toEqual([{ id: saved.id, name: 'Joint', kind: 'savings' }]);
    expect(removeAccount(saved.id)).toBe(true);
    expect(removeAccount(saved.id)).toBe(false);
    expect(listAccounts()).toEqual([]);
  });

  it('are not made by saving one that is gone', () => {
    expect(() => saveAccount({ id: 7, name: 'Gone', kind: 'cash' })).toThrow(/no longer there/);
    expect(listAccounts()).toEqual([]);
  });

  it('hold one balance a day, and show the latest', () => {
    const { id } = account();
    setBalance(id, 100, '2026-03-02');
    setBalance(id, 200, '2026-03-01');
    setBalance(id, 150, '2026-03-02');
    expect(listAccounts()[0].balance).toEqual({ cents: 150, on: '2026-03-02' });
    expect(listBalances()).toEqual([
      { accountId: id, cents: 200, on: '2026-03-01' },
      { accountId: id, cents: 150, on: '2026-03-02' },
    ]);
  });

  it('take their balances, transactions and holdings with them', () => {
    const { id } = account();
    const kept = account('Savings').id;
    setBalance(id, 100, '2026-03-02');
    const gone = addRow(id, '2026-03-02', {});
    const other = addRow(kept, '2026-03-02', {});
    getMoneyDb().prepare('UPDATE transactions SET transfer_id = ? WHERE id = ?').run(gone, other);
    saveHolding({ accountId: id, symbol: 'VOD.L', units: '1.5', costCents: 900 });
    removeAccount(id);
    expect(listBalances()).toEqual([]);
    expect(listHoldings()).toEqual([]);
    expect(ids(all())).toEqual([other]);
    expect(byId(other).transferId).toBeUndefined();
  });
});

describe('an account that turns out to be on the other side, of what you own or of what you owe', () => {
  const owed = { cents: -90000, on: '2026-03-20' };

  it.each([
    ['checking', 'card', 5000, -90000],
    ['loan', 'savings', -5000, 90000],
  ] as const)('loses what was typed for the old kind: %s to %s', (from, to, before, cents) => {
    const { id } = saveAccount({ name: 'Visa', kind: from });
    const other = account('Other').id;
    // One of a later day than the new balance was typed for the old kind too.
    for (const on of ['2026-01-05', '2026-03-20', '2026-03-25']) setBalance(id, before, on);
    setBalance(other, 1, '2026-01-05');
    saveAccount({ id, name: 'Visa', kind: to, balance: { cents, on: '2026-03-20' } });
    expect(listBalances()).toEqual([
      { accountId: other, cents: 1, on: '2026-01-05' },
      { accountId: id, cents, on: '2026-03-20' },
    ]);
  });

  it('has no wrong stretch in net worth before the new balance', () => {
    setCurrency('EUR');
    const { id } = account();
    addRow(id, '2026-03-10', {});
    addRow(id, '2026-03-15', {});
    setBalance(id, 90000, '2026-03-12');
    saveAccount({ id, name: 'Visa', kind: 'card', balance: owed });
    const { netWorth } = overviewOf(moneyData(undefined)!, '2026-03', '2026-03-20');
    expect(netWorth[0]).toEqual({ on: '2026-03-10', cents: -89500 });
    expect(netWorth.every(({ cents }) => cents < 0)).toBe(true);
  });

  it('is refused without a balance, unless it has none', () => {
    const { id } = account();
    saveAccount({ id, name: 'Visa', kind: 'card' });
    setBalance(id, -5, '2026-01-05');
    saveAccount({ id, name: 'Visa', kind: 'loan' });
    expect(() => saveAccount({ id, name: 'Mine', kind: 'cash' })).toThrow(
      'Type the balance, since it counts the other way now.',
    );
    expect(listAccounts()).toEqual([{ id, name: 'Visa', kind: 'loan', balance: { cents: -5, on: '2026-01-05' } }]);
  });

  it('stays as it was when the balance can’t be saved', () => {
    const { id } = account();
    setBalance(id, 5000, '2026-01-05');
    getMoneyDb().exec(
      `CREATE TRIGGER full BEFORE INSERT ON balances BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`,
    );
    const before = [listAccounts(), listBalances()];
    expect(() => saveAccount({ id, name: 'Visa', kind: 'card', balance: owed })).toThrow('the disk is full');
    expect(() => saveAccount({ name: 'New', kind: 'card', balance: owed })).toThrow('the disk is full');
    expect([listAccounts(), listBalances()]).toEqual(before);
  });

  it('says that imported transactions keep their sign, when it has some', () => {
    setCurrency('EUR');
    const { id } = account();
    addRow(id, '2026-03-10', {});
    expect(saveAccount({ id, name: 'Visa', kind: 'card' })).toEqual({ id, name: 'Visa', kind: 'card' });
    applyImport(id, 'Date,Description,Amount\n2026-04-01,LIDL,-1.00', {
      date: 0,
      description: [1],
      dateOrder: 'ymd',
      decimal: '.',
      amount: { column: 2, flip: false },
    });
    expect(saveAccount({ id, name: 'Visa', kind: 'loan' })).not.toHaveProperty('signsKept');
    expect(saveAccount({ id, name: 'Mine', kind: 'cash' })).toEqual({
      id,
      name: 'Mine',
      kind: 'cash',
      signsKept: true,
    });
  });

  it('keeps every balance when the kind stays on its side', () => {
    const { id } = account();
    setBalance(id, 5000, '2026-01-05');
    saveAccount({ id, name: 'Rainy day', kind: 'savings', balance: { cents: 6000, on: '2026-02-05' } });
    expect(listBalances().map((b) => b.cents)).toEqual([5000, 6000]);
  });
});

describe('an investment account with holdings', () => {
  it('stays one until they are removed', () => {
    const { id } = saveAccount({ name: 'Brokerage', kind: 'investment' });
    const holding = saveHolding({ accountId: id, symbol: 'VOD.L', units: '1', costCents: 900 });
    const why = 'Remove the holdings of Brokerage under Investments first, then change its kind.';
    for (const kind of ['savings', 'card'] as const)
      expect(() => saveAccount({ id, name: 'Pot', kind, balance: { cents: 1, on: '2026-02-05' } })).toThrow(why);
    expect(listAccounts()).toEqual([{ id, name: 'Brokerage', kind: 'investment' }]);
    expect(saveAccount({ id, name: 'Pot', kind: 'investment' }).name).toBe('Pot');
    removeHolding(holding.id);
    expect(saveAccount({ id, name: 'Pot', kind: 'savings' }).kind).toBe('savings');
  });
});

describe('transactions', () => {
  it('come back newest first, with only the fields they have', () => {
    const { id: accountId } = account();
    const old = addRow(accountId, '2026-03-01', {});
    const later = addRow(accountId, '2026-03-05', { category: 'Groceries', suggested: true });
    const sameDay = addRow(accountId, '2026-03-05', {});
    expect(ids(all())).toEqual([sameDay, later, old]);
    expect(byId(later)).toEqual({
      id: later,
      accountId,
      on: '2026-03-05',
      cents: -500,
      description: 'CARD LIDL',
      merchant: 'Lidl',
      category: 'Groceries',
      suggested: true,
    });
  });

  it('page without repeating or missing a row', () => {
    const { id } = account();
    const rows = ['2026-03-02', '2026-03-05', '2026-03-05', '2026-03-01', '2026-03-05'].map((on) => addRow(id, on, {}));
    const seen: number[] = [];
    let page = listTransactions({ limit: 2 });
    while (page.length) {
      seen.push(...ids(page));
      page = listTransactions({ limit: 2, before: page.at(-1) });
    }
    expect(seen).toEqual([rows[4], rows[2], rows[1], rows[0], rows[3]]);
  });

  it('are filtered by account, category, dates and words', () => {
    const a = account().id;
    const b = account('Card').id;
    const lidl = addRow(a, '2026-03-01', { category: 'Groceries' });
    const cafe = addRow(b, '2026-03-05', { merchant: 'Café Nero', category: 'Eating out' });
    editTransactions([lidl], { note: 'Party food' });
    const found = (filter: object) => ids(listTransactions({ limit: 100, ...filter }));
    expect(found({ accountId: b })).toEqual([cafe]);
    expect(found({ category: 'Groceries' })).toEqual([lidl]);
    expect(found({ from: '2026-03-05' })).toEqual([cafe]);
    expect(found({ to: '2026-03-01' })).toEqual([lidl]);
    expect(found({ q: 'CAFÉ' })).toEqual([cafe]);
    expect(found({ q: 'card lidl' })).toEqual([lidl]);
    expect(found({ q: 'party' })).toEqual([lidl]);
    expect(found({ q: '%' })).toEqual([]);
  });

  it('take a category you choose, which is no longer a suggestion, and a note', () => {
    const { id } = account();
    const a = addRow(id, '2026-03-01', { category: 'Other', suggested: true });
    const b = addRow(id, '2026-03-02', { category: 'Other', suggested: true });
    expect(editTransactions([a], { note: 'x' })).toBe(1);
    expect(byId(a)).toMatchObject({ note: 'x', suggested: true });
    expect(editTransactions([a, b, 999], { category: 'Gifts' })).toBe(2);
    expect(byId(a)).toMatchObject({ category: 'Gifts', suggested: false, note: 'x' });
    expect(byId(b)).toMatchObject({ category: 'Gifts', suggested: false });
    editTransactions([a], { category: null, note: null });
    expect(byId(a).category).toBeUndefined();
    expect(byId(a).note).toBeUndefined();
    expect(editTransactions([a], {})).toBe(0);
  });

  it('are counted over every page, and found by having no category', () => {
    const { id } = account();
    const plain = addRow(id, '2026-03-01', {});
    const other = addRow(id, '2026-03-02', { category: 'Travel' });
    const pair = [addRow(id, '2026-03-03', {}), addRow(id, '2026-03-03', {})];
    getMoneyDb().prepare('UPDATE transactions SET transfer_id = ? WHERE id = ?').run(pair[1]!, pair[0]!);
    expect(countTransactions({})).toBe(4);
    expect(countTransactions({ category: 'Travel' })).toBe(1);
    expect(ids(listTransactions({ category: null, limit: 10 }))).toEqual([pair[1], plain]);
    expect(countTransactions({ category: null })).toBe(2);
    expect(ids(listTransactions({ limit: -1 }))).toContain(other);
  });

  it('are left out of their category while they are paired as a transfer, as in its sum', () => {
    const { id } = account();
    const plain = addRow(id, '2026-03-01', { category: 'Travel' });
    const pair = [addRow(id, '2026-03-03', { category: 'Travel' }), addRow(id, '2026-03-03', {})];
    getMoneyDb().prepare('UPDATE transactions SET transfer_id = ? WHERE id = ?').run(pair[1]!, pair[0]!);
    expect(ids(listTransactions({ category: 'Travel', limit: 10 }))).toEqual([plain]);
    expect(countTransactions({ category: 'Travel' })).toBe(1);
    expect(countTransactions({})).toBe(3);
  });

  it('take a category for good when they are of one merchant, or change nothing', () => {
    const { id } = account();
    const [first, second] = [addRow(id, '2026-03-01', {}), addRow(id, '2026-03-02', {})];
    const other = addRow(id, '2026-03-03', { merchant: 'Aldi' });
    expect(() => alwaysCategorise([first, other], { category: 'Groceries' })).toThrow(/more than one merchant/);
    expect(() => alwaysCategorise([999], { category: 'Groceries' })).toThrow(/no longer there/);
    expect([listRules(), countTransactions({ category: null })]).toEqual([[], 3]);
    expect(alwaysCategorise([first], { category: 'Groceries', note: 'weekly' })).toBe(1);
    expect(listRules()).toMatchObject([{ merchant: 'Lidl', category: 'Groceries' }]);
    expect(byId(first)).toMatchObject({ category: 'Groceries', note: 'weekly', suggested: false });
    expect(byId(second).category).toBe('Groceries');
    expect(byId(other).category).toBeUndefined();
  });

  it('can be unpaired from either side', () => {
    const { id } = account();
    for (const side of [0, 1]) {
      const pair = [addRow(id, '2026-03-01', {}), addRow(id, '2026-03-02', {})];
      const set = getMoneyDb().prepare('UPDATE transactions SET transfer_id = ? WHERE id = ?');
      set.run(pair[1], pair[0]);
      set.run(pair[0], pair[1]);
      expect(byId(pair[0]).transferId).toBe(pair[1]);
      expect(unpairTransfer(pair[side])).toBe(true);
      expect(byId(pair[0]).transferId).toBeUndefined();
      expect(byId(pair[1]).transferId).toBeUndefined();
      expect(unpairTransfer(pair[side])).toBe(false);
    }
  });
});

describe('a pair split by mistake', () => {
  const splits = () => getMoneyDb().prepare('SELECT * FROM unpaired_transfers').all().length;
  /** A move of 5.00 between two accounts, as a pair. */
  function addPair(out: number, into: number): [number, number] {
    const pair: [number, number] = [addRow(out, '2026-03-03', {}), addRow(into, '2026-03-03', {})];
    getMoneyDb().prepare('UPDATE transactions SET cents = 500 WHERE id = ?').run(pair[1]);
    for (const [a, b] of [pair, [pair[1], pair[0]]])
      getMoneyDb().prepare('UPDATE transactions SET transfer_id = ? WHERE id = ?').run(b!, a!);
    return pair;
  }

  it('is one again, from either side, and nothing is noted of the split', () => {
    const [a, b] = addPair(account().id, account('Savings').id);
    for (const [id, other] of [
      [a, b],
      [b, a],
    ] as const) {
      unpairTransfer(id);
      expect(splits()).toBe(1);
      expect(pairAgain(id, other)).toBe(true);
      expect([byId(a).transferId, byId(b).transferId, splits()]).toEqual([b, a, 0]);
      expect(pairAgain(id, other)).toBe(false);
    }
  });

  it('pairs only two that were split from each other, and are both there and free', () => {
    const [current, savings] = [account().id, account('Savings').id];
    const [a, b] = addPair(current, savings);
    const [c, d] = addPair(current, savings);
    unpairTransfer(a);
    // The other pair is just like it, so either of its sides is taken; and two of one account are no transfer.
    for (const [id, other] of [
      [a, d],
      [c, b],
      [a, a],
      [a, addRow(current, '2026-03-03', {})],
      [a, 999],
    ] as const)
      expect(pairAgain(id, other)).toBe(false);
    const stranger = addRow(savings, '2026-03-04', {});
    getMoneyDb().prepare('UPDATE transactions SET cents = 500 WHERE id = ?').run(stranger);
    expect(pairAgain(a, stranger)).toBe(false);
    expect([byId(c).transferId, splits()]).toEqual([d, 1]);
  });

  it('leaves the note while another pair just like it is still split', () => {
    const [current, savings] = [account().id, account('Savings').id];
    const [a, b] = addPair(current, savings);
    const [c, d] = addPair(current, savings);
    unpairTransfer(a);
    unpairTransfer(c);
    expect(pairAgain(a, b)).toBe(true);
    expect(splits()).toBe(1);
    expect(pairAgain(d, c)).toBe(true);
    expect(splits()).toBe(0);
  });
});

describe('rules', () => {
  it('are one a merchant, and can be removed', () => {
    const rule = saveRule({ merchant: 'Lidl', category: 'Other' });
    expect(saveRule({ merchant: 'Lidl', category: 'Groceries' })).toEqual({ ...rule, category: 'Groceries' });
    expect(listRules()).toEqual([{ id: rule.id, merchant: 'Lidl', category: 'Groceries' }]);
    expect(removeRule(rule.id)).toBe(true);
    expect(removeRule(rule.id)).toBe(false);
    expect(listRules()).toEqual([]);
  });

  it("recategorise the merchant's suggested and uncategorised rows, and leave what you chose", () => {
    const { id } = account();
    const none = addRow(id, '2026-03-01', {});
    const suggested = addRow(id, '2026-03-02', { category: 'Other', suggested: true });
    const chosen = addRow(id, '2026-03-03', { category: 'Gifts' });
    const elsewhere = addRow(id, '2026-03-04', { merchant: 'Aldi' });
    saveRule({ merchant: 'Lidl', category: 'Groceries' });
    expect(byId(none)).toMatchObject({ category: 'Groceries', suggested: false });
    expect(byId(suggested)).toMatchObject({ category: 'Groceries', suggested: false });
    expect(byId(chosen).category).toBe('Gifts');
    expect(byId(elsewhere).category).toBeUndefined();
  });
});

describe('budgets, holdings and the currency', () => {
  it('sets, changes and clears a budget', () => {
    setBudget('Groceries', 30000);
    setBudget('Travel', 100);
    setBudget('Groceries', 25000);
    expect(listBudgets()).toEqual([
      { category: 'Groceries', cents: 25000 },
      { category: 'Travel', cents: 100 },
    ]);
    setBudget('Travel', null);
    expect(listBudgets()).toEqual([{ category: 'Groceries', cents: 25000 }]);
  });

  it('saves, changes and removes a holding, keeping every decimal', () => {
    const accountId = account().id;
    const holding = saveHolding({ accountId, symbol: 'BTC-GBP', units: '0.00000001', costCents: 1 });
    expect(listHoldings()).toEqual([holding]);
    const changed = { ...holding, units: '123456789.12345678', fund: undefined };
    expect(saveHolding(changed)).toEqual(changed);
    expect(listHoldings()).toEqual([changed]);
    expect(removeHolding(holding.id)).toBe(true);
    expect(removeHolding(holding.id)).toBe(false);
    expect(() => saveHolding(changed)).toThrow(/no longer there/);
  });

  it('opens a database from before there were funds without a ticker', () => {
    const accountId = account().id;
    const share = saveHolding({ accountId, symbol: 'AAPL', units: '1', costCents: 1 });
    getMoneyDb().exec('DROP TABLE followed_funds; DROP TABLE returns');
    closeMoneyDb();
    expect(listHoldings()).toEqual([share]);
    const fund = { name: 'Spartan 500', balanceCents: 100, on: '2026-03-02', fee: '0.10', followedFee: '0.015' };
    const followed = saveHolding({ accountId, symbol: 'FXAIX', costCents: 1, fund });
    expect(listHoldings()).toEqual([share, followed]);
  });

  it('keeps the currency once an account exists', () => {
    expect(getCurrency()).toBeUndefined();
    setCurrency('GBP');
    setCurrency('EUR');
    account();
    expect(() => setCurrency('USD')).toThrow(/currency/i);
    expect(() => setCurrency('EUR')).not.toThrow();
    expect(getCurrency()).toBe('EUR');
  });
});

describe('what the figures are worked out from', () => {
  it('is nothing without an account, and an error without a currency', () => {
    expect(moneyData()).toBeUndefined();
    account();
    expect(() => moneyData()).toThrow('without a currency');
  });

  it('is all of it once there is an account', () => {
    setCurrency('EUR');
    account();
    expect(moneyData()).toMatchObject({ currency: 'EUR', accounts: [{ name: 'Current' }], transactions: [] });
  });
});

describe('the layout', () => {
  const stored = (value: string) =>
    getMoneyDb().prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('layout', ?)").run(value);

  it("starts as the design's table and keeps what you make of it", () => {
    expect(getLayout()).toEqual(DEFAULT_LAYOUT);
    expect(DEFAULT_LAYOUT.map((w) => `${w.id}:${w.columns}`).join(' ')).toBe(
      'networth:4 in:1 out:1 left:1 rate:1 cashflow:2 pace:2 categories:2 budgets:2 upcoming:2 calendar:2 ' +
        'merchants:2 unusual:2 accounts:2 investments:2',
    );
    const layout: WidgetPlace[] = [
      { id: 'pace', columns: 4 },
      { id: 'in', columns: 2 },
    ];
    expect(setLayout(layout)).toEqual(layout);
    expect(getLayout()).toEqual(layout);
    setLayout([]);
    expect(getLayout()).toEqual([]);
  });

  it('drops a widget it does not know, one twice over and a width it cannot draw', () => {
    stored(
      '[{"id":"weather","columns":2},{"id":"pace","columns":4},{"id":"pace","columns":1},{"id":"in","columns":3},7]',
    );
    expect(getLayout()).toEqual([
      { id: 'pace', columns: 4 },
      { id: 'in', columns: 1 },
    ]);
  });

  it.each(['{', '"pace"', 'null'])('falls back to the first one on %j', (value) => {
    stored(value);
    expect(getLayout()).toEqual(DEFAULT_LAYOUT);
  });
});
