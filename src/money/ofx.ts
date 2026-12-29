import { BALANCE_ROW, calendarDay, cutText, isBalance, isTooLarge, parseCents, TOO_LARGE } from './cells';
import { MoneyRefusal } from './refusal';
import { FIRST_BALANCE_DAY, type Read, type SkippedLine, type StatementRow } from './types';

/** Reads OFX and QFX statements: text in, rows out. QFX is OFX with Quicken's own fields added. */

export const isOfx = (text: string): boolean => /<OFX\s*>/i.test(text);

/** A statement transaction's values by tag, and the line it starts on. */
interface Entry {
  line: number;
  values: Map<string, string>;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

const decode = (value: string) =>
  value
    .replace(/&(?:#(\d{1,6})|(lt|gt|quot|apos|amp));/g, (_, code, name) =>
      name ? ENTITIES[name]! : String.fromCodePoint(Number(code)),
    )
    .replace(/\s+/g, ' ')
    .trim();

/** The spec allows either decimal mark and no thousands, so a lone comma is a decimal one. */
const centsOf = (amount: string) =>
  /^[-+\d.,]+$/.test(amount)
    ? parseCents(amount, amount.includes(',') && !amount.includes('.') ? ',' : '.')
    : undefined;

/** The date as the bank wrote it: the time and zone after it would only move it to another day. */
function dayOf(posted: string): string | undefined {
  const [, year, month, day] = /^(\d{4})(\d\d)(\d\d)/.exec(posted) ?? [];
  return calendarDay(Number(year), Number(month), Number(day));
}

/** NAME is cut at 32 characters, and some banks put the whole of it in MEMO. */
function descriptionOf(values: Map<string, string>): string {
  const name = values.get('NAME') ?? '';
  const memo = values.get('MEMO') ?? '';
  return cutText(memo.startsWith(name) ? memo : name) || 'No description';
}

/** The entry as a row, or why it can't be one. */
function rowOf({ values }: Entry, currency: string | undefined): StatementRow | string {
  const on = dayOf(values.get('DTPOSTED') ?? '');
  if (!on) return "Its date can't be read.";
  const cents = centsOf(values.get('TRNAMT') ?? '');
  if (cents === undefined) return "Its amount can't be read.";
  if (isTooLarge(cents)) return TOO_LARGE;
  const own = values.get('CURRENCY/CURSYM');
  if (own && own.toUpperCase() !== currency) return 'It is in another currency.';
  if (cents > 0 && values.get('TRNTYPE')?.toUpperCase() === 'DEBIT') return 'It is marked as a debit, but is positive.';
  const description = descriptionOf(values);
  if (isBalance(description)) return BALANCE_ROW;
  const bankId = values.get('FITID');
  // Some banks fill in 0 where they have no id.
  return { on, cents, description, ...(bankId && !/^0+$/.test(bankId) && { bankId }) };
}

/** Takes the bank's id off rows that share one but differ, since it identifies none of them. */
function withoutSharedIds(rows: StatementRow[]): StatementRow[] {
  const first = new Map<string, StatementRow>();
  const shared = new Set<string>();
  for (const row of rows) {
    if (!row.bankId) continue;
    const other = first.get(row.bankId);
    if (!other) first.set(row.bankId, row);
    else if (JSON.stringify(other) !== JSON.stringify(row)) shared.add(row.bankId);
  }
  return rows.map(({ bankId, ...row }) => (bankId && !shared.has(bankId) ? { ...row, bankId } : row));
}

/** The groups that give the values in them their meaning: LEDGERBAL and AVAILBAL hold the same tags. */
const ACCOUNT_GROUPS = ['BANKACCTFROM', 'CCACCTFROM', 'INVACCTFROM'];
const GROUPS = [...ACCOUNT_GROUPS, 'LEDGERBAL', 'AVAILBAL', 'CURRENCY', 'ORIGCURRENCY'];

/** What tells two accounts apart: a bank can give its checking and savings account one number. */
const accountKey = (values: Map<string, string>) =>
  JSON.stringify(['BANKID', 'ACCTID', 'ACCTTYPE'].map((tag) => values.get(tag)?.toUpperCase()));

/** The balance the statement gives, or why it is left out; undefined when it gives none that can be read. */
function balanceOf(ledger: Map<string, string>): { cents: number; on: string } | string | undefined {
  const cents = centsOf(ledger.get('BALAMT') ?? '');
  const on = dayOf(ledger.get('DTASOF') ?? '');
  if (cents === undefined || !on) return undefined;
  if (isTooLarge(cents)) return TOO_LARGE;
  if (on < FIRST_BALANCE_DAY) return 'It is a balance from before 1970, which quail does not keep.';
  return { cents, on };
}

/**
 * Reads both forms: OFX 1.x is SGML whose values have no closing tags, 2.x is XML. In either a value is the text behind
 * its opening tag, and only the groups are always closed.
 */
export function readOfx(text: string): Read {
  const entries: Entry[] = [];
  const accounts: Map<string, string>[] = [];
  const ledger = new Map<string, string>();
  let currency: string | undefined;
  let entry: Entry | undefined;
  let group = '';
  let ledgerLine = 1;
  let line = 1;
  let counted = 0;
  const lineAt = (index: number) => {
    line += text.slice(counted, index).split('\n').length - 1;
    counted = index;
    return line;
  };

  for (const match of text.matchAll(/<(\/?)([A-Z0-9.]+)\s*>([^<]*)/gi)) {
    const tag = match[2]!.toUpperCase();
    if (match[1]) {
      if (tag === 'STMTTRN') entry = undefined;
      if (tag === group) group = '';
      continue;
    }
    const value = decode(match[3]!);
    if (tag === 'STMTTRN') {
      entries.push((entry = { line: lineAt(match.index), values: new Map() }));
    } else if (!value) {
      if (GROUPS.includes(tag)) group = tag;
      if (ACCOUNT_GROUPS.includes(tag)) accounts.push(new Map());
      if (tag === 'LEDGERBAL') ledgerLine = lineAt(match.index);
    } else if (entry) {
      const name = tag === 'CURSYM' ? `${group}/${tag}` : tag;
      if (!entry.values.has(name)) entry.values.set(name, value);
    } else if (tag === 'CURDEF') currency = value.toUpperCase();
    else if (ACCOUNT_GROUPS.includes(group)) accounts.at(-1)!.set(tag, value);
    else if (group === 'LEDGERBAL') ledger.set(tag, value);
  }
  if (new Set(accounts.map(accountKey)).size > 1)
    throw new MoneyRefusal(
      'This file holds more than one account. Export a file for each account and import them one by one.',
    );

  const rows: StatementRow[] = [];
  const skipped: SkippedLine[] = [];
  for (const each of entries) {
    const row = rowOf(each, currency);
    if (typeof row === 'string') skipped.push({ line: each.line, why: row });
    else rows.push(row);
  }
  const balance = balanceOf(ledger);
  if (typeof balance === 'string') skipped.push({ line: ledgerLine, why: balance });
  return {
    kind: 'rows',
    rows: withoutSharedIds(rows),
    skipped,
    ...(currency && { currency }),
    ...(typeof balance === 'object' && { balance }),
  };
}
