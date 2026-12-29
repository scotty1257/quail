import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeMoneyDb, getMoneyDb } from '../src/money/db';
import { applyImport, previewImport, undoImport } from '../src/money/import';
import {
  listBalances,
  listTransactions,
  saveAccount,
  saveRule,
  setBalance,
  setCurrency,
  unpairTransfer,
} from '../src/money/records';
import type { CsvMapping } from '../src/money/types';
import { moneyBackupsDir } from '../src/paths';

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures/money', name), 'utf8');

let current: number;
let savings: number;
beforeEach(() => {
  vi.stubEnv('QUAIL_MONEY_DB', join(mkdtempSync(join(tmpdir(), 'quail-money-')), 'money.db'));
  setCurrency('GBP');
  current = saveAccount({ name: 'Current', kind: 'checking' }).id;
  savings = saveAccount({ name: 'Savings', kind: 'savings' }).id;
});
afterEach(() => {
  closeMoneyDb();
  vi.unstubAllEnvs();
});

type Line = [on: string, description: string, amount: string];
const csv = (...lines: Line[]) => ['Date,Description,Amount', ...lines.map((line) => line.join(','))].join('\n');
const ofx = (balance: string, on = '20260430', currency = 'GBP') =>
  `<OFX><STMTRS><CURDEF>${currency}<BANKTRANLIST>
   <STMTTRN><DTPOSTED>20260423<TRNAMT>-1.00<FITID>${balance}<NAME>LIDL</STMTTRN></BANKTRANLIST>
   <LEDGERBAL><BALAMT>${balance}<DTASOF>${on}</LEDGERBAL></STMTRS></OFX>`;
const all = () => listTransactions({ limit: 1000 });
const descriptions = () =>
  all()
    .map((t) => t.description)
    .sort();

const COFFEE: Line = ['2026-04-23', 'COFFEE', '-3.00'];
const APRIL: Line = ['2026-04-24', 'LIDL 0423 LEEDS', '-20.00'];
const MAY: Line = ['2026-05-02', 'ALDI', '-10.00'];

describe('importing a statement', () => {
  it('previews what is new without adding it', () => {
    applyImport(current, csv(COFFEE));
    const preview = previewImport(current, csv(COFFEE, APRIL));
    expect(preview).toMatchObject({ fresh: 1, known: 1, skipped: [], read: { kind: 'rows' } });
    expect(preview.sample.map((r) => r.description)).toEqual(['COFFEE', 'LIDL 0423 LEEDS']);
    expect(all()).toHaveLength(1);
  });

  it('adds nothing the second time', () => {
    expect(applyImport(current, fixture('comma.csv')).added).toBe(4);
    expect(previewImport(current, fixture('comma.csv'))).toMatchObject({ fresh: 0, known: 4 });
    expect(applyImport(current, fixture('comma.csv')).added).toBe(0);
    expect(all()).toHaveLength(4);
  });

  it("finds a row again by the bank's id, also when its text changed", () => {
    applyImport(current, ofx('5.00'));
    expect(applyImport(current, ofx('5.00').replace('LIDL', 'LIDL LEEDS')).added).toBe(0);
  });

  it('adds only the new rows of two months that overlap', () => {
    applyImport(current, csv(COFFEE, APRIL));
    expect(applyImport(current, csv(APRIL, MAY)).added).toBe(1);
    expect(descriptions()).toEqual(['ALDI', 'COFFEE', 'LIDL 0423 LEEDS']);
  });

  it('keeps two equal purchases on one day, also when they are imported again', () => {
    expect(applyImport(current, csv(COFFEE, COFFEE)).added).toBe(2);
    expect(applyImport(current, csv(COFFEE, COFFEE)).added).toBe(0);
    expect(applyImport(current, csv(COFFEE, COFFEE, COFFEE)).added).toBe(1);
  });

  it('keeps the same row in two accounts', () => {
    applyImport(current, csv(COFFEE));
    expect(applyImport(savings, csv(COFFEE)).added).toBe(1);
  });

  it('gives new rows their merchant and the category of its rule', () => {
    saveRule({ merchant: 'Lidl Leeds', category: 'Groceries' });
    applyImport(current, csv(APRIL, MAY));
    const [aldi, lidl] = all();
    expect(lidl).toMatchObject({ merchant: 'Lidl Leeds', category: 'Groceries', suggested: false });
    expect(aldi).toMatchObject({ merchant: 'Aldi', suggested: false });
    expect(aldi).not.toHaveProperty('category');
  });

  it('makes a backup before each import, and none for a refused one', () => {
    applyImport(current, csv(COFFEE));
    expect(readdirSync(moneyBackupsDir())).toHaveLength(1);
    expect(() => applyImport(current, '')).toThrow();
    expect(readdirSync(moneyBackupsDir())).toHaveLength(1);
  });

  it('leaves nothing behind when it fails half way', () => {
    getMoneyDb().exec(`CREATE TRIGGER fail BEFORE INSERT ON transactions WHEN NEW.description = 'ALDI'
      BEGIN SELECT raise(ABORT, 'disk full'); END`);
    expect(() => applyImport(current, csv(COFFEE, MAY))).toThrow('disk full');
    expect(all()).toEqual([]);
    expect(getMoneyDb().prepare('SELECT * FROM imports').all()).toEqual([]);
  });
});

describe('a refused import', () => {
  const refusals: [string, () => unknown, RegExp][] = [
    ['another currency', () => ofx('1.00', '20260430', 'EUR'), /in EUR.*in GBP/],
    ['no transaction', () => 'Dear customer', /no transaction/i],
    ['no line that can be read', () => csv(['2026-02-31', 'SECRET', '-1.00']), /line 2/],
  ];
  it.each(refusals)('says why: %s', (_, text, message) => {
    for (const act of [previewImport, applyImport]) {
      expect(() => act(current, text() as string)).toThrow(message);
      expect(() => act(current, text() as string)).not.toThrow(/SECRET|LIDL/);
    }
    expect(all()).toEqual([]);
  });

  it('says why: an account that is not there', () => {
    for (const act of [previewImport, applyImport]) expect(() => act(99, csv(COFFEE))).toThrow(/account/);
  });
});

describe('the columns of a CSV file', () => {
  const text = fixture('ambiguous-dates.csv');
  const mapping: CsvMapping = {
    date: 0,
    description: [1],
    dateOrder: 'dmy',
    decimal: '.',
    amount: { column: 2, flip: false },
  };

  it('are asked about in the preview, and an import without an answer is refused', () => {
    expect(previewImport(current, text)).toMatchObject({
      fresh: 0,
      known: 0,
      skipped: [],
      sample: [],
      read: { kind: 'ask', about: 'dateOrder' },
    });
    expect(() => applyImport(current, text)).toThrow(/day or the month/);
  });

  it('are remembered for the same header once imported', () => {
    previewImport(current, text, mapping);
    expect(previewImport(current, text).read.kind).toBe('ask');
    applyImport(current, text, mapping);
    expect(previewImport(current, csv(['06/05/2026', 'TEA', '-1.00'])).sample[0]?.on).toBe('2026-05-06');
    expect(previewImport(current, text.replace('Amount', 'Value')).read.kind).toBe('ask');
  });

  it("are not taken from another account's file, whose signs may differ", () => {
    applyImport(current, text, mapping);
    expect(previewImport(savings, text).read.kind).toBe('ask');
  });

  it('are worked out afresh when the remembered ones read nothing', () => {
    applyImport(current, text, mapping);
    expect(previewImport(current, csv(['04/25/2026', 'TEA', '-1.00'])).sample[0]?.on).toBe('2026-04-25');
  });

  it('are forgotten with an undone import, back to the ones before it', () => {
    applyImport(current, text, mapping);
    const wrong = applyImport(current, csv(['06/05/2026', 'TEA', '-1.00']), { ...mapping, dateOrder: 'mdy' });
    undoImport(wrong.importId);
    expect(previewImport(current, text).read).toMatchObject({ mapping });
  });
});

describe('the balance of a statement', () => {
  const balances = () => listBalances().map((b) => b.cents);

  it('is kept, and taken back with the import', () => {
    const { importId } = applyImport(current, ofx('5.00'));
    expect(listBalances()).toEqual([{ accountId: current, cents: 500, on: '2026-04-30' }]);
    undoImport(importId);
    expect(balances()).toEqual([]);
  });

  it('gives back the typed one it replaced', () => {
    setBalance(current, 700, '2026-04-30');
    const { importId } = applyImport(current, ofx('5.00'));
    undoImport(importId);
    expect(balances()).toEqual([700]);
  });

  it('stays when you typed another after the import', () => {
    const { importId } = applyImport(current, ofx('5.00'));
    setBalance(current, 700, '2026-04-30');
    undoImport(importId);
    expect(balances()).toEqual([700]);
  });

  it('is right whichever of two imports for one day is undone first', () => {
    for (const second of ['5.00', '6.00'])
      for (const order of [
        [0, 1],
        [1, 0],
      ]) {
        setBalance(current, 700, '2026-04-30');
        const ids = [applyImport(current, ofx('5.00')).importId, applyImport(current, ofx(second)).importId];
        undoImport(ids[order[0]!]!);
        expect(balances()).toEqual([order[0] === 0 ? Number(second) * 100 : 500]);
        undoImport(ids[order[1]!]!);
        expect(balances()).toEqual([700]);
      }
  });
});

describe('undoing an import', () => {
  it('removes exactly the rows it added', () => {
    applyImport(current, csv(COFFEE, APRIL));
    const { importId } = applyImport(current, csv(APRIL, MAY));
    expect(undoImport(importId)).toEqual({ removed: 1 });
    expect(descriptions()).toEqual(['COFFEE', 'LIDL 0423 LEEDS']);
    expect(undoImport(importId)).toEqual({ removed: 0 });
  });

  it('lets the file be imported again', () => {
    undoImport(applyImport(current, csv(COFFEE)).importId);
    expect(applyImport(current, csv(COFFEE)).added).toBe(1);
  });
});

describe('moves between your own accounts', () => {
  const OUT: Line = ['2026-04-10', 'TO SAVINGS', '-50.00'];
  const into = (day: string, description = 'FROM CURRENT'): Line => [`2026-04-${day}`, description, '50.00'];
  // Something spent beside the money in, so that the signs of the file are plain.
  const SPENT: Line = ['2026-04-01', 'FEE', '-1.00'];
  const pairOf = (description: string) => {
    const rows = all();
    const other = rows.find((t) => t.description === description)?.transferId;
    return rows.find((t) => t.id === other)?.description;
  };

  it('are paired on both sides, 4 days apart', () => {
    applyImport(current, csv(OUT));
    applyImport(savings, csv(SPENT, SPENT, into('14')));
    expect([pairOf('TO SAVINGS'), pairOf('FROM CURRENT')]).toEqual(['FROM CURRENT', 'TO SAVINGS']);
  });

  it('are not paired 5 days apart, nor within one account', () => {
    applyImport(current, csv(SPENT, OUT, into('10', 'REFUND')));
    applyImport(savings, csv(SPENT, SPENT, into('15')));
    expect(all().filter((t) => t.transferId)).toEqual([]);
  });

  it('are paired once, with the nearest date', () => {
    applyImport(savings, csv(SPENT, SPENT, SPENT, into('07', 'FAR'), into('11', 'NEAR')));
    applyImport(current, csv(OUT));
    expect([pairOf('TO SAVINGS'), pairOf('NEAR'), pairOf('FAR')]).toEqual(['NEAR', 'TO SAVINGS', undefined]);
  });

  it('stay apart once you unpaired them, also after another import', () => {
    applyImport(current, csv(OUT));
    const text = csv(SPENT, SPENT, into('10'));
    applyImport(savings, text);
    unpairTransfer(all().find((t) => t.description === 'TO SAVINGS')!.id);
    applyImport(savings, text);
    applyImport(current, csv(OUT, MAY));
    expect(all().filter((t) => t.transferId)).toEqual([]);
  });

  it('lose their pair when the other side is undone', () => {
    applyImport(current, csv(OUT));
    undoImport(applyImport(savings, csv(SPENT, SPENT, into('10'))).importId);
    expect(all().map((t) => t.transferId)).toEqual([undefined]);
  });
});
