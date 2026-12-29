import { calendarDay, parseCents } from './cells';
import type { Read, SkippedLine, StatementRow } from './types';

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
const centsOf = (amount: string) => parseCents(amount, amount.includes(',') && !amount.includes('.') ? ',' : '.');

/** The date as the bank wrote it: the time and zone after it would only move it to another day. */
function dayOf(posted: string): string | undefined {
  const [, year, month, day] = /^(\d{4})(\d\d)(\d\d)/.exec(posted) ?? [];
  return calendarDay(Number(year), Number(month), Number(day));
}

/** NAME is cut at 32 characters, and some banks put the whole of it in MEMO. */
function descriptionOf(values: Map<string, string>): string {
  const name = values.get('NAME') ?? '';
  const memo = values.get('MEMO') ?? '';
  return (memo.startsWith(name) ? memo : name) || 'No description';
}

/** The entry as a row, or why it can't be one. */
function rowOf({ values }: Entry, currency: string | undefined): StatementRow | string {
  const on = dayOf(values.get('DTPOSTED') ?? '');
  if (!on) return "Its date can't be read.";
  const cents = centsOf(values.get('TRNAMT') ?? '');
  if (cents === undefined) return "Its amount can't be read.";
  const own = values.get('CURRENCY/CURSYM');
  if (own && own.toUpperCase() !== currency) return 'It is in another currency.';
  const bankId = values.get('FITID');
  return { on, cents, description: descriptionOf(values), ...(bankId && { bankId }) };
}

/** Takes the bank's id off rows that share one but differ: it would make all but the first look known already. */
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

/**
 * Reads both forms: OFX 1.x is SGML whose values have no closing tags, 2.x is XML. In either a value is the text behind
 * its opening tag, and only the groups are always closed.
 */
export function readOfx(text: string): Read {
  const entries: Entry[] = [];
  const accounts = new Set<string>();
  const ledger = new Map<string, string>();
  let currency: string | undefined;
  let entry: Entry | undefined;
  /** The group that gives a value below its meaning: LEDGERBAL and AVAILBAL hold the same tags. */
  let group = '';
  let line = 1;
  let counted = 0;

  for (const match of text.matchAll(/<(\/?)([A-Z0-9.]+)\s*>([^<]*)/gi)) {
    const tag = match[2]!.toUpperCase();
    if (match[1]) {
      if (tag === 'STMTTRN') entry = undefined;
      if (tag === group) group = '';
      continue;
    }
    const value = decode(match[3]!);
    if (tag === 'STMTTRN') {
      line += text.slice(counted, match.index).split('\n').length - 1;
      counted = match.index;
      entries.push((entry = { line, values: new Map() }));
    } else if (!value) {
      if (['LEDGERBAL', 'AVAILBAL', 'BANKACCTFROM', 'CCACCTFROM', 'CURRENCY', 'ORIGCURRENCY'].includes(tag))
        group = tag;
    } else if (entry) {
      const name = tag === 'CURSYM' ? `${group}/${tag}` : tag;
      if (!entry.values.has(name)) entry.values.set(name, value);
    } else if (tag === 'CURDEF') currency = value.toUpperCase();
    else if (tag === 'ACCTID' && (group === 'BANKACCTFROM' || group === 'CCACCTFROM')) accounts.add(value);
    else if (group === 'LEDGERBAL') ledger.set(tag, value);
  }
  if (accounts.size > 1)
    throw new Error(
      'This file holds more than one account. Export a file for each account and import them one by one.',
    );

  const rows: StatementRow[] = [];
  const skipped: SkippedLine[] = [];
  for (const each of entries) {
    const row = rowOf(each, currency);
    if (typeof row === 'string') skipped.push({ line: each.line, why: row });
    else rows.push(row);
  }
  const cents = centsOf(ledger.get('BALAMT') ?? '');
  const on = dayOf(ledger.get('DTASOF') ?? '');
  return {
    kind: 'rows',
    rows: withoutSharedIds(rows),
    skipped,
    ...(currency && { currency }),
    ...(cents !== undefined && on && { balance: { cents, on } }),
  };
}
