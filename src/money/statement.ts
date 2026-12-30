import { cutText } from './cells';
import { type CsvHints, readCsv } from './csv';
import { isOfx, readOfx } from './ofx';
import type { CsvMapping, Read } from './types';

/**
 * Reads a bank statement, whose text tells whether it is OFX (also QFX) or CSV. `mapping` says how to read a CSV
 * file's columns; without it they are worked out with the help of `hints`, or asked about. Throws a sentence for a file
 * it can't read safely.
 */
export function readStatement(text: string, mapping?: CsvMapping, hints?: CsvHints): Read {
  return isOfx(text) ? readOfx(text) : readCsv(text, mapping, hints);
}

/** What a payment service or a bank puts before the merchant's name. */
const PREFIX =
  /^(?:(?:SQ|SQU|TST|SP|PP|PAYPAL|SUMUP|ZETTLE|IZ)\s*\*|(?:DEBIT |CREDIT )?CARD (?:PAYMENT|PURCHASE)(?: TO| AT)?\s|(?:POS|VISA|CONTACTLESS) (?:PAYMENT|PURCHASE|DEBIT)(?: TO| AT)?\s|DIRECT DEBIT(?: PAYMENT)?(?: TO)?\s|PURCHASE AUTHORI[SZ]ED ON\s)\s*/i;

const NAMED_DAY =
  /\b(?:ON )?\d{1,2}[ -]?(?:JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUNE?|JULY?|AUG(?:UST)?|SEPT?(?:EMBER)?|OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?)(?:[ -]?(?:\d{4}|\d\d))?\b/gi;

/** A word that changes from one payment to the next: a date, a time, a card, shop or reference number, a web page. */
function isReference(word: string, index: number): boolean {
  if (/^[\d\p{P}\p{S}]+$/u.test(word)) return index > 0 || word.length > 3;
  return word.replace(/\D/g, '').length >= 4 || (index > 0 && /\.(COM|NET|ORG|CO|UK|IO)\b/i.test(word));
}

/**
 * The merchant in a statement's description, without what differs between two payments to it, so that a rule and a
 * repeating bill can go by it: `SQ *LIDL 0423 LEEDS 12/11` is `Lidl Leeds`.
 */
export function merchantOf(description: string): string {
  const plain = description.replace(/\s+/g, ' ').trim();
  const name = (nameWords(plain).join(' ') || plain)
    .toLowerCase()
    .replace(/(^|[^\p{L}\p{N}'’.])\p{L}/gu, (start) => start.toUpperCase());
  return cutText(name); // a capital can be longer than its small letter
}

/** Whether merchantOf found a name. Without one it gives the description itself, which can be a date or an account. */
export const hasName = (merchant: string): boolean => nameWords(merchant).length > 0;

const nameWords = (plain: string): string[] =>
  plain
    .replace(PREFIX, '')
    .replace(NAMED_DAY, ' ')
    .replace(/\*\S*\d\S*/g, ' ') // AMZN MKTP US*2A3BC4D5E
    .split(/[\s*]+/)
    .filter(Boolean)
    .filter((word, i) => !isReference(word, i));
