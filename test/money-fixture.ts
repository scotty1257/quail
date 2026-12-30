import { join } from 'node:path';
import { vi } from 'vitest';
import { getMoneyDb } from '../src/money/db';
import { saveAccount, setCurrency } from '../src/money/records';
import { tempDir } from './helpers';

/** Made-up money records for the tests of the chat tool. */

/** Gives the test databases of its own; close them, and undo this with vi.unstubAllEnvs. */
export function stubDataFolder(name: string): void {
  const data = join(tempDir(name), 'quail');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  vi.stubEnv('QUAIL_MONEY_DB', join(data, 'money.db'));
}

/** Adds an account in euros and returns its id. */
export function addAccount(name = 'Current', kind: Parameters<typeof saveAccount>[0]['kind'] = 'checking'): number {
  setCurrency('EUR');
  return saveAccount({ name, kind }).id;
}

interface Row {
  description?: string;
  category?: string;
  note?: string;
}

/** Adds a transaction as an import does; `cents` below zero is money out. */
export function addMove(accountId: number, on: string, cents: number, merchant: string, row: Row = {}): number {
  const { description = merchant.toUpperCase(), category = null, note = null } = row;
  const added = getMoneyDb()
    .prepare(
      `INSERT INTO transactions(account_id, day, cents, description, merchant, category, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(accountId, on, cents, description, merchant, category, note);
  return Number(added.lastInsertRowid);
}
