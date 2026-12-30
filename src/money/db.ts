import { chmodSync, closeSync, existsSync, openSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { moneyBackupsDir, moneyDbPath } from '../paths';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../privatefs';
// Importing it also keeps node:sqlite's ExperimentalWarning off the terminal, so it comes before the import below.
import { turnOnWal } from '../store/db';
import { localDay } from './dates';
import { MoneyRefusal } from './refusal';

const sqlite = await import('node:sqlite');

/** How long to wait for another quail process's write before giving up with "database is locked". */
const BUSY_TIMEOUT_MS = 5000;

/**
 * Every table of money.db; a new one is added here. `day` is the `on` of the records, which SQL keeps as a word of its
 * own. Deleting an account takes its rows with it, and deleting a transaction unpairs its other side.
 *
 * An import keeps when it was made, how it read a CSV file (`header` and `mapping`, both JSON) and the balance it set,
 * with the one that replaced, so that undoing it can go back to both. `sightings` holds each transaction as every
 * import that contained it gave it: that finds it again in another statement, and it goes when the last of those
 * imports is undone. `unpaired_transfers` holds the pairs you split by what they are, not by id, so that no import
 * makes them again, also after one was undone.
 *
 * `prices` has the last price of each symbol, in whole units of its currency, and when it was fetched.
 * A row of `followed_funds` makes its holding a fund without a ticker: the holding's symbol is what it follows, and its
 * units are ''. `returns` has what a symbol made of its money from the end of the day `since` to the day `until`.
 * `investment_values` has what an account's holdings were worth by day; one without cents marks the day they were gone.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS balances (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, day TEXT NOT NULL, cents INTEGER NOT NULL,
    PRIMARY KEY (account_id, day)
  );
  CREATE TABLE IF NOT EXISTS imports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    at INTEGER NOT NULL, header TEXT, mapping TEXT, balance_day TEXT, balance_cents INTEGER, replaced_cents INTEGER
  );
  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    day TEXT NOT NULL, cents INTEGER NOT NULL, description TEXT NOT NULL, merchant TEXT NOT NULL, category TEXT,
    suggested INTEGER NOT NULL DEFAULT 0, note TEXT,
    transfer_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS transactions_cents ON transactions(cents, day);
  CREATE INDEX IF NOT EXISTS transactions_day ON transactions(day DESC, id DESC);
  CREATE INDEX IF NOT EXISTS transactions_account ON transactions(account_id);
  CREATE INDEX IF NOT EXISTS transactions_merchant ON transactions(merchant);
  CREATE INDEX IF NOT EXISTS transactions_transfer ON transactions(transfer_id);
  CREATE TABLE IF NOT EXISTS sightings (
    transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    import_id INTEGER NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
    day TEXT NOT NULL, description TEXT NOT NULL, bank_id TEXT, PRIMARY KEY (transaction_id, import_id)
  );
  CREATE INDEX IF NOT EXISTS sightings_import ON sightings(import_id);
  CREATE TABLE IF NOT EXISTS unpaired_transfers (
    out_account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, out_day TEXT NOT NULL,
    out_description TEXT NOT NULL, in_account INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    in_day TEXT NOT NULL, in_description TEXT NOT NULL, in_cents INTEGER NOT NULL,
    PRIMARY KEY (out_account, out_day, in_account, in_day, in_cents, out_description, in_description)
  );
  CREATE TABLE IF NOT EXISTS rules (id INTEGER PRIMARY KEY, merchant TEXT NOT NULL UNIQUE, category TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS budgets (category TEXT PRIMARY KEY, cents INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS holdings (
    id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    symbol TEXT NOT NULL, units TEXT NOT NULL, cost_cents INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS prices (
    symbol TEXT PRIMARY KEY, name TEXT NOT NULL, currency TEXT NOT NULL, price REAL NOT NULL, fetched INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS followed_funds (
    holding_id INTEGER PRIMARY KEY REFERENCES holdings(id) ON DELETE CASCADE, name TEXT NOT NULL,
    balance_cents INTEGER NOT NULL, day TEXT NOT NULL, fee TEXT NOT NULL, followed_fee TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS returns (
    symbol TEXT NOT NULL, since TEXT NOT NULL, name TEXT NOT NULL, currency TEXT NOT NULL, growth REAL NOT NULL,
    until TEXT NOT NULL, fetched INTEGER NOT NULL, PRIMARY KEY (symbol, since)
  );
  CREATE TABLE IF NOT EXISTS investment_values (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, day TEXT NOT NULL, cents INTEGER,
    PRIMARY KEY (account_id, day)
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

let open: { path: string; handle: DatabaseSync } | undefined;

/**
 * The money database, opened on first use: readable by its owner alone, with the write-ahead log. The handle is kept
 * until closeMoneyDb, or until moneyDbPath names another file. A damaged file throws and stays where it is, since it
 * may be the only copy of what was typed.
 */
export function getMoneyDb(): DatabaseSync {
  const path = moneyDbPath();
  if (open?.path === path) return open.handle;
  closeMoneyDb();
  // SQLite gives the -wal and -shm files the database's own mode, so creating it 0600 first keeps all three private.
  ensurePrivateDir(dirname(path));
  closeSync(openSync(path, 'a', PRIVATE_FILE_MODE));
  chmodSync(path, PRIVATE_FILE_MODE); // the mode above is for a new file; one restored from elsewhere may be looser
  const handle = new sqlite.DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
  try {
    // SQLite's own lower() folds ASCII letters only, and a search for CAFÉ is to find Café.
    handle.function('fold', { deterministic: true, directOnly: true }, (text) => String(text ?? '').toLowerCase());
    turnOnWal(handle, BUSY_TIMEOUT_MS);
    inTransactionOn(handle, () => handle.exec(SCHEMA));
  } catch (e) {
    handle.close();
    throw e;
  }
  open = { path, handle };
  return handle;
}

/** Closes the database, which also folds the write-ahead log back into it. getMoneyDb opens it again if needed. */
export function closeMoneyDb(): void {
  const handle = open?.handle;
  open = undefined;
  handle?.close();
}

/** Runs `work` in one write transaction, so it happens whole or not at all. Within another one it is part of that. */
export function inMoneyTransaction<T>(work: () => T): T {
  return inTransactionOn(getMoneyDb(), work);
}

function inTransactionOn<T>(handle: DatabaseSync, work: () => T): T {
  if (handle.isTransaction) return work();
  handle.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    handle.exec('COMMIT');
    return result;
  } catch (e) {
    if (handle.isTransaction) handle.exec('ROLLBACK');
    throw e;
  }
}

/** How many backups are kept: the newest ones, and also the last of each of the latest days that have any. */
const BACKUPS_KEPT = 5;
const BACKUP_DAYS_KEPT = 7;

/** A backup's file name, which is its time and so sorts by age. Other files in the folder are left alone. */
const BACKUP_NAME = /^money-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.db$/;

const backupName = (at: number) => `money-${new Date(at).toISOString().replace(/[:.]/g, '-')}.db`;

const backupTime = (name: string) => Date.parse(name.replace(BACKUP_NAME, '$1T$2:$3:$4.$5Z'));

/** The backups in `folder`, oldest first. */
const backupsIn = (folder: string) =>
  readdirSync(folder)
    .filter((name) => BACKUP_NAME.test(name))
    .sort();

/**
 * Those of `names`, oldest first, that aren't kept. Every import and removal makes a backup, so twelve statements in a
 * row would push out the state of the days before if only the newest were kept.
 */
function outdated(names: string[]): string[] {
  const lastOfDay = new Map(names.map((name) => [localDay(backupTime(name)), name]));
  const kept = new Set([...names.slice(-BACKUPS_KEPT), ...[...lastOfDay.values()].slice(-BACKUP_DAYS_KEPT)]);
  return names.filter((name) => !kept.has(name));
}

/**
 * Copy the database into money-backups/ beside it, and drop the outdated copies there: it is the only copy of what was
 * typed. For before an import, and before anything that takes records away. Does nothing when there is no database yet.
 * Call it before a transaction, not inside inMoneyTransaction: SQLite refuses to VACUUM there. Throws a sentence that
 * names the folder when the copy can't be written.
 */
export function backUpMoney(): void {
  if (!existsSync(moneyDbPath())) return;
  const handle = getMoneyDb();
  const folder = moneyBackupsDir();
  try {
    copyInto(folder, handle);
  } catch (e) {
    throw isAboutTheCopy(e)
      ? new MoneyRefusal(
          `Quail could not make a backup in ${folder}, so it changed nothing. Check that the folder can be written to and the disk has room, then try again.`,
          { cause: e },
        )
      : e;
  }
}

/** SQLite's codes for a disk that is full and a file it can't open. */
const NO_COPY = [13, 14];

/** Whether the folder or the disk is at fault, and not the database that is copied, which is open by now. */
function isAboutTheCopy(e: unknown): boolean {
  const { syscall, errcode } = (e ?? {}) as { syscall?: unknown; errcode?: unknown };
  return syscall !== undefined || (typeof errcode === 'number' && NO_COPY.includes(errcode & 0xff));
}

function copyInto(folder: string, handle: DatabaseSync): void {
  ensurePrivateDir(folder);
  // Later than the newest there is, also after the clock was set back or within one millisecond, so that the pruning
  // below never takes the copy just made.
  const newest = backupsIn(folder).at(-1);
  const at = Math.max(Date.now(), (newest && backupTime(newest) + 1) || 0);
  const copy = join(folder, backupName(at));
  // VACUUM INTO accepts an empty file, and one made 0600 first stays private.
  closeSync(openSync(copy, 'wx', PRIVATE_FILE_MODE));
  try {
    handle.prepare('VACUUM INTO ?').run(copy);
  } catch (e) {
    rmSync(copy, { force: true }); // half a copy must not push a whole one out
    throw e;
  }
  for (const name of outdated(backupsIn(folder))) rmSync(join(folder, name), { force: true });
}

/** Whether an account exists. Never creates the file, so asking leaves no trace for someone without money records. */
export function hasMoney(): boolean {
  return existsSync(moneyDbPath()) && getMoneyDb().prepare('SELECT 1 FROM accounts LIMIT 1').get() !== undefined;
}
