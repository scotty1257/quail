import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCents } from '../src/money/cells';
import { merchantOf, readStatement } from '../src/money/statement';
import type { CsvMapping, Read } from '../src/money/types';

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures/money', name), 'utf8');
const csv = (...lines: string[]) => lines.join('\n');

function rowsOf(read: Read) {
  if (read.kind !== 'rows') throw new Error(`asked about ${read.about}`);
  return read;
}
function askOf(read: Read) {
  if (read.kind !== 'ask') throw new Error('did not ask');
  return read;
}
const short = (read: Read) => rowsOf(read).rows.map((r) => [r.on, r.cents, r.description]);

describe('parseCents', () => {
  it.each([
    ['12.50', '.', 1250],
    ['(12.50)', '.', -1250],
    ['-12.50', '.', -1250],
    ['12.50-', '.', -1250],
    ['\u221212.50', '.', -1250],
    ['+12.5', '.', 1250],
    ['1.234,56', ',', 123456],
    ['1\u00a0234,56', ',', 123456],
    ["1'234.50", '.', 123450],
    ['£1,234.56', '.', 123456],
    ['-£5', '.', -500],
    ['(£ 5.00)', '.', -500],
    ['GBP 5.00', '.', 500],
    ['1,234', '.', 123400],
    ['.50', '.', 50],
    ['12.5000', '.', 1250],
    ['0.29', '.', 29],
  ] as const)('reads %s with %s as %i', (text, decimal, cents) => {
    expect(parseCents(text, decimal)).toBe(cents);
  });

  it.each([
    ['', '.'],
    ['-', '.'],
    ['twelve', '.'],
    ['12.345', '.'],
    ['1,23', '.'],
    ['1,2345', '.'],
    ['12.50', ','],
    ['(-5.00)', '.'],
    ['-5.00-', '.'],
    ['1.2.3', '.'],
    ['REF 123', '.'],
    ['99999999999999999', '.'],
  ] as const)('does not read %j with %s', (text, decimal) => {
    expect(parseCents(text, decimal)).toBeUndefined();
  });

  it('has no negative zero', () => {
    expect(Object.is(parseCents('-0.00', '.'), 0)).toBe(true);
  });
});

describe('a CSV statement', () => {
  it('reads commas, and quotes holding commas, quotes and newlines', () => {
    const read = rowsOf(readStatement(fixture('comma.csv')));
    expect(short(read)).toEqual([
      ['2026-04-23', -2340, 'LIDL GB LEEDS'],
      ['2026-04-24', -450, 'BAKERY, CAFE & SONS'],
      ['2026-04-25', -125000, 'TRANSFER REF "RENT"'],
      ['2026-04-28', 210000, 'SALARY ACME LTD'],
    ]);
    expect(read.skipped).toEqual([]);
    expect(read.mapping).toEqual({
      date: 0,
      description: [1],
      dateOrder: 'ymd',
      decimal: '.',
      amount: { column: 2, flip: false },
    });
  });

  it('reads semicolons and decimal commas', () => {
    expect(short(readStatement(fixture('semicolon.csv')))).toEqual([
      ['2026-04-23', -1250, 'CAFÉ MÜLLER'],
      ['2026-04-24', -123456, 'LANDLORD'],
    ]);
  });

  it('reads tabs, a byte order mark and Windows line ends', () => {
    expect(short(readStatement(`\ufeff${fixture('tab.tsv').replaceAll('\n', '\r\n')}`))).toEqual([
      ['2026-04-23', -325, 'COFFEE, LARGE'],
      ['2026-04-24', 90000, 'PAYROLL'],
    ]);
  });

  it('finds the header below other lines, and reads separate columns for paid out and paid in', () => {
    const read = rowsOf(readStatement(fixture('preamble.csv')));
    expect(short(read)).toEqual([
      ['2026-04-23', -2340, 'LIDL'],
      ['2026-04-24', 123456, 'SALARY'],
    ]);
    expect(read.mapping?.amount).toEqual({ debit: 3, credit: 4 });
    expect(read.skipped.map((s) => s.line)).toEqual([8, 9]);
  });

  it('takes money out as negative when its own column has a minus too', () => {
    const text = csv('Date,Description,Debit,Credit', '2026-04-23,LIDL,-23.40,', '2026-04-24,SALARY,0.00,10.00');
    expect(rowsOf(readStatement(text)).rows.map((r) => r.cents)).toEqual([-2340, 1000]);
  });

  it('turns the amounts of a card file round when its purchases are positive', () => {
    const read = rowsOf(readStatement(fixture('card.csv')));
    expect(read.mapping?.amount).toEqual({ column: 2, flip: true });
    expect(read.rows.map((r) => r.cents)).toEqual([-2340, -320, 15000, -1200]);
  });

  it('asks when nothing tells whether positive amounts are purchases', () => {
    const ask = askOf(readStatement(csv('Date,Description,Amount', '25/04/2026,LIDL,23.40', '26/04/2026,CAFE,3.20')));
    expect(ask).toMatchObject({ about: 'columns', guess: { date: 0, description: [1], dateOrder: 'dmy' } });
  });

  it('asks when a small card file has as many payments as purchases', () => {
    const text = csv('Date,Description,Amount', '25/04/2026,LIDL,23.40', '26/04/2026,AUTOPAY,-150.00');
    expect(askOf(readStatement(text)).about).toBe('columns');
  });

  it('asks when both signs occur and nothing tells which is spending', () => {
    const text = csv(
      'Date,Description,Amount',
      '2026-04-23,AUTOPAY,-150.00',
      '2026-04-24,AUTOPAY,-50.00',
      '2026-04-25,LIDL,20.00',
    );
    expect(askOf(readStatement(text)).about).toBe('columns');
    expect(askOf(readStatement(text, undefined, { kind: 'card' })).about).toBe('columns');
    // A bank account's statement writes money out with a minus.
    expect(rowsOf(readStatement(text, undefined, { kind: 'checking' })).rows.map((r) => r.cents)).toEqual([
      -15000, -5000, 2000,
    ]);
  });

  it("asks when the file's own rows go against the kind of account", () => {
    const text = csv('Date,Description,Amount', '2026-04-23,SALARY,-900.00', '2026-04-24,LIDL,20.00');
    expect(askOf(readStatement(text, undefined, { kind: 'checking' })).about).toBe('columns');
  });

  it('asks about a card file with one sign only, which could hold payments alone', () => {
    const text = csv('Date,Description,Amount', '2026-04-23,AUTOPAY,-150.00');
    expect(askOf(readStatement(text, undefined, { kind: 'card' })).about).toBe('columns');
  });

  it('says that the sign is what it asks about, and only then', () => {
    const card = csv('Date,Description,Amount', '2026-04-23,SHOE SHOP,40.00', '2026-04-24,DIRECTPAY,-500.00');
    expect(askOf(readStatement(card, undefined, { kind: 'card' }))).toMatchObject({ about: 'columns', sign: true });
    // The amount column is not known either, so neither is its sign.
    const unclear = csv('When,Foo,Bar,One,Two', '2026-04-23,LIDL,FOOD,-1.00,99.00');
    expect(askOf(readStatement(unclear, undefined, { kind: 'checking' }))).toMatchObject({ sign: true });
    expect(askOf(readStatement(fixture('ambiguous-dates.csv')))).not.toHaveProperty('sign');
    const pair = csv('Date;Description;Debit;Credit', '2026-04-23;A;1,50;', '2026-04-24;B;;1.50');
    expect(askOf(readStatement(pair))).not.toHaveProperty('sign');
  });

  it('shows a row with an amount beside the question about the sign', () => {
    const empty = Array.from({ length: 6 }, () => '2026-04-23,OPENING BALANCE,900.00');
    const text = csv('Date,Description,Amount', ...empty, '2026-04-24,LIDL,20.00');
    expect(askOf(readStatement(text, undefined, { kind: 'card' })).sample).toContainEqual([
      '2026-04-24',
      'LIDL',
      '20.00',
    ]);
  });

  it('leaves the balance lines out beside the question about the sign, and only there', () => {
    // The description of the first line is no word for a balance: only its type says that it is one.
    const lines = ['03/04/2026,Everyday account,Opening balance,900.00', '04/04/2026,LIDL,Purchase,20.00'];
    const text = csv('Date,Description,Type,Amount', ...lines);
    const cells = lines.map((line) => line.split(','));
    expect(askOf(readStatement(text, undefined, { kind: 'card' }))).toMatchObject({ sign: true, sample: [cells[1]] });
    const signed = text.replace('20.00', '-20.00');
    const dates = askOf(readStatement(signed, undefined, { kind: 'checking' }));
    expect(dates.about).toBe('dateOrder');
    expect(dates.sample[0]).toEqual(cells[0]);
  });

  it('skips a row with a fee in a column of its own', () => {
    const text = csv('Date,Description,Amount,Fee', '2026-04-23,LIDL,-10.00,0.50', '2026-04-24,ALDI,-2.00,0.00');
    const read = rowsOf(readStatement(text));
    expect(read.rows.map((r) => r.cents)).toEqual([-200]);
    expect(read.skipped).toEqual([{ line: 2, why: expect.stringMatching(/fee/) }]);
  });

  it.each(['Fee Amount', 'Fee charged', 'Commission amount', 'Bank charges amount', 'Fee amount in account currency'])(
    'knows %s as a fee',
    (header) => {
      const charged = ['0.50', '0.5012', '-£1.00', '(2)', 'US$0.50', '1.50 DR', '0.50 GBP'].map(
        (fee) => `2026-04-23,A,-10.00,${fee}`,
      );
      const free = ['', '-', '0', '£0.00', '0,00', 'waived', '2026-04-24', '24 Apr', 'US$0.00', '0.00 DR'].map(
        (fee) => `2026-04-26,D,-1.00,"${fee}"`,
      );
      const read = rowsOf(readStatement(csv(`Date,Description,Amount,${header}`, ...charged, ...free)));
      expect(read.rows.map((r) => r.cents)).toEqual(free.map(() => -100));
      expect(read.skipped.map((s) => s.line)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    },
  );

  it('takes no mapped column for a fee, nor one whose cells are dates or words', () => {
    const text = csv(
      'Date,Charge date,Charge description,Charge amount,Fee type,Charge card,Fee currency',
      '2026-04-23,2026-04-24,LIDL,-1.00,none,Visa,GBP',
    );
    const mapping: CsvMapping = {
      date: 0,
      description: [2],
      dateOrder: 'ymd',
      decimal: '.',
      amount: { column: 3, flip: false },
    };
    expect(rowsOf(readStatement(text, mapping)).rows).toHaveLength(1);
  });

  describe('that is an ordinary one', () => {
    const rows = ['2026-04-23,A,-1.00', '2026-04-24,B,-2.00'];
    const files: Record<string, string[]> = {
      plain: ['Date,Description,Amount', ...rows],
      'extra commas': ['Date,Description,Amount', ...rows.map((row) => `${row},`)],
      'no header': rows,
      'balance line first': ['Date,Description,Amount', '2026-04-22,Opening balance,9.00', ...rows],
      'balance line last': ['Date,Description,Amount', ...rows, '2026-04-30,Closing balance,6.00'],
      'balance line without the extra commas of the others': [
        'Date,Description,Amount',
        ...rows.map((row) => `${row},`),
        '2026-04-30,Closing balance,6.00',
      ],
      'decimal commas': ['Date;Description;Amount', '2026-04-23;A;-1,00', '2026-04-24;B;-2,00'],
      tabs: ['Date\tDescription\tAmount', ...rows.map((row) => row.replaceAll(',', '\t'))],
      'debit and credit': ['Date,Description,Debit,Credit', '2026-04-23,A,1.00,', '2026-04-24,B,2.00,'],
      'extra commas and a balance line with more': [
        'Date,Description,Amount',
        ...rows.map((row) => `${row},`),
        '2026-04-30,Closing balance,,6.00,',
      ],
      'a balance word in the memo': ['Date,Description,Amount,Memo', `${rows[0]},Balance`, `${rows[1]},`],
      'dashes for no currency': ['Date,Description,Amount,Currency', `${rows[0]},-`, `${rows[1]},n/a`],
      'empty ends left out': ['Date,Description,Amount,Check', ...rows],
      'one transaction between two balances': [
        'Date,Description,Amount,Balance',
        '2026-04-20,Opening balance,,100.00,',
        '2026-04-21,A,-1.00,99.00,',
        '2026-04-22,Closing balance,,99.00,',
      ],
    };
    it.each(Object.entries(files))('reads it whole: %s', (name, lines) => {
      const read = rowsOf(readStatement(csv(...lines), undefined, { kind: 'checking' }));
      expect(read.rows.map((r) => r.cents)).toEqual(name.startsWith('one ') ? [-100] : [-100, -200]);
      expect(read.skipped.filter((s) => !/balance/.test(s.why))).toEqual([]);
    });

    const debits = ['2026-04-21,A,1.00', '2026-04-22,B,2.00'];
    const credits = ['2026-04-23,PAY,,50.00', '2026-04-24,GIFT,,5.00'];
    it.each([
      [debits, credits.slice(1), [-100, -200, 500]],
      [debits.slice(1), credits, [-200, 5000, 500]],
      [debits, credits, [-100, -200, 5000, 500]],
    ])('reads it whole: debits without the empty credit cell', (out, into, cents) => {
      const read = rowsOf(readStatement(csv('Date,Description,Debit,Credit', ...out, ...into)));
      expect([read.rows.map((r) => r.cents), read.skipped]).toEqual([cents, []]);
    });
  });

  describe('whose lines differ in length', () => {
    const cents = (...lines: string[]) =>
      rowsOf(readStatement(csv(...lines), undefined, { kind: 'checking' })).rows.map((r) => r.cents);
    const skipped = (...lines: string[]) =>
      rowsOf(readStatement(csv(...lines), undefined, { kind: 'checking' })).skipped.map((s) => s.line);
    const BARE = 'Date,Description,Amount';
    const CHECK = 'Date,Description,Amount,Check';
    const CLOSING = '2026-04-30,Closing balance,94.00';

    it('reads rows with an extra comma above a balance line, with a header or without', () => {
      const rows = ['2026-04-23,A,-1.00,', '2026-04-24,B,-2.00,'];
      expect(cents(BARE, ...rows, CLOSING)).toEqual([-100, -200]);
      expect(cents(...rows, CLOSING)).toEqual([-100, -200]);
      const [balance] = rowsOf(readStatement(csv(BARE, ...rows, CLOSING), undefined, { kind: 'checking' })).skipped;
      expect(balance).toEqual({ line: 4, why: expect.stringMatching(/balance/) });
    });

    it('reads a first row without the extra comma of the others', () => {
      expect(cents('2026-04-23,A,-1.00', '2026-04-24,B,-2.00,', '2026-04-25,C,-3.00,')).toEqual([-100, -200, -300]);
    });

    it('refuses a single transaction longer than the header, which nothing can be compared with', () => {
      for (const lines of [
        [BARE, '2026-04-23,A,-1.00,'],
        [CHECK, '2026-04-23,TEA, 5,-2.00,'],
        ['Date,Description,Check,Amount,Memo', '2026-04-23,RENT,,-1,234.56,'],
        [CHECK, '2026-04-23,TEA, 5,-2.00,', '2026-04-30,Closing balance,94.00,'],
        // The balance line is as long, but by a comma of its own and not by an empty cell.
        [
          'Date,Description,Debit,Credit,Balance',
          '2026-04-23,LOAN,,2,182.23,',
          '2026-04-30,Closing balance, APRIL,,,90.00',
        ],
      ])
        expect(() => cents(...lines)).toThrow(/more columns than the header/);
    });

    it('skips lines longer than the header unless every transaction is, by as many empty cells', () => {
      const pair = 'Date,Description,Check Number,Debit,Credit';
      const lines = [pair, '2026-04-21,A,,1.00,', '2026-04-22,PAY,,,50.00', '2026-04-23,AMZN, SEATTLE,,12.50,'];
      expect([cents(...lines), skipped(...lines)]).toEqual([[-100, 5000], [4]]);
      const early = ['Date,Amount,Description,Memo', '2026-04-21,-5.00,A,', '2026-04-23,-1,234.56,RENT,'];
      expect([cents(...early), skipped(...early)]).toEqual([[-500], [3]]);
      const filled = [BARE, '2026-04-23,A,-1.00,', '2026-04-24,TEA, 5,-2.00'];
      expect([cents(...filled), skipped(...filled)]).toEqual([[-100], [3]]);
    });

    it('takes the fewest extra empty cells for the habit of the file, and skips the longer lines', () => {
      const lines = [BARE, '2026-04-21,A,-1.00,', '2026-04-22,B,-2.00,', '2026-04-23,C, x,-3.00,'];
      expect([cents(...lines), skipped(...lines)]).toEqual([[-100, -200], [4]]);
      const some = [...lines.slice(0, 3), '2026-04-23,C,-3.00'];
      expect([cents(...some), skipped(...some)]).toEqual([[-300], [2, 3]]);
    });

    it.each(['LOAN, CAR,', 'LOAN,note'])('flags a file in which %s has more cells than the header', (rest) => {
      const lines = ['Date,Amount,Description,Memo', '2026-04-21,-1,234.56,RENT,', `2026-04-22,-1,100.00,${rest}`];
      const read = rowsOf(readStatement(csv(...lines), undefined, { kind: 'checking' }));
      // The first line is shifted too, which only the flag can tell.
      expect([read.rows.map((row) => row.cents), read.skipped.map((s) => s.line), read.uneven]).toEqual([
        [-100],
        [3],
        true,
      ]);
    });

    it('skips a line with text in a debit or credit cell', () => {
      const pair = 'Date,Description,Debit,Credit';
      const good = ['2026-04-21,A,1.00,', '2026-04-22,B,2.00,'];
      expect(skipped(pair, ...good, '2026-04-23,AMZN, SEATTLE,12.50')).toEqual([4]);
      // Alone it must not make Credit the only amount column.
      expect(askOf(readStatement(csv(pair, '2026-04-23,AMZN, SEATTLE,12.50'))).about).toBe('columns');
    });

    it('reads rows that leave out an empty end', () => {
      expect(cents(CHECK, '2026-04-23,A,-1.00', '2026-04-24,B,-2.00,', '2026-04-25,C,-3.00,')).toEqual([
        -100, -200, -300,
      ]);
      expect(cents(CHECK, '2026-04-23,A,-1.00')).toEqual([-100]);
    });

    it('reads short and full rows that fill a balance column, but not longer ones among them', () => {
      const header = 'Date,Description,Amount,Balance,Notes';
      expect(cents(header, '2026-04-23,A,-1.00,99.00', '2026-04-24,B,-2.00,97.00,gift')).toEqual([-100, -200]);
      expect(
        cents(header, '2026-04-23,A,-1.00,99.00', '2026-04-24,B,-2.00,97.00', '2026-04-25,C,-3.00,94.00,gift'),
      ).toEqual([-100, -200, -300]);
      const full = 'Date,Description,Amount,Balance';
      expect(cents(full, '2026-04-23,A,-1.00,99.00', '2026-04-24,B,-2.00,97.00,', '2026-04-25,C,-3.00,94.00,')).toEqual(
        [-100],
      );
    });

    it('still skips shifted rows, be they long, full or short, one or most', () => {
      const good = ['2026-04-24,B,-2.00,', '2026-04-25,C,-3.00,'];
      expect(skipped(CHECK, '2026-04-23,TEA, 5,-2.00,', ...good)).toEqual([2]);
      expect(skipped(CHECK, '2026-04-23,TEA, 5,-2.00,', '2026-04-23,TEA, 6,-2.00,', good[0]!)).toEqual([2, 3]);
      const wide = good.map((row) => `${row},`);
      expect(skipped(`${CHECK},Notes`, '2026-04-23,TEA, 5,-2.00', ...wide)).toEqual([2]);
      const paid = 'Date,Description,Paid out,Paid in';
      expect(skipped(paid, '2026-04-23,TEA, 5,2.00,', '2026-04-24,B,3.00,')).toEqual([2]);
    });

    it('flags a file whose lines leave out their empty ends, where a shifted line does not show', () => {
      const uneven = (...lines: string[]) =>
        rowsOf(readStatement(csv(...lines), undefined, { kind: 'checking' })).uneven;
      const early = 'Date,Amount,Description,Memo';
      const pair = 'Date,Description,Check Number,Debit,Credit';
      expect(uneven(early, '2026-04-23,-1395.89,A', '2026-04-24,-2,225.18,C')).toBe(true);
      expect(uneven(pair, '2026-04-23,A,,2667.72', '2026-04-24,D, LEEDS,,727.81')).toBe(true);
      expect(uneven(CHECK, '2026-04-23,A,-1.00', '2026-04-24,B,-2.00')).toBe(true);
      expect(uneven('2026-04-23,A,-1.00', '2026-04-24,B,-2.00,')).toBe(true);

      const even = ['2026-04-23,A,-1.00', '2026-04-24,B,-2.00'];
      const extra = even.map((row) => `${row},`);
      expect(uneven(BARE, ...even)).toBeUndefined();
      expect(uneven(...even)).toBeUndefined();
      expect(uneven(BARE, ...extra)).toBeUndefined();
      expect(uneven(BARE, ...extra, CLOSING, 'Total,-3.00')).toBeUndefined();
    });

    it('skips a short row that lacks a column it needs', () => {
      expect(skipped('Date,Amount,Description', '2026-04-23,-1.00', '2026-04-24,-2.00,B')).toEqual([2]);
    });
  });

  it('skips a row that an unquoted comma shifted', () => {
    const good = '2026-04-24,ALDI,-3.00,';
    const read = rowsOf(readStatement(csv('Date,Description,Amount,Check', '2026-04-23,TEA, 5,-2.00,', good)));
    expect(read.rows.map((r) => r.cents)).toEqual([-300]);
    expect(read.skipped).toEqual([{ line: 2, why: expect.stringMatching(/columns/) }]);
    const bare = rowsOf(
      readStatement(csv('2026-04-23,TEA, 5,-2.00', '2026-04-24,ALDI,-3.00', '2026-04-25,LIDL,-4.00')),
    );
    expect([bare.rows.map((r) => r.cents), bare.skipped.map((s) => s.line)]).toEqual([[-300, -400], [1]]);
  });

  it('skips a shifted row that is as wide as the header, where the others leave out an empty end', () => {
    const text = csv(
      'Date,Description,Amount,Check',
      '2026-04-23,TEA, 5,-2.00',
      '2026-04-24,A,-3.00',
      '2026-04-25,B,-4.00',
    );
    const read = rowsOf(readStatement(text, undefined, { kind: 'checking' }));
    expect([read.rows.map((r) => r.cents), read.skipped.map((l) => l.line)]).toEqual([[-300, -400], [2]]);
  });

  it('reads rows that all end in one more delimiter than the header', () => {
    const text = csv('Date,Description,Amount', '2026-04-23,LIDL,-1.00,', '2026-04-24,ALDI,-2.00,');
    expect(rowsOf(readStatement(text)).rows.map((r) => r.cents)).toEqual([-100, -200]);
  });

  it.each([
    'Opening balance',
    'CLOSING BALANCE 30 APR',
    'Balance brought forward',
    'BALANCE C/F',
    'BALANCE FORWARD',
    'Balance b/fwd',
    'Bal b/f',
    'B/F',
    'Opening Bal',
    'BALANCE',
    'Balance as of 30 Apr',
    'Beginning balance as of 12/01/2026',
    'Closing ledger balance',
    'STATEMENT BALANCE',
    'Available balance',
    'Final balance',
    'Closing balance 94.00',
    'Opening balance:',
    'Closing balance: 94.00',
    'Opening balance GBP',
    'Opening balance April 2026',
    'Closing Balance (30 Apr)',
    'OPENING BALANCE 01APR26',
    'Balance brought forward from last statement',
    'Previous balance from last statement',
    'Total balance',
    'Your closing balance',
    'Balance fwd',
    'Brought fwd',
    'Previous statement balance',
    'Opening ledger balance',
    'Opening available balance',
    'Opening account balance',
    'Beginning ledger balance',
    'Ending statement balance',
    'Statement opening balance',
    'Account opening balance',
    'Your opening balance',
    'The balance on your account at 30th April 2026',
    'Last statement balance: £94.00 CR',
    'Statement balance US$94.00',
    'Next page balance EUR',
    'Balance carried down',
    'Bal c/d',
    'Balance brought fwd HSBC',
  ])('skips %s', (row) => {
    const read = rowsOf(readStatement(csv('Date,Description,Amount', `2026-04-23,${row},-9.00`, '2026-04-24,A,-1.00')));
    expect(read.rows.map((r) => r.cents)).toEqual([-100]);
    expect(read.skipped).toEqual([{ line: 2, why: expect.stringMatching(/balance/) }]);
  });

  it.each(['Type', 'Transaction type', 'Trans type', 'Trans. type'])('skips a balance named under %s', (header) => {
    const text = csv(
      `Date,${header},Description,Amount`,
      '2026-04-21,Opening balance,Main account,500.00',
      '2026-04-22,Card,A,-1.00',
    );
    const read = rowsOf(readStatement(text, undefined, { kind: 'checking' }));
    expect([read.rows.map((r) => r.cents), read.skipped.map((s) => s.line)]).toEqual([[-100], [2]]);
  });

  it.each([
    'NEW BALANCE LEEDS',
    'NEW BALANCE',
    'BALANCE TRANSFER',
    'CREDIT BALANCE REFUND',
    'BALANCE YOGA STUDIO',
    'BALANCE DUE PLUMBER',
    'STATEMENT PRINT FEE',
  ])('keeps %s', (name) => {
    const text = csv('Date,Description,Amount', `2026-04-23,${name},-9.00`);
    expect(rowsOf(readStatement(text)).rows).toHaveLength(1);
  });

  describe('with a balance named outside the description', () => {
    const EARLY = 'Date,Amount,Description,Memo,Ref';
    const good = ['2026-04-21,-5.00,A,x,r1', '2026-04-22,-6.00,B,y,r2'];
    const read = (...lines: string[]) => rowsOf(readStatement(csv(...lines), undefined, { kind: 'checking' }));
    const balance = (line: number) => ({ line, why: expect.stringMatching(/balance/) });

    it.each(['1,234.56', '1,234.56 CR', '1,', '1,-', '1,n/a'])(
      'skips the line when the description holds no text: %s',
      (amount) => {
        const { rows, skipped, uneven } = read(EARLY, ...good, `2026-04-23,${amount},Closing balance`);
        expect([rows.map((r) => r.cents), skipped, uneven]).toEqual([[-500, -600], [balance(4)], undefined]);
      },
    );

    it('skips it beside an empty description', () => {
      const lines = ['2026-04-21,Opening balance,,500.00', '2026-04-22,Card,A,-1.00'];
      const { rows, skipped } = read('Date,Transaction,Description,Amount', ...lines);
      expect([rows.map((r) => r.cents), skipped]).toEqual([[-100], [balance(2)]]);
    });

    it('reads the line when the description is text', () => {
      expect(read(EARLY, ...good, '2026-04-23,-7.00,C,Statement balance,r3').rows.map((r) => r.cents)).toEqual([
        -500, -600, -700,
      ]);
    });

    it('goes by the description that a mapping names, not by the header', () => {
      const mapping: CsvMapping = {
        date: 0,
        description: [3],
        dateOrder: 'ymd',
        decimal: '.',
        amount: { column: 1, flip: false },
      };
      const text = csv(EARLY, '2026-04-21,-5.00,Closing balance,A,r1', '2026-04-22,-6.00,B,Closing balance,r2');
      expect(rowsOf(readStatement(text, mapping)).rows.map((r) => r.cents)).toEqual([-500]);
    });
  });

  it('refuses unsigned amounts whose direction is in another column', () => {
    const text = csv('Date,Description,Type,Amount', '25/04/2026,LIDL,Debit,23.40', '26/04/2026,SALARY,Credit,900.00');
    expect(() => readStatement(text)).toThrow(/OFX or QFX/);
  });

  it('asks which comes first when every date could be day-first or month-first', () => {
    const ask = askOf(readStatement(fixture('ambiguous-dates.csv')));
    expect(ask).toEqual({
      kind: 'ask',
      about: 'dateOrder',
      header: ['Date', 'Description', 'Amount'],
      sample: [
        ['03/04/2026', 'LIDL LEEDS', '-23.40'],
        ['05/04/2026', 'COFFEE HOUSE', '-3.20'],
      ],
      guess: { date: 0, description: [1], decimal: '.', amount: { column: 2, flip: false } },
    });
  });

  it('shows a line whose date differs by the order, however far down it is', () => {
    const same = Array.from({ length: 8 }, () => '05/05/2026,LIDL,-1.00');
    const { sample } = askOf(readStatement(csv('Date,Description,Amount', ...same, '03/04/2026,ALDI,-2.00')));
    expect(sample).toHaveLength(6);
    expect(sample.at(-1)).toEqual(['03/04/2026', 'ALDI', '-2.00']);
    // Day first and year first are one day for 05/06/05, so that line doesn't tell.
    const short = Array.from({ length: 5 }, () => '05/06/05,LIDL,-1.00');
    const asked = askOf(readStatement(csv('Date,Description,Amount', ...short, '03/04/05,ALDI,-2.00')));
    expect(asked.sample.at(-1)).toEqual(['03/04/05', 'ALDI', '-2.00']);
  });

  it('asks when two-digit parts could be the year first', () => {
    const text = csv('Date,Description,Amount', '26/04/23,LIDL,-1.00', '26/04/24,ALDI,-2.00');
    expect(askOf(readStatement(text)).about).toBe('dateOrder');
    const mapping = { date: 0, description: [1], decimal: '.', amount: { column: 2, flip: false } } as const;
    const on = (dateOrder: CsvMapping['dateOrder']) =>
      rowsOf(readStatement(text, { ...mapping, description: [1], dateOrder })).rows.map((r) => r.on);
    expect(on('ymd')).toEqual(['2026-04-23', '2026-04-24']);
    expect(on('dmy')).toEqual(['2023-04-26', '2024-04-26']);
  });

  it('is not settled as year-first by a day that does not exist', () => {
    const text = csv('Date,Description,Amount', '25/04/26,LIDL,-1.00', '31/02/26,ALDI,-2.00');
    expect(askOf(readStatement(text)).about).toBe('dateOrder');
  });

  it('is settled for two-digit years when only month-first fits', () => {
    const text = csv('Date,Description,Amount', '04/25/26,LIDL,-1.00');
    expect(rowsOf(readStatement(text)).rows[0]?.on).toBe('2026-04-25');
  });

  it('is settled by one date that can only be day-first', () => {
    const read = readStatement(`${fixture('ambiguous-dates.csv')}25/04/2026,TEA,-1.00\n`);
    expect(rowsOf(read).rows.map((r) => r.on)).toEqual(['2026-04-03', '2026-04-05', '2026-04-25']);
  });

  it('reads with the answer it is given', () => {
    const mapping: CsvMapping = {
      date: 0,
      description: [1],
      decimal: '.',
      amount: { column: 2, flip: false },
      dateOrder: 'mdy',
    };
    const read = rowsOf(readStatement(fixture('ambiguous-dates.csv'), mapping));
    expect(read.rows.map((r) => r.on)).toEqual(['2026-03-04', '2026-05-04']);
    expect(read.mapping).toEqual(mapping);
  });

  it('lists every line it could not read, with its number and without its text', () => {
    const read = rowsOf(readStatement(fixture('unreadable-lines.csv')));
    expect(read.rows.map((r) => r.description)).toEqual(['LIDL LEEDS', 'LAST ONE']);
    expect(read.skipped.map((s) => s.line)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(read.skipped.map((s) => s.why).join(' ')).not.toMatch(/COFFEE|twelve|TEA|99999/);
  });

  it('counts lines, not records, after a quoted newline', () => {
    const text = csv('Date,Description,Amount', '2026-04-23,"A\nB",-1.00', 'nonsense,C,-1.00');
    expect(rowsOf(readStatement(text)).skipped.map((s) => s.line)).toEqual([4]);
  });

  it('loses no line to a quote that is never closed', () => {
    const text = csv('Date,Description,Amount', '2026-04-23,"LIDL,-1.00', '2026-04-24,"ALDI",-2.00');
    expect(rowsOf(readStatement(text)).rows.map((r) => r.cents)).toEqual([-100, -200]);
  });

  it('asks about the columns when the header and the cells do not tell', () => {
    const text = csv('When,Foo,Bar,One,Two', '2026-04-23,LIDL,FOOD,-1.00,99.00', '2026-04-24,ALDI,FOOD,-2.00,97.00');
    const ask = askOf(readStatement(text));
    expect(ask.about).toBe('columns');
    expect(ask.guess).toEqual({ date: 0, dateOrder: 'ymd' });
  });

  it('reads a file without a header when its cells leave no doubt', () => {
    expect(short(readStatement(csv('25/04/2026,LIDL,-23.40', '26/04/2026,SALARY,900.00')))).toEqual([
      ['2026-04-25', -2340, 'LIDL'],
      ['2026-04-26', 90000, 'SALARY'],
    ]);
  });

  it('asks when the amounts mix decimal commas and decimal points', () => {
    const text = csv('Date;Description;Amount', '2026-04-23;LIDL;-1,50', '2026-04-24;ALDI;-1.50');
    expect(askOf(readStatement(text)).guess.decimal).toBeUndefined();
  });

  describe('and its currency', () => {
    const skippedIn = (currency: string, ...lines: string[]) =>
      rowsOf(readStatement(csv('Date,Description,Amount,Currency', ...lines), undefined, { currency })).skipped;
    const linesOf = (skipped: { line: number }[]) => skipped.map((s) => s.line);

    it('is the code of each row, and rows in another are skipped', () => {
      const lines = ['2026-04-23,A,-1.00,EUR', '2026-04-24,B,-2.00,EUR', '2026-04-25,C,-3.00,gbp'];
      expect(skippedIn('GBP', ...lines)).toEqual([
        { line: 2, why: expect.stringMatching(/currency/) },
        { line: 3, why: expect.stringMatching(/currency/) },
      ]);
      expect(linesOf(skippedIn('EUR', ...lines))).toEqual([4]);
    });

    it("is the accounts' own for a bare sign that fits it, whatever the other rows say", () => {
      const lines = ['2026-04-23,A,-$1.00,', '2026-04-24,B,-$2.00,', '2026-04-25,C,-$3.00,CAD'];
      expect(linesOf(skippedIn('USD', ...lines))).toEqual([4]);
      expect(linesOf(skippedIn('CAD', ...lines))).toEqual([]);
      expect(linesOf(skippedIn('GBP', ...lines))).toEqual([2, 3, 4]);
    });

    it('is not taken for the own one when its cell names something else', () => {
      expect(linesOf(skippedIn('GBP', '2026-04-23,A,-1.00,BTC', '2026-04-24,B,-1.00,'))).toEqual([2]);
    });

    it('is said to be unknown when its cell holds a name that is no code', () => {
      expect(skippedIn('EUR', '2026-04-23,A,-1.00,Euro', '2026-04-24,B,-1.00,EUR')).toEqual([
        { line: 2, why: expect.stringMatching(/doesn't know/) },
      ]);
    });

    it("is the accounts' own for a cell that says nothing", () => {
      expect(skippedIn('GBP', '2026-04-23,A,-1.00,-', '2026-04-24,B,-1.00,n/a', '2026-04-25,C,-1.00,N/A')).toEqual([]);
    });

    it('is no number, which another cell must have moved there', () => {
      const why = expect.stringMatching(/don't match/);
      const skippedOf = (...lines: string[]) =>
        rowsOf(readStatement(csv(...lines), undefined, { kind: 'checking', currency: 'GBP' })).skipped;
      for (const moved of ['TEA, 5,-2.00', 'TEA, 5,-£2.00', 'B,-2.00,826'])
        expect(skippedOf('Date,Description,Amount,Currency', '2026-04-23,A,-1.00,GBP', `2026-04-24,${moved}`)).toEqual([
          { line: 3, why },
        ]);
      const early = ['2026-04-21,-5.00,GBP,A,x', '2026-04-22,-1,234.56,GBP,RENT'];
      expect(skippedOf('Date,Amount,Currency,Description,Memo', ...early)).toEqual([{ line: 3, why }]);
    });

    it.each([
      ['Currency code', 1],
      ['CCY', 1],
      ['Account currency', 1],
      ['Transaction currency', 2],
    ])('is read under %s, or not', (header, count) => {
      const text = csv(`Date,Description,Amount,${header}`, '2026-04-23,A,-1.00,EUR', '2026-04-24,B,-1.00,GBP');
      expect(rowsOf(readStatement(text, undefined, { currency: 'GBP' })).rows).toHaveLength(count);
    });

    it('can be named by the header of the amounts', () => {
      const text = csv('Date,Description,Amount (USD)', '2026-04-23,A,-$1.00');
      expect(rowsOf(readStatement(text, undefined, { currency: 'CAD' })).rows).toEqual([]);
      expect(rowsOf(readStatement(text, undefined, { currency: 'USD' })).rows).toHaveLength(1);
    });
  });

  it.each(['', 'Dear customer,\nthank you.', 'Date,Description,Amount\n'])('finds no rows in %j', (text) => {
    expect(rowsOf(readStatement(text)).rows).toEqual([]);
  });
});

describe('merchantOf', () => {
  it.each([
    ['SQ *LIDL 0423 LEEDS 12/11', 'Lidl Leeds'],
    ['LIDL LEEDS', 'Lidl Leeds'],
    ['CARD PAYMENT TO TESCO STORES 3021 ON 12 NOV', 'Tesco Stores'],
    ['AMZN MKTP US*2A3BC4D5E', 'Amzn Mktp Us'],
    ['7-ELEVEN 34512', '7-Eleven'],
    ["SAINSBURY'S", "Sainsbury's"],
    ['STALL 3 MARKET', 'Stall Market'],
    ['M&S FOOD', 'M&S Food'],
    ['CAFÉ MÜLLER', 'Café Müller'],
    ['UBER   *TRIP', 'Uber Trip'],
    ['12345678', '12345678'],
  ])('reads %s as %s', (description, merchant) => {
    expect(merchantOf(description)).toBe(merchant);
  });
});
