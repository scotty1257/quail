import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readStatement } from '../src/money/statement';

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures/money', name), 'utf8');

/** A minimal OFX file around `transactions`. */
const ofx = (transactions: string) => `<OFX><STMTRS><BANKTRANLIST>${transactions}</BANKTRANLIST></STMTRS></OFX>`;
const transaction = (id: string, cents: string, name: string) =>
  `<STMTTRN><DTPOSTED>20260423<TRNAMT>${cents}<FITID>${id}<NAME>${name}</STMTTRN>`;

describe('an OFX statement', () => {
  it('reads the 1.x form, whose values have no closing tags', () => {
    const text = fixture('sgml.ofx');
    expect(readStatement(text)).toEqual({
      kind: 'rows',
      rows: [
        // Posted late in the evening in New York: the date stays as the bank wrote it.
        { on: '2026-04-23', cents: -2340, description: 'MARKS & SPENCER', bankId: 'A1' },
        // NAME holds 32 characters, and MEMO the whole of it.
        { on: '2026-04-28', cents: 210000, description: 'SALARY ACME LIMITED COMPANY OF LEEDS', bankId: 'A2' },
      ],
      skipped: [{ line: 30, why: expect.stringMatching(/date/) }],
      currency: 'GBP',
      balance: { cents: 182210, on: '2026-04-30' },
    });
  });

  it('reads the 2.x form, which is XML', () => {
    expect(readStatement(fixture('xml.qfx'))).toEqual({
      kind: 'rows',
      rows: [
        { on: '2026-04-23', cents: -325, description: 'COFFEE HOUSE', bankId: 'B1' },
        { on: '2026-04-24', cents: -900, description: 'BOOKSHOP' },
      ],
      skipped: [{ line: 16, why: expect.stringMatching(/currency/) }],
      currency: 'USD',
      balance: { cents: -1225, on: '2026-04-30' },
    });
  });

  it('does not trust an id the bank gave to different transactions', () => {
    const read = readStatement(ofx(transaction('0', '-1.00', 'LIDL') + transaction('0', '-2.00', 'ALDI')));
    expect(read).toMatchObject({ rows: [{ cents: -100 }, { cents: -200 }] });
    expect(JSON.stringify(read)).not.toContain('bankId');
    expect(readStatement(ofx(transaction('0', '-1.00', 'LIDL')))).not.toHaveProperty('rows.0.bankId');
  });

  it('skips an amount that is not whole cents', () => {
    const read = readStatement(ofx(transaction('1', '-1.005', 'LIDL')));
    expect(read).toMatchObject({ rows: [], skipped: [{ line: 1 }] });
  });

  it('skips a positive amount marked as a debit', () => {
    const read = readStatement(ofx(transaction('1', '1.00', 'LIDL').replace('<DTPOSTED>', '<TRNTYPE>DEBIT<DTPOSTED>')));
    expect(read).toMatchObject({ rows: [], skipped: [{ line: 1, why: expect.stringMatching(/debit/) }] });
  });

  it('refuses two accounts that share a number but not a type or bank', () => {
    const one = (bank: string, type: string) =>
      `<STMTRS><BANKACCTFROM><BANKID>${bank}<ACCTID>1234<ACCTTYPE>${type}</BANKACCTFROM></STMTRS>`;
    expect(() => readStatement(`<OFX>${one('1', 'CHECKING')}${one('1', 'SAVINGS')}</OFX>`)).toThrow(/more than one/);
    expect(() => readStatement(`<OFX>${one('1', 'CHECKING')}${one('2', 'CHECKING')}</OFX>`)).toThrow(/more than one/);
    expect(() => readStatement(`<OFX>${one('1', 'CHECKING')}${one('1', 'CHECKING')}</OFX>`)).not.toThrow();
  });

  it('refuses a file with two accounts, whose rows would be mixed', () => {
    const one = (id: string) => `<STMTRS><BANKACCTFROM><ACCTID>${id}</BANKACCTFROM></STMTRS>`;
    expect(() => readStatement(`<OFX>${one('1')}${one('2')}</OFX>`)).toThrow(/more than one account/);
    expect(() => readStatement(`<OFX>${one('1')}${one('1')}</OFX>`)).not.toThrow();
  });
});
