import { describe, expect, it } from 'vitest';
import { UPLOAD_LIMITS } from '../src/engine/protocol/version';
import type { CsvMapping, Preview, StatementRow, Transaction } from '../src/money/types';
import { money } from '../web/src/money';
import {
  acceptedEdits,
  decodeStatement,
  filterOf,
  mappingLines,
  monthChoices,
  orderChoices,
  orderMatters,
  previewCounts,
  rowTotals,
  signChoices,
  statementStart,
  transactionsCsv,
  unreadable,
  uploadParts,
} from '../web/src/moneyimport';

/* What the Money page works out about a statement before and after the engine reads it. All statements are made up. */

const bytes = (text: string) => new TextEncoder().encode(text);

describe('decodeStatement', () => {
  it('reads UTF-8, without its byte order mark', () => {
    expect(decodeStatement(bytes('Café, 1€'))).toBe('Café, 1€');
    expect(decodeStatement(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('Date')]))).toBe('Date');
  });

  it('reads what is no UTF-8 as Windows-1252', () => {
    expect(decodeStatement(new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80, 0x35]))).toBe('Café €5');
  });
});

describe('decodeStatement of UTF-16', () => {
  const units = (text: string, isLittle: boolean) =>
    [...text].flatMap((c) => {
      const pair = [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8];
      return isLittle ? pair : pair.reverse();
    });

  it('goes by its byte order mark, either way round', () => {
    expect(decodeStatement(new Uint8Array([0xff, 0xfe, ...units('Café;1€', true)]))).toBe('Café;1€');
    expect(decodeStatement(new Uint8Array([0xfe, 0xff, ...units('Café;1€', false)]))).toBe('Café;1€');
  });
});

describe('uploadParts', () => {
  const size = (text: string) => bytes(text).byteLength;

  it('gives a short text as one part, and an empty one too', () => {
    expect(uploadParts('a,b')).toEqual(['a,b']);
    expect(uploadParts('')).toEqual(['']);
  });

  it('cuts a long text into parts the engine takes, and never through a character', () => {
    for (const start of ['', 'a', 'ab', 'abc']) {
      const text = start + '🦆é'.repeat(100_000);
      const parts = uploadParts(text);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.join('')).toBe(text);
      for (const part of parts) {
        expect(size(part)).toBeLessThanOrEqual(UPLOAD_LIMITS.partBytes);
        expect(() => encodeURIComponent(part)).not.toThrow(); // it throws on half a character
      }
    }
  });

  it('keeps the largest statement within the number of parts', () => {
    const parts = uploadParts('x'.repeat(UPLOAD_LIMITS.bytes));
    expect(parts.length).toBeLessThanOrEqual(UPLOAD_LIMITS.parts);
  });

  it('keeps a part of control characters, six bytes each on the wire, within a frame', () => {
    for (const part of uploadParts('\u0001'.repeat(400_000)))
      expect(size(JSON.stringify(part))).toBeLessThan(600 * 1024);
  });
});

describe('a file that can’t be sent', () => {
  it('is too large by its bytes as text, or is no text', () => {
    expect(unreadable('Date,Amount')).toBeUndefined();
    expect(unreadable('é'.repeat(UPLOAD_LIMITS.bytes / 2 + 1))).toMatch(/at most 16 MiB.*shorter period/);
    expect(unreadable('PK\u0003\u0004\u0000\u0000')).toMatch(/CSV, OFX or QFX/);
  });
});

const row = (over: Partial<Transaction>): Transaction => ({
  id: 1,
  accountId: 1,
  on: '2026-12-01',
  cents: -1250,
  description: 'LIDL 0423',
  merchant: 'Lidl',
  suggested: false,
  ...over,
});
const ACCOUNTS = [{ id: 1, name: 'Everyday', kind: 'checking' as const }];

describe('transactionsCsv', () => {
  const cells = (over: Partial<Transaction>) => transactionsCsv([row(over)], ACCOUNTS).split('\r\n')[1];

  it('has a header and a line for each transaction, with the sign on the amount', () => {
    expect(transactionsCsv([row({ category: 'Groceries', note: 'party' })], ACCOUNTS)).toBe(
      'Date,Account,Description,Merchant,Category,Suggested,Own transfer,Counts as,Note,Amount\r\n' +
        '2026-12-01,Everyday,LIDL 0423,Lidl,Groceries,,,Money out,party,-12.50\r\n',
    );
    expect(cells({ cents: 5 })).toMatch(/,0\.05$/);
    expect(cells({ cents: -5 })).toMatch(/,-0\.05$/);
    expect(cells({ cents: 123456789 })).toMatch(/,1234567\.89$/);
    expect(cells({ category: 'Other', suggested: true, transferId: 4 })).toContain(',Other,yes,yes,');
  });

  it('says what each counts as, so that its sums are those of the Overview', () => {
    const accounts = [...ACCOUNTS, { id: 2, name: 'Card', kind: 'card' as const }];
    const countsAs = (over: Partial<Transaction>) => {
      const [head, line] = transactionsCsv([row(over)], accounts).split('\r\n');
      return line.split(',')[head.split(',').indexOf('Counts as')];
    };
    expect(countsAs({ cents: 5000 })).toBe('Money in');
    expect(countsAs({ accountId: 2, cents: 81240 })).toBe('Nothing');
    expect(countsAs({ accountId: 2, cents: 6000, category: 'Shopping' })).toBe('Money out');
    expect(countsAs({ accountId: 2, cents: -9500 })).toBe('Money out');
    expect(countsAs({ transferId: 4 })).toBe('Nothing');
  });

  it('keeps text that starts as a formula does from running as one', () => {
    for (const start of ['=', '+', '-', '@', '\t', '\r'])
      expect(cells({ description: `${start}1+1` })).toContain(`'${start}1+1`);
    expect(cells({ note: '=HYPERLINK("http://x","y")' })).toContain(`"'=HYPERLINK(""http://x"",""y"")"`);
    expect(cells({ merchant: '@sum' })).toContain(`'@sum`);
    expect(transactionsCsv([row({})], [{ ...ACCOUNTS[0], name: '=A1' }])).toContain(`,'=A1,`);
  });

  it('quotes commas, quotes and line breaks', () => {
    expect(cells({ description: 'A, "B"' })).toContain('"A, ""B"""');
    expect(transactionsCsv([row({ note: 'a\nb' })], ACCOUNTS)).toContain('"a\nb"');
  });
});

describe('the question about the dates', () => {
  it('reads a real date of the file each way', () => {
    const cells = ['', '05/05/2026', '03/04/2026'];
    expect(orderChoices(cells)).toEqual([
      { order: 'dmy', label: 'The day', reading: '03/04/2026 is 3 April 2026' },
      { order: 'mdy', label: 'The month', reading: '03/04/2026 is 4 March 2026' },
    ]);
  });

  it('offers the year first where a date can be read so', () => {
    expect(orderChoices(['03/04/05']).map((c) => [c.order, c.reading])).toEqual([
      ['dmy', '03/04/05 is 3 April 2005'],
      ['mdy', '03/04/05 is 4 March 2005'],
      ['ymd', '03/04/05 is 5 April 2003'],
    ]);
  });

  it('takes the date that every order reads another way', () => {
    // 05/06/05 is one day by day first and by year first.
    expect(orderChoices(['05/06/05', '03/04/05'])[0].reading).toBe('03/04/05 is 3 April 2005');
  });

  it('says so where a date can’t be one that way', () => {
    expect(orderChoices(['12/25/2026']).map((c) => c.reading)).toEqual([
      '12/25/2026 would be no date',
      '12/25/2026 is 25 December 2026',
    ]);
  });

  it('is needless for dates that read one way only, and asked when no date is there to tell', () => {
    expect(orderMatters(['2026-04-03'])).toBe(false);
    expect(orderMatters(['3 Apr 2026'])).toBe(false);
    expect(orderMatters(['2026-04-03', '03/04/2026'])).toBe(true);
    expect(orderMatters(['', 'Lidl'])).toBe(true);
  });
});

describe('the question about the sign', () => {
  const sample = [
    ['2026-01-01', 'OPENING BALANCE', '900.00'],
    ['2026-01-02', 'NOTHING', ''],
    ['2026-01-03', 'SHOE SHOP', '40.00'],
  ];
  const readings = (over: Parameters<typeof signChoices>[1]) =>
    signChoices(sample, over, 'USD').map((c) => [c.flip, c.label, c.reading]);

  it('shows a row of the file read each way', () => {
    expect(readings({ amount: 2, description: 1, decimal: '.' })).toEqual([
      [false, 'With a minus', `SHOE SHOP: ${money(4000, 'USD')} in`],
      [true, 'As positive amounts', `SHOE SHOP: ${money(4000, 'USD')} out`],
    ]);
  });

  it('has no row to show while the column or the decimals are open', () => {
    expect(readings({ description: 1, decimal: '.' }).map((c) => c[2])).toEqual([undefined, undefined]);
    expect(readings({ amount: 2, description: 1 }).map((c) => c[2])).toEqual([undefined, undefined]);
  });
});

describe('what a preview says', () => {
  const mapping: CsvMapping = {
    date: 0,
    description: [2],
    dateOrder: 'dmy',
    decimal: ',',
    amount: { column: 1, flip: true },
  };

  it('names how each column was read, by the header or by its place', () => {
    expect(mappingLines(mapping, ['Booked', 'Value', 'Text'])).toEqual([
      ['Date', '“Booked”, with the day first'],
      ['Description', '“Text”'],
      ['Amount', '“Value”, with the signs turned round: the file writes purchases as positive'],
      ['Decimals', 'After a comma'],
    ]);
    const pair: CsvMapping = { ...mapping, dateOrder: 'ymd', decimal: '.', amount: { debit: 1, credit: 3 } };
    expect(mappingLines(pair, [])).toEqual([
      ['Date', 'Column 1, with the year first'],
      ['Description', 'Column 3'],
      ['Money out', 'Column 2'],
      ['Money in', 'Column 4'],
      ['Decimals', 'After a point'],
    ]);
  });

  it('finds the header and the first lines in the text of a CSV file, also without a header', () => {
    expect(statementStart('My bank\nDate,Description,Amount\n2026-01-02,Lidl,-3.00\n')).toEqual({
      header: ['Date', 'Description', 'Amount'],
      sample: [['2026-01-02', 'Lidl', '-3.00']],
    });
    expect(statementStart('2026-01-02,Lidl,-3.00\n')).toEqual({
      header: [],
      sample: [['2026-01-02', 'Lidl', '-3.00']],
    });
    expect(statementStart('')).toEqual({ header: [], sample: [] });
  });

  it('adds up money in and out apart', () => {
    const rows = [-1250, -50, 300, 0].map((cents): StatementRow => ({ on: '2026-01-02', cents, description: 'x' }));
    expect(rowTotals(rows)).toEqual({ out: { cents: 1300, count: 2 }, in: { cents: 300, count: 1 } });
  });

  it('counts every row and every line left out, also those that were not sent', () => {
    const preview = {
      fresh: 12,
      known: 3,
      skipped: [{ line: 4, why: 'It is a balance, not a transaction.' }],
      sample: [],
      read: { kind: 'rows', rows: [], skipped: [] },
      leftOut: { rows: 10, skipped: 5 },
    } satisfies Preview & { leftOut: { rows: number; skipped: number } };
    expect(previewCounts(preview)).toEqual({ rows: 15, skipped: 6 });
  });
});

describe('acceptedEdits', () => {
  it('sends each suggested category once, with its own rows and no others', () => {
    const rows = [
      row({ id: 1, category: 'Groceries', suggested: true }),
      row({ id: 2, category: 'Transport', suggested: true }),
      row({ id: 3, category: 'Groceries', suggested: true }),
      row({ id: 4, category: 'Groceries' }),
      row({ id: 5 }),
    ];
    expect(acceptedEdits(rows)).toEqual([
      { category: 'Groceries', ids: [1, 3] },
      { category: 'Transport', ids: [2] },
    ]);
  });
});

describe('the filters of the transactions', () => {
  it('ask for the whole of a month, and for none by null', () => {
    expect(filterOf({ words: ' ' })).toEqual({});
    expect(filterOf({ words: ' a b ', accountId: 2, category: 'Uncategorised', month: '2026-02' })).toEqual({
      q: 'a b',
      accountId: 2,
      category: null,
      from: '2026-02-01',
      to: '2026-02-28',
    });
  });

  it('offer the months from the first record to today, and the one chosen', () => {
    expect(monthChoices('2026-11-30', '2027-01-02')).toEqual(['2027-01', '2026-12', '2026-11']);
    expect(monthChoices(undefined, '2027-01-02', '2025-05')).toEqual(['2027-01', '2025-05']);
  });
});
