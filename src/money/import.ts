import { isCurrency } from './cells';
import { csvHeader, type RememberedMapping, toRemember } from './csv';
import { backUpMoney, getMoneyDb, hasMoney, inMoneyTransaction } from './db';
import { getCurrency, listAccounts, listRules, setBalance } from './records';
import { MoneyRefusal } from './refusal';
import { merchantOf, readStatement } from './statement';
import {
  type CsvMapping,
  type ImportRecord,
  type Preview,
  READ_THE_OTHER_WAY,
  type Read,
  type StatementRow,
} from './types';

/** Importing a statement into an account: preview, apply, undo. An error's message never quotes the file. */

/**
 * The columns of the account's latest import with this header. Kept for each account: signs differ between banks. An
 * import is refused while a question about it is open, so every one kept was certain or answered.
 */
function rememberedMapping(accountId: number, header: string): RememberedMapping | undefined {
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

/** The statement, once it is sure that it can go into the account. */
function readable(accountId: number, text: string, mapping?: CsvMapping): Read {
  const account = listAccounts().find(({ id }) => id === accountId);
  if (!account) throw new MoneyRefusal('That account is no longer there. Choose another one.');
  const currency = getCurrency();
  if (!currency) throw new MoneyRefusal('Choose the currency of your accounts first, then import the statement.');
  const header = mapping ? undefined : headerKey(text);
  const remembered = header === undefined ? undefined : rememberedMapping(accountId, header);
  const read = readStatement(text, mapping, { kind: account.kind, currency, remembered });
  if (read.kind === 'ask') return read;
  if (!read.rows.length) {
    const [first] = read.skipped;
    throw new MoneyRefusal(
      first
        ? `No transaction in this file could be read. The first problem is on line ${first.line}: ${first.why}`
        : 'There is no transaction in this file. Export a statement from your bank as CSV, OFX or QFX.',
    );
  }
  if (read.currency && read.currency !== currency)
    throw new MoneyRefusal(
      // Only a code: a damaged file can have any text there.
      `This statement is in ${isCurrency(read.currency) ? read.currency : 'another currency'}, and your accounts are in ${currency}. Import one in ${currency}.`,
    );
  return read;
}

/** A saved transaction, with how each import that contained it gave it. */
interface Saved {
  id: number;
  cents: number;
  sightings: { on: string; description: string; bankId: string | null }[];
}

/** The account's imported transactions, by amount. */
function savedByCents(accountId: number): Map<number, Saved[]> {
  const rows = getMoneyDb()
    .prepare(
      `SELECT t.id, t.cents, s.day AS "on", s.description, s.bank_id AS bankId
       FROM transactions t JOIN sightings s ON s.transaction_id = t.id WHERE t.account_id = ? ORDER BY t.id`,
    )
    .all(accountId) as unknown as (Omit<Saved, 'sightings'> & Saved['sightings'][number])[];
  const byId = new Map<number, Saved>();
  const byCents = new Map<number, Saved[]>();
  for (const { id, cents, on, description, bankId } of rows) {
    let saved = byId.get(id);
    if (!saved) {
      byId.set(id, (saved = { id, cents, sightings: [] }));
      if (!byCents.get(cents)?.push(saved)) byCents.set(cents, [saved]);
    }
    saved.sightings.push({ on, description, bankId });
  }
  return byCents;
}

/**
 * How many days a bank may move a transaction that keeps its id. Further apart it is another one: some banks start
 * their ids again for each statement, and then the rent is number 1 of the same amount every month.
 */
const SAME_ID_DAYS = 5;

const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

const hasSameId = (row: StatementRow, saved: Saved) =>
  row.bankId !== undefined &&
  saved.sightings.some((s) => s.bankId === row.bankId && daysApart(s.on, row.on) <= SAME_ID_DAYS);

/**
 * Whether both are on one day and nothing says that they differ. Two different ids do, and so do two descriptions where
 * neither has an id; a CSV and an OFX file word the same transaction differently, so between those only the day counts.
 */
function mayBeSame(row: StatementRow, saved: Saved): boolean {
  if (!saved.sightings.some((s) => s.on === row.on)) return false;
  const alike = saved.sightings.filter((s) => (s.bankId === null) === (row.bankId === undefined));
  if (!alike.length) return true;
  return row.bankId === undefined && alike.some((s) => s.on === row.on && s.description === row.description);
}

const hasSameText = (row: StatementRow, saved: Saved) =>
  mayBeSame(row, saved) && saved.sightings.some((s) => s.on === row.on && s.description === row.description);

interface Match {
  row: StatementRow;
  /** The saved transaction that the row is; undefined for a new one. */
  savedId?: number;
}

/**
 * Finds each row among the account's transactions. Amounts must be equal, and each saved one is taken once, so that two
 * equal coffees on one day are two. The surest matches are made first, so that a lesser one can't take their place.
 */
function matchRows(accountId: number, rows: StatementRow[]): Match[] {
  const byCents = savedByCents(accountId);
  const taken = new Set<number>();
  const matches: Match[] = rows.map((row) => ({ row }));
  for (const isSame of [hasSameId, hasSameText, mayBeSame])
    for (const match of matches) {
      if (match.savedId !== undefined) continue;
      const saved = byCents.get(match.row.cents)?.find((s) => !taken.has(s.id) && isSame(match.row, s));
      if (!saved) continue;
      match.savedId = saved.id;
      taken.add(saved.id);
    }
  return matches;
}

/**
 * The rows without those that repeat a bank id: ids that differing rows share are gone by now, so it is one row twice.
 */
function withoutRepeats(rows: StatementRow[]): StatementRow[] {
  const seen = new Set<string>();
  return rows.filter(({ bankId }) => !bankId || (!seen.has(bankId) && seen.add(bankId)));
}

const freshCount = (matches: Match[]) => matches.filter((m) => m.savedId === undefined).length;

/** From how many opposite rows on a statement looks like one read the other way round: fewer can be refunds. */
const REVERSED_LEAST = 3;

/**
 * Whether at least half of the new rows, and three, are the opposite of one the account has: same day, same text. So it
 * is when an account's kind was wrong at first, or a question about the sign was answered otherwise. The rows match
 * nothing then, and importing them would count the whole statement twice.
 */
function isReversed(accountId: number, matches: Match[]): boolean {
  const fresh = matches.filter((m) => m.savedId === undefined);
  const byCents = savedByCents(accountId);
  // One that is in this statement the right way too, beside its refund, was not read the other way.
  const taken = new Set(matches.map((m) => m.savedId));
  let opposite = 0;
  for (const { row } of fresh) {
    const saved = byCents
      .get(-row.cents)
      ?.find((s) => !taken.has(s.id) && s.sightings.some((x) => x.on === row.on && x.description === row.description));
    if (!saved) continue;
    taken.add(saved.id);
    opposite++;
  }
  return opposite >= REVERSED_LEAST && opposite * 2 >= fresh.length;
}

/** How many rows a preview shows. */
const PREVIEW_SAMPLE = 8;

/** What applyImport would do, without doing it. Throws for a file it would refuse. */
export function previewImport(accountId: number, text: string, mapping?: CsvMapping): Preview {
  const read = readable(accountId, text, mapping);
  if (read.kind === 'ask') return { fresh: 0, known: 0, skipped: [], sample: [], read };
  const matches = matchRows(accountId, withoutRepeats(read.rows));
  const fresh = freshCount(matches);
  return {
    fresh,
    known: read.rows.length - fresh,
    skipped: read.skipped,
    sample: read.rows.slice(0, PREVIEW_SAMPLE),
    ...(isReversed(accountId, matches) && { reversed: true }),
    ...(read.uneven && { uneven: read.uneven }),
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
function addImport(accountId: number, text: string, read: Read & { kind: 'rows' }): number {
  const { balance, mapping } = read;
  const header = mapping && headerKey(text);
  const remembered = header && mapping ? JSON.stringify(toRemember(text, mapping)) : undefined;
  const added = getMoneyDb()
    .prepare(
      `INSERT INTO imports(account_id, at, header, mapping, balance_day, balance_cents, replaced_cents)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      accountId,
      Date.now(),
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
         SELECT 1 FROM unpaired_transfers WHERE out_account = o.account_id AND out_day = o.day
           AND in_account = i.account_id AND in_day = i.day AND in_cents = i.cents
           AND out_description = o.description AND in_description = i.description)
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
 * whole or not at all. There is no `importId`, and nothing to undo, when the file holds nothing new. Throws a sentence
 * for a file it refuses.
 */
export function applyImport(
  accountId: number,
  text: string,
  mapping?: CsvMapping,
): { importId?: number; added: number } {
  const read = readable(accountId, text, mapping);
  if (read.kind === 'ask')
    throw new MoneyRefusal(
      read.about === 'dateOrder'
        ? "This file's dates don't tell in which order the day, the month and the year come. Choose one, then import it."
        : "quail can't tell for certain how to read this file's columns. Check them, then import it.",
    );
  const { balance } = read;
  const rows = withoutRepeats(read.rows);
  const newBalance = balance !== undefined && balanceOn(accountId, balance.on) !== balance.cents;
  const found = matchRows(accountId, rows);
  if (isReversed(accountId, found)) throw new MoneyRefusal(READ_THE_OTHER_WAY);
  if (!newBalance && !freshCount(found)) return { added: 0 };
  backUpMoney();
  return inMoneyTransaction(() => {
    const importId = addImport(accountId, text, read);
    if (balance) setBalance(accountId, balance.cents, balance.on);
    const matches = matchRows(accountId, rows);
    addRows(accountId, importId, matches);
    pairTransfers();
    return { importId, added: freshCount(matches) };
  });
}

/** Adds the new rows, and notes for every row that this import contained it. */
function addRows(accountId: number, importId: number, matches: Match[]): void {
  const categories = new Map(listRules().map((rule) => [rule.merchant, rule.category]));
  const insert = getMoneyDb().prepare(
    `INSERT INTO transactions(account_id, day, cents, description, merchant, category) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const sight = getMoneyDb().prepare(
    'INSERT INTO sightings(transaction_id, import_id, day, description, bank_id) VALUES (?, ?, ?, ?, ?)',
  );
  for (const { row, savedId } of matches) {
    const { on, cents, description, bankId } = row;
    const merchant = merchantOf(description);
    const category = categories.get(merchant) ?? null;
    const id = savedId ?? insert.run(accountId, on, cents, description, merchant, category).lastInsertRowid;
    sight.run(id, importId, on, description, bankId ?? null);
  }
}

interface ImportRow {
  id: number;
  at: number;
  account_id: number;
  balance_day: string | null;
  balance_cents: number | null;
  replaced_cents: number | null;
}

/** The next import that gave a balance of the same day, with the balance it replaced. */
const laterBalance = ({ id, account_id, balance_day }: ImportRow) =>
  getMoneyDb()
    .prepare(
      `SELECT id, replaced_cents AS replaced FROM imports
       WHERE account_id = ? AND balance_day = ? AND id > ? ORDER BY id LIMIT 1`,
    )
    .get(account_id, balance_day, id) as { id: number; replaced: number | null } | undefined;

/** Puts back the balance that the import replaced, unless a later import or you have set that day's since. */
function takeBackBalance(row: ImportRow): void {
  const { account_id, balance_day, balance_cents, replaced_cents } = row;
  if (balance_day === null || balance_cents === null) return;
  const db = getMoneyDb();
  const later = laterBalance(row);
  if (later) {
    // The later one took this import's balance for the earlier one, so it now has to go back to the one before.
    if (later.replaced === balance_cents)
      db.prepare('UPDATE imports SET replaced_cents = ? WHERE id = ?').run(replaced_cents, later.id);
  } else if (balanceOn(account_id, balance_day) === balance_cents) {
    if (replaced_cents !== null) setBalance(account_id, replaced_cents, balance_day);
    else db.prepare('DELETE FROM balances WHERE account_id = ? AND day = ?').run(account_id, balance_day);
  }
}

/** The day of the balance that undoing the import changes, if it does. */
function balanceToTakeBack(row: ImportRow): string | undefined {
  const { account_id, balance_day, balance_cents, replaced_cents } = row;
  if (balance_day === null || balance_cents === replaced_cents || laterBalance(row)) return undefined;
  return balanceOn(account_id, balance_day) === balance_cents ? balance_day : undefined;
}

/** Whether no other import contained the transaction of the sighting `s`, so that it goes with this one. */
const ONLY_ITS =
  'NOT EXISTS (SELECT 1 FROM sightings o WHERE o.transaction_id = s.transaction_id AND o.import_id <> s.import_id)';

/** How many imports the list holds. */
const IMPORTS_LISTED = 20;

/** The latest imports that undoing would still change something of, newest first. Makes no file when there is none. */
export function listImports(): ImportRecord[] {
  if (!hasMoney()) return [];
  const db = getMoneyDb();
  const count = db.prepare(
    `SELECT count(*) FILTER (WHERE ${ONLY_ITS}) AS removes, count(*) FILTER (WHERE NOT EXISTS (
       SELECT 1 FROM sightings o WHERE o.transaction_id = s.transaction_id AND o.import_id < s.import_id)) AS added
     FROM sightings s WHERE import_id = ?`,
  );
  const listed: ImportRecord[] = [];
  for (const row of db.prepare('SELECT * FROM imports ORDER BY id DESC').iterate() as Iterable<unknown>) {
    const { id, account_id: accountId, at } = row as ImportRow;
    const { added, removes } = count.get(id) as { added: number; removes: number };
    const balance = balanceToTakeBack(row as ImportRow);
    if (removes === 0 && balance === undefined) continue;
    listed.push({ id, accountId, at, added, removes, ...(balance !== undefined && { balanceOn: balance }) });
    if (listed.length === IMPORTS_LISTED) break;
  }
  return listed;
}

/**
 * Takes an import back, after a backup: its rows, but for those that another import contained too, the balance it set
 * and the columns it remembered. Says how many rows went.
 */
export function undoImport(importId: number): { removed: number } {
  if (!getMoneyDb().prepare('SELECT 1 FROM imports WHERE id = ?').get(importId)) return { removed: 0 };
  backUpMoney();
  return inMoneyTransaction(() => {
    const db = getMoneyDb();
    const row = db.prepare('SELECT * FROM imports WHERE id = ?').get(importId) as ImportRow | undefined;
    if (!row) return { removed: 0 };
    takeBackBalance(row);
    const { changes } = db
      .prepare(
        `DELETE FROM transactions WHERE id IN (SELECT transaction_id FROM sightings s WHERE import_id = ? AND ${ONLY_ITS})`,
      )
      .run(importId);
    db.prepare('DELETE FROM imports WHERE id = ?').run(importId);
    return { removed: Number(changes) };
  });
}
