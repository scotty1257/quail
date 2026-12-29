import { createHash } from 'node:crypto';
import { csvHeader } from './csv';
import { backUpMoney, getMoneyDb, inMoneyTransaction } from './db';
import { getCurrency, listAccounts, listRules, setBalance } from './records';
import { merchantOf, readStatement } from './statement';
import type { CsvMapping, Preview, Read, StatementRow } from './types';

/** Importing a statement into an account: preview, apply, undo. An error's message never quotes the file. */

/** The columns of the account's latest import with this header. Kept for each account: signs differ between banks. */
function rememberedMapping(accountId: number, header: string): CsvMapping | undefined {
  const row = getMoneyDb()
    .prepare('SELECT mapping FROM imports WHERE account_id = ? AND header = ? ORDER BY id DESC LIMIT 1')
    .get(accountId, header) as { mapping: string } | undefined;
  return row && JSON.parse(row.mapping);
}

/** The header as it is remembered; undefined for a file without one, which can't be told from another. */
function headerKey(text: string): string | undefined {
  const header = csvHeader(text);
  return header.length ? JSON.stringify(header) : undefined;
}

/** Reads with the columns given, else the remembered ones, else afresh, also when the remembered ones read nothing. */
function readFor(accountId: number, text: string, mapping?: CsvMapping): Read {
  const header = mapping ? undefined : headerKey(text);
  const remembered = header && rememberedMapping(accountId, header);
  if (remembered) {
    const read = readStatement(text, remembered);
    if (read.kind === 'rows' && read.rows.length) return read;
  }
  return readStatement(text, mapping);
}

/** The statement, once it is sure that it can go into the account. */
function readable(accountId: number, text: string, mapping?: CsvMapping): Read {
  if (!listAccounts().some((account) => account.id === accountId))
    throw new Error('That account is no longer there. Choose another one.');
  const read = readFor(accountId, text, mapping);
  if (read.kind === 'ask') return read;
  if (!read.rows.length) {
    const [first] = read.skipped;
    throw new Error(
      first
        ? `No transaction in this file could be read. The first problem is on line ${first.line}: ${first.why}`
        : 'There is no transaction in this file. Export a statement from your bank as CSV, OFX or QFX.',
    );
  }
  const currency = getCurrency();
  if (currency && read.currency && read.currency !== currency)
    throw new Error(
      `This statement is in ${read.currency}, and your accounts are in ${currency}. Import one in ${currency}.`,
    );
  return read;
}

/**
 * What finds each row again in another statement: the bank's id, else its date, amount and description with how many
 * times that same line has occurred in the file, so that two equal coffees on one day are two.
 */
function keysOf(rows: StatementRow[]): string[] {
  const occurrences = new Map<string, number>();
  return rows.map(({ on, cents, description, bankId }) => {
    if (bankId) return `id:${bankId}`;
    const line = JSON.stringify([on, cents, description]);
    const occurrence = (occurrences.get(line) ?? 0) + 1;
    occurrences.set(line, occurrence);
    return `row:${createHash('sha256').update(`${line}${occurrence}`).digest('hex')}`;
  });
}

/** The rows that the account doesn't have yet, each with its key. */
function freshRows(accountId: number, rows: StatementRow[]): { row: StatementRow; key: string }[] {
  const saved = getMoneyDb()
    .prepare('SELECT import_key AS key FROM transactions WHERE account_id = ? AND import_key IS NOT NULL')
    .all(accountId) as { key: string }[];
  const known = new Set(saved.map((r) => r.key));
  const keys = keysOf(rows);
  return rows.flatMap((row, i) => {
    const key = keys[i]!;
    if (known.has(key)) return [];
    known.add(key);
    return { row, key };
  });
}

/** How many rows a preview shows. */
const PREVIEW_SAMPLE = 8;

/** What applyImport would do, without doing it. Throws for a file it would refuse. */
export function previewImport(accountId: number, text: string, mapping?: CsvMapping): Preview {
  const read = readable(accountId, text, mapping);
  if (read.kind === 'ask') return { fresh: 0, known: 0, skipped: [], sample: [], read };
  const fresh = freshRows(accountId, read.rows).length;
  return {
    fresh,
    known: read.rows.length - fresh,
    skipped: read.skipped,
    sample: read.rows.slice(0, PREVIEW_SAMPLE),
    read,
  };
}

const balanceOn = (accountId: number, on: string) =>
  (
    getMoneyDb().prepare('SELECT cents FROM balances WHERE account_id = ? AND day = ?').get(accountId, on) as
      | { cents: number }
      | undefined
  )?.cents;

/** Notes the import, with what undoing it has to go back to. */
function addImport(accountId: number, read: Read & { kind: 'rows' }, header: string | undefined): number {
  const { balance, mapping } = read;
  const remembered = header && mapping ? JSON.stringify(mapping) : undefined;
  const added = getMoneyDb()
    .prepare(
      `INSERT INTO imports(account_id, header, mapping, balance_day, balance_cents, replaced_cents)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      accountId,
      remembered ? header! : null,
      remembered ?? null,
      balance?.on ?? null,
      balance?.cents ?? null,
      (balance && balanceOn(accountId, balance.on)) ?? null,
    );
  return Number(added.lastInsertRowid);
}

/** How many days apart the two sides of a move between your own accounts can be. */
const TRANSFER_DAYS = 4;

/** Pairs equal and opposite rows of two accounts, the nearest dates first, but none that you unpaired. */
function pairTransfers(): void {
  const db = getMoneyDb();
  const candidates = db
    .prepare(
      `SELECT o.id AS out_id, i.id AS in_id FROM transactions o JOIN transactions i
         ON i.day BETWEEN date(o.day, ?) AND date(o.day, ?) AND i.cents = -o.cents AND i.account_id <> o.account_id
       WHERE o.cents < 0 AND o.transfer_id IS NULL AND i.transfer_id IS NULL AND NOT EXISTS (
         SELECT 1 FROM unpaired_transfers WHERE low_id = min(o.id, i.id) AND high_id = max(o.id, i.id))
       ORDER BY abs(julianday(o.day) - julianday(i.day)), o.day, o.id, i.id`,
    )
    .all(`-${TRANSFER_DAYS} days`, `+${TRANSFER_DAYS} days`) as { out_id: number; in_id: number }[];
  const pair = db.prepare('UPDATE transactions SET transfer_id = ? WHERE id = ?');
  const paired = new Set<number>();
  for (const { out_id, in_id } of candidates) {
    if (paired.has(out_id) || paired.has(in_id)) continue;
    pair.run(in_id, out_id);
    pair.run(out_id, in_id);
    paired.add(out_id).add(in_id);
  }
}

/**
 * Adds the rows of a statement that the account doesn't have yet, with their merchants and the categories of your
 * rules, keeps the balance it gives, and pairs moves between your accounts. A backup is made first, and it happens
 * whole or not at all. Throws a sentence for a file it refuses.
 */
export function applyImport(
  accountId: number,
  text: string,
  mapping?: CsvMapping,
): { importId: number; added: number } {
  const read = readable(accountId, text, mapping);
  if (read.kind === 'ask')
    throw new Error(
      read.about === 'dateOrder'
        ? "This file's dates don't tell whether the day or the month comes first. Choose one, then import it."
        : "quail can't tell this file's columns apart. Choose them, then import it.",
    );
  const header = read.mapping && headerKey(text);
  backUpMoney();
  return inMoneyTransaction(() => {
    const importId = addImport(accountId, read, header);
    if (read.balance) setBalance(accountId, read.balance.cents, read.balance.on);
    const categories = new Map(listRules().map((rule) => [rule.merchant, rule.category]));
    const insert = getMoneyDb().prepare(
      `INSERT INTO transactions(account_id, day, cents, description, merchant, category, import_id, import_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const fresh = freshRows(accountId, read.rows);
    for (const { row, key } of fresh) {
      const merchant = merchantOf(row.description);
      const category = categories.get(merchant) ?? null;
      insert.run(accountId, row.on, row.cents, row.description, merchant, category, importId, key);
    }
    pairTransfers();
    return { importId, added: fresh.length };
  });
}

interface ImportRow {
  account_id: number;
  balance_day: string | null;
  balance_cents: number | null;
  replaced_cents: number | null;
}

/** Puts back the balance that the import replaced, unless a later import or you have set that day's since. */
function takeBackBalance(importId: number, row: ImportRow): void {
  const { account_id, balance_day, balance_cents, replaced_cents } = row;
  if (balance_day === null || balance_cents === null) return;
  const db = getMoneyDb();
  const later = db
    .prepare(
      `SELECT id, replaced_cents AS replaced FROM imports
       WHERE account_id = ? AND balance_day = ? AND id > ? ORDER BY id LIMIT 1`,
    )
    .get(account_id, balance_day, importId) as { id: number; replaced: number | null } | undefined;
  if (later) {
    // The later one took this import's balance for the earlier one, so it now has to go back to the one before.
    if (later.replaced === balance_cents)
      db.prepare('UPDATE imports SET replaced_cents = ? WHERE id = ?').run(replaced_cents, later.id);
  } else if (balanceOn(account_id, balance_day) === balance_cents) {
    if (replaced_cents !== null) setBalance(account_id, replaced_cents, balance_day);
    else db.prepare('DELETE FROM balances WHERE account_id = ? AND day = ?').run(account_id, balance_day);
  }
}

/** Removes the rows an import added, the balance it set and the columns it remembered. Says how many rows went. */
export function undoImport(importId: number): { removed: number } {
  return inMoneyTransaction(() => {
    const db = getMoneyDb();
    const row = db.prepare('SELECT * FROM imports WHERE id = ?').get(importId) as ImportRow | undefined;
    if (!row) return { removed: 0 };
    takeBackBalance(importId, row);
    const removed = Number(db.prepare('DELETE FROM transactions WHERE import_id = ?').run(importId).changes);
    db.prepare('DELETE FROM imports WHERE id = ?').run(importId);
    return { removed };
  });
}
