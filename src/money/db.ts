import { closeSync, existsSync, openSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { moneyBackupsDir, moneyDbPath } from '../paths';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../privatefs';
// Importing it also keeps node:sqlite's ExperimentalWarning off the terminal, so it comes before the import below.
import { turnOnWal } from '../store/db';

const sqlite = await import('node:sqlite');

/** How long to wait for another quail process's write before giving up with "database is locked". */
const BUSY_TIMEOUT_MS = 5000;

/**
 * Every table of money.db; a new one is added here. `day` is the `on` of the records, which SQL keeps as a word of its
 * own. Deleting an account takes its rows with it, and deleting a transaction unpairs its other side.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS balances (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, day TEXT NOT NULL, cents INTEGER NOT NULL,
    PRIMARY KEY (account_id, day)
  );
  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    day TEXT NOT NULL, cents INTEGER NOT NULL, description TEXT NOT NULL, merchant TEXT NOT NULL, category TEXT,
    suggested INTEGER NOT NULL DEFAULT 0, note TEXT,
    transfer_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS transactions_day ON transactions(day DESC, id DESC);
  CREATE INDEX IF NOT EXISTS transactions_account ON transactions(account_id);
  CREATE INDEX IF NOT EXISTS transactions_merchant ON transactions(merchant);
  CREATE INDEX IF NOT EXISTS transactions_transfer ON transactions(transfer_id);
  CREATE TABLE IF NOT EXISTS rules (id INTEGER PRIMARY KEY, merchant TEXT NOT NULL UNIQUE, category TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS budgets (category TEXT PRIMARY KEY, cents INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS holdings (
    id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    symbol TEXT NOT NULL, units TEXT NOT NULL, cost_cents INTEGER NOT NULL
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

/** How many backups are kept. */
const BACKUPS_KEPT = 5;

/**
 * Copy the database into money-backups/ beside it and drop all but the newest five: it is the only copy of what was
 * typed. Does nothing when there is no database yet.
 */
export function backUpMoney(): void {
  if (!existsSync(moneyDbPath())) return;
  const folder = moneyBackupsDir();
  ensurePrivateDir(folder);
  // Named by the time, so names sort by age; two in one millisecond take the next one.
  let at = Date.now();
  const named = () => join(folder, `money-${new Date(at).toISOString().replace(/[:.]/g, '-')}.db`);
  while (existsSync(named())) at++;
  const copy = named();
  // VACUUM INTO accepts an empty file, and one made 0600 first stays private.
  closeSync(openSync(copy, 'wx', PRIVATE_FILE_MODE));
  try {
    getMoneyDb().prepare('VACUUM INTO ?').run(copy);
  } catch (e) {
    rmSync(copy, { force: true }); // half a copy must not push a whole one out
    throw e;
  }
  const backups = readdirSync(folder).filter((name) => /^money-.*\.db$/.test(name));
  for (const name of backups.sort().slice(0, -BACKUPS_KEPT)) rmSync(join(folder, name), { force: true });
}

/** Whether an account exists. Never creates the file, so asking leaves no trace for someone without money records. */
export function hasMoney(): boolean {
  return existsSync(moneyDbPath()) && getMoneyDb().prepare('SELECT 1 FROM accounts LIMIT 1').get() !== undefined;
}
