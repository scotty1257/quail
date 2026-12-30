import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCsv } from '../src/money/csv';
import { closeMoneyDb, getMoneyDb } from '../src/money/db';
import { applyImport, listImports, previewImport, undoImport } from '../src/money/import';
import { readOfx } from '../src/money/ofx';
import {
  listBalances,
  listTransactions,
  saveAccount,
  saveRule,
  setBalance,
  setCurrency,
  unpairTransfer,
} from '../src/money/records';
import { merchantOf } from '../src/money/statement';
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
const ofx = (balance: string, on = '20260430', currency = 'GBP', id = balance) =>
  `<OFX><STMTRS><CURDEF>${currency}<BANKTRANLIST>
   <STMTTRN><DTPOSTED>20260423<TRNAMT>-1.00<FITID>${id}<NAME>LIDL</STMTTRN></BANKTRANLIST>
   <LEDGERBAL><BALAMT>${balance}<DTASOF>${on}</LEDGERBAL></STMTRS></OFX>`;
/** An OFX file without a balance; each row is its id, day of the month, amount and name. */
const ofxRows = (month: string, ...rows: [id: string, day: string, amount: string, name: string][]) =>
  `<OFX><STMTRS><BANKTRANLIST>${rows
    .map(
      ([id, day, amount, name]) =>
        `<STMTTRN><DTPOSTED>${month}${day}<TRNAMT>${amount}<FITID>${id}<NAME>${name}</STMTTRN>`,
    )
    .join('')}</BANKTRANLIST></STMTRS></OFX>`;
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

  it('passes on that the lines of a file are uneven', () => {
    const uneven = 'Date,Amount,Description,Memo\n2026-04-23,-1395.89,A\n2026-04-24,-2,225.18,C';
    expect(previewImport(current, uneven).uneven).toBe(true);
    expect(previewImport(current, csv(COFFEE))).not.toHaveProperty('uneven');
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

  it('makes no backup and no import when there is nothing to add', () => {
    applyImport(current, csv(COFFEE));
    expect(applyImport(current, csv(COFFEE))).toEqual({ added: 0 });
    expect(readdirSync(moneyBackupsDir())).toHaveLength(1);
    expect(getMoneyDb().prepare('SELECT * FROM imports').all()).toHaveLength(1);
  });

  it('leaves nothing behind when it fails half way', () => {
    getMoneyDb().exec(`CREATE TRIGGER fail BEFORE INSERT ON transactions WHEN NEW.description = 'ALDI'
      BEGIN SELECT raise(ABORT, 'disk full'); END`);
    expect(() => applyImport(current, csv(COFFEE, MAY))).toThrow('disk full');
    expect(all()).toEqual([]);
    expect(getMoneyDb().prepare('SELECT * FROM imports').all()).toEqual([]);
  });
});

describe("a row's match in another statement", () => {
  const added = (text: string) => applyImport(current, text).added;

  it('is not one with the same id and another amount, as when a bank starts its ids again', () => {
    added(ofxRows('202604', ['1', '01', '-1.00', 'A'], ['2', '02', '-2.00', 'B']));
    const may = ofxRows('202605', ['1', '01', '-3.00', 'C'], ['2', '02', '-4.00', 'D']);
    expect(previewImport(current, may)).toMatchObject({ fresh: 2, known: 0 });
    expect([added(may), added(may)]).toEqual([2, 0]);
  });

  it('is not one with the same id and amount a month later, as rent is when ids start again', () => {
    added(ofxRows('202604', ['1', '01', '-900.00', 'RENT']));
    expect(added(ofxRows('202605', ['1', '01', '-900.00', 'RENT']))).toBe(1);
  });

  it('is one whose id was shared in the file before', () => {
    const shared = ofxRows('202604', ['7', '01', '-1.00', 'A'], ['7', '02', '-2.00', 'B']);
    const alone = ofxRows('202604', ['7', '01', '-1.00', 'A']);
    expect([added(shared), added(alone), added(shared)]).toEqual([2, 0, 0]);
    undoImport(1);
    expect([added(alone), added(shared), added(alone)]).toEqual([1, 1, 0]);
  });

  it('is found between CSV and OFX, two equal coffees included', () => {
    const asCsv = csv(COFFEE, COFFEE, APRIL);
    const asOfx = ofxRows(
      '202604',
      ['1', '23', '-3.00', 'COFFEE HOUSE'],
      ['2', '23', '-3.00', 'COFFEE HOUSE'],
      ['3', '24', '-20.00', 'LIDL'],
    );
    for (const [first, second] of [
      [asCsv, asOfx],
      [asOfx, asCsv],
    ] as const) {
      const { importId } = applyImport(current, first);
      expect([added(second), added(first), all().length]).toEqual([0, 0, 3]);
      undoImport(importId!);
    }
    expect(added(csv(COFFEE))).toBe(1);
    expect([added(asOfx), added(asCsv), added(asOfx)]).toEqual([2, 0, 0]);
  });

  it('is never one with a different id, also when a CSV file brought it first', () => {
    added(csv(COFFEE));
    added(ofxRows('202604', ['1', '23', '-3.00', 'COFFEE'], ['9', '25', '-1.00', 'TEA']));
    expect(added(ofxRows('202604', ['2', '23', '-3.00', 'COFFEE']))).toBe(1);
  });

  it('needs the same description between two CSV files', () => {
    added(csv(COFFEE));
    added(ofxRows('202604', ['1', '23', '-3.00', 'COFFEE'], ['9', '25', '-1.00', 'TEA']));
    expect(added(csv(['2026-04-23', 'BUS', '-3.00']))).toBe(1);
  });
});

describe('a refused import', () => {
  const refusals: [string, () => unknown, RegExp][] = [
    ['another currency', () => ofx('1.00', '20260430', 'EUR'), /in EUR.*in GBP/],
    [
      'a sign of another currency',
      () => csv(['2026-04-23', 'LIDL', '-$1.00']),
      /another currency than your accounts, which are in GBP/,
    ],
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

  it('says why: no currency is chosen yet', () => {
    getMoneyDb().exec('DELETE FROM settings');
    for (const text of [csv(COFFEE), ofx('5.00')])
      for (const act of [previewImport, applyImport]) expect(() => act(current, text)).toThrow(/Choose the currency/);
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
    expect(() => applyImport(current, text)).toThrow(/in which order/);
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

  it("read the next month's file whole", () => {
    applyImport(current, text, mapping);
    const next = csv(['03/05/2026', 'A', '-1.00'], ['04/05/2026', 'B', '2.00']);
    expect(previewImport(current, next)).toMatchObject({ fresh: 2, skipped: [], sample: [{ on: '2026-05-03' }, {}] });
  });

  it('are asked about again when a date goes against the remembered order', () => {
    applyImport(current, text, mapping);
    const read = previewImport(
      current,
      csv(['03/04/2026', 'A', '-1.00'], ['04/05/2026', 'B', '-1.00'], ['04/25/2026', 'C', '-1.00']),
    ).read;
    expect(read).toMatchObject({ kind: 'ask', about: 'dateOrder', guess: { ...mapping, dateOrder: 'mdy' } });
  });

  it.each([
    ['2026-04-23', '25/04/26'],
    ['23 Apr 2026', '10/12/26'],
    ['25/04/2026', '10/12/26'],
    ['2026-04-23', '10/12/2026'],
  ])('are asked about again when %s was read and %s follows', (before, after) => {
    applyImport(current, csv([before, 'A', '-1.00']));
    const next = csv([after, 'B', '-1.00'], [after.replace('10/', '11/'), 'C', '-1.00']);
    expect(previewImport(current, next).read).toMatchObject({ kind: 'ask', about: 'dateOrder' });
    // The order chosen for such dates is remembered for them.
    applyImport(current, next, { ...mapping, dateOrder: 'ymd', ...(after.endsWith('2026') && { dateOrder: 'mdy' }) });
    expect(previewImport(current, next).read.kind).toBe('rows');
  });

  it('are asked about again when an order was chosen that the file had no use for', () => {
    applyImport(current, csv(COFFEE), mapping);
    expect(previewImport(current, text).read).toMatchObject({ kind: 'ask', about: 'dateOrder' });
  });

  it('are asked about again when the decimal mark or the sign goes against the remembered one', () => {
    applyImport(current, text, mapping);
    const about = (...lines: Line[]) => previewImport(current, csv(...lines)).read;
    expect(about(['06/05/2026', 'TEA', '"-1,50"'])).toMatchObject({ about: 'columns', guess: { decimal: ',' } });
    expect(about(['06/05/2026', 'SALARY', '-900.00'], ['06/05/2026', 'TEA', '1.00'])).toMatchObject({
      about: 'columns',
      guess: { amount: { column: 2, flip: true } },
    });
  });

  it('leave the decimals open too when the sign and the mark both go against the remembered ones', () => {
    applyImport(current, text, mapping);
    const next = csv(['06/05/2026', 'SALARY', '-900'], ['06/05/2026', 'TEA', '"1,50"']);
    const { read } = previewImport(current, next);
    expect(read).toMatchObject({ kind: 'ask', about: 'columns', sign: true });
    expect(read.kind === 'ask' && read.guess).not.toHaveProperty('decimal');
  });

  it('keep the sign you chose, though it is not the usual one for the account', () => {
    applyImport(current, text, { ...mapping, amount: { column: 2, flip: true } });
    expect(
      previewImport(current, csv(['06/05/2026', 'TEA', '1.00'], ['07/05/2026', 'X', '-2.00'])).sample,
    ).toMatchObject([{ cents: -100 }, { cents: 200 }]);
  });

  it('are forgotten with an undone import, back to the ones before it', () => {
    applyImport(current, text, mapping);
    const wrong = applyImport(current, csv(['06/05/2026', 'TEA', '-1.00']), { ...mapping, dateOrder: 'mdy' });
    undoImport(wrong.importId!);
    expect(previewImport(current, text).read).toMatchObject({ mapping });
  });
});

describe('the balance of a statement', () => {
  const balances = () => listBalances().map((b) => b.cents);

  it('is kept, and taken back with the import', () => {
    const { importId } = applyImport(current, ofx('5.00'));
    expect(listBalances()).toEqual([{ accountId: current, cents: 500, on: '2026-04-30' }]);
    undoImport(importId!);
    expect(balances()).toEqual([]);
  });

  it('gives back the typed one it replaced', () => {
    setBalance(current, 700, '2026-04-30');
    const { importId } = applyImport(current, ofx('5.00'));
    undoImport(importId!);
    expect(balances()).toEqual([700]);
  });

  it('stays when you typed another after the import', () => {
    const { importId } = applyImport(current, ofx('5.00'));
    setBalance(current, 700, '2026-04-30');
    undoImport(importId!);
    expect(balances()).toEqual([700]);
  });

  it('is right whichever of two imports for one day is undone first', () => {
    for (const second of ['5.00', '6.00'])
      for (const order of [
        [0, 1],
        [1, 0],
      ]) {
        setBalance(current, 700, '2026-04-30');
        const ids = [
          applyImport(current, ofx('5.00')),
          applyImport(current, ofx(second, undefined, undefined, 'other')),
        ].map((done) => done.importId!);
        undoImport(ids[order[0]!]!);
        expect(balances()).toEqual([order[0] === 0 ? Number(second) * 100 : 500]);
        undoImport(ids[order[1]!]!);
        expect(balances()).toEqual([700]);
      }
  });
});

describe('the balance of a statement of an account whose kind was wrong', () => {
  const asCard = (cents: number, on: string) =>
    saveAccount({ id: current, name: 'Visa', kind: 'card', balance: { cents, on } });
  const balances = () => listBalances().map((b) => [b.on, b.cents]);

  it('stays, while those you typed go, and undoing it brings no typed one back', () => {
    setBalance(current, 900, '2026-04-10');
    setBalance(current, 700, '2026-04-30');
    const { importId } = applyImport(current, ofx('-5.00'));
    asCard(-800, '2026-05-02');
    expect(balances()).toEqual([
      ['2026-04-30', -500],
      ['2026-05-02', -800],
    ]);
    undoImport(importId!);
    expect(balances()).toEqual([['2026-05-02', -800]]);
  });

  it('comes back when you had typed over it, and goes with the import', () => {
    const { importId } = applyImport(current, ofx('-5.00'));
    setBalance(current, 700, '2026-04-30');
    asCard(-800, '2026-05-02');
    expect(balances()).toEqual([
      ['2026-04-30', -500],
      ['2026-05-02', -800],
    ]);
    undoImport(importId!);
    expect(balances()).toEqual([['2026-05-02', -800]]);
  });

  it('brings no typed one back that was the same as the statement’s', () => {
    setBalance(current, 500, '2026-04-30');
    const { importId } = applyImport(current, ofx('5.00'));
    asCard(-800, '2026-05-02');
    undoImport(importId!);
    expect(balances()).toEqual([['2026-05-02', -800]]);
  });

  it('brings no typed one back that was the same as two statements’, whichever is undone first', () => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      saveAccount({ id: current, name: 'Current', kind: 'checking', balance: { cents: 1, on: '2026-05-02' } });
      setBalance(current, 500, '2026-04-30');
      const ids = [
        applyImport(current, ofx('5.00')),
        applyImport(current, ofx('5.00', undefined, undefined, 'other')),
      ].map((done) => done.importId!);
      asCard(-800, '2026-05-02');
      undoImport(ids[order[0]!]!);
      expect(balances()[0]).toEqual(['2026-04-30', 500]);
      undoImport(ids[order[1]!]!);
      expect(balances()).toEqual([['2026-05-02', -800]]);
    }
  });

  it('stays through a change of kind there and back, and what you typed over it does not', () => {
    const { importId } = applyImport(current, ofx('5.00'));
    setBalance(current, 700, '2026-04-30');
    asCard(-800, '2026-05-02');
    saveAccount({ id: current, name: 'Current', kind: 'checking', balance: { cents: 800, on: '2026-05-02' } });
    expect(balances()).toEqual([
      ['2026-04-30', 500],
      ['2026-05-02', 800],
    ]);
    undoImport(importId!);
    expect(balances()).toEqual([['2026-05-02', 800]]);
  });

  it('comes back with the undoing of a later one, though you had typed over it in between', () => {
    applyImport(current, ofx('-5.00'));
    setBalance(current, 700, '2026-04-30');
    const later = applyImport(current, ofx('-6.00', undefined, undefined, 'other'));
    asCard(-800, '2026-05-02');
    expect(balances()[0]).toEqual(['2026-04-30', -600]);
    undoImport(later.importId!);
    expect(balances()).toEqual([
      ['2026-04-30', -500],
      ['2026-05-02', -800],
    ]);
  });

  it('gives way to the new balance on the same day, which stays when the import is undone', () => {
    setBalance(current, 700, '2026-04-30');
    const { importId } = applyImport(current, ofx('-5.00'));
    asCard(-800, '2026-04-30');
    expect(balances()).toEqual([['2026-04-30', -800]]);
    undoImport(importId!);
    expect(balances()).toEqual([['2026-04-30', -800]]);
  });

  it('goes back to that of another statement for the day, but not to the typed one before both', () => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      saveAccount({ id: current, name: 'Current', kind: 'checking', balance: { cents: 1, on: '2026-05-02' } });
      setBalance(current, 700, '2026-04-30');
      const ids = [
        applyImport(current, ofx('-5.00')),
        applyImport(current, ofx('-6.00', undefined, undefined, 'other')),
      ].map((done) => done.importId!);
      asCard(-800, '2026-05-02');
      undoImport(ids[order[0]!]!);
      expect(balances()[0]).toEqual(['2026-04-30', order[0] === 0 ? -600 : -500]);
      undoImport(ids[order[1]!]!);
      expect(balances()).toEqual([['2026-05-02', -800]]);
    }
  });

  it('leaves the imports of other accounts what they replaced', () => {
    setBalance(savings, 700, '2026-04-30');
    const { importId } = applyImport(savings, ofx('5.00'));
    asCard(-800, '2026-05-02');
    undoImport(importId!);
    expect(balances()).toEqual([
      ['2026-04-30', 700],
      ['2026-05-02', -800],
    ]);
  });
});

describe('undoing an import', () => {
  it('makes a backup first, and changes nothing when that fails', () => {
    const { importId } = applyImport(current, csv(COFFEE));
    undoImport(importId!);
    expect(readdirSync(moneyBackupsDir())).toHaveLength(2);
    undoImport(importId!);
    expect(readdirSync(moneyBackupsDir())).toHaveLength(2);
    const again = applyImport(current, csv(COFFEE)).importId!;
    rmSync(moneyBackupsDir(), { recursive: true });
    writeFileSync(moneyBackupsDir(), '');
    expect(() => undoImport(again)).toThrow(/could not make a backup in .*, so it changed nothing/);
    expect(all()).toHaveLength(1);
  });

  it('removes exactly the rows it added', () => {
    applyImport(current, csv(COFFEE, APRIL));
    const { importId } = applyImport(current, csv(APRIL, MAY));
    expect(undoImport(importId!)).toEqual({ removed: 1 });
    expect(descriptions()).toEqual(['COFFEE', 'LIDL 0423 LEEDS']);
    expect(undoImport(importId!)).toEqual({ removed: 0 });
  });

  it('leaves a row that a later import holds too, until that one is undone', () => {
    const first = applyImport(current, csv(COFFEE, APRIL)).importId!;
    const second = applyImport(current, csv(APRIL, MAY)).importId!;
    expect(undoImport(first)).toEqual({ removed: 1 });
    expect(descriptions()).toEqual(['ALDI', 'LIDL 0423 LEEDS']);
    expect(undoImport(second)).toEqual({ removed: 2 });
  });

  describe('from the list of imports', () => {
    const at = (time: string) => vi.useFakeTimers({ now: Date.parse(time), toFake: ['Date'] });
    afterEach(() => vi.useRealTimers());

    it('names each with its account, its time and how many it added, newest first', () => {
      at('2026-12-01T10:00:00Z');
      const first = applyImport(current, csv(COFFEE, APRIL)).importId!;
      at('2026-12-02T10:00:00Z');
      const second = applyImport(savings, csv(MAY)).importId!;
      expect(listImports()).toEqual([
        { id: second, accountId: savings, at: Date.parse('2026-12-02T10:00:00Z'), added: 1, removes: 1 },
        { id: first, accountId: current, at: Date.parse('2026-12-01T10:00:00Z'), added: 2, removes: 2 },
      ]);
      undoImport(second);
      expect(listImports().map((i) => i.id)).toEqual([first]);
    });

    it('says what goes with an older one, and keeps what a later one gave too', () => {
      const first = applyImport(current, csv(COFFEE, APRIL)).importId!;
      const second = applyImport(current, csv(APRIL, MAY)).importId!;
      expect(listImports()).toMatchObject([
        { id: second, added: 1, removes: 1 },
        { id: first, added: 2, removes: 1 },
      ]);
      expect(undoImport(first)).toEqual({ removed: 1 });
      expect(descriptions()).toEqual(['ALDI', 'LIDL 0423 LEEDS']);
      // What the older one gave as well is the later one's alone now.
      expect(listImports()).toMatchObject([{ id: second, removes: 2 }]);
    });

    it('leaves out one with nothing left to undo, until there is again', () => {
      const first = applyImport(current, csv(COFFEE)).importId!;
      const second = applyImport(current, csv(COFFEE, MAY)).importId!;
      expect(listImports().map((i) => i.id)).toEqual([second]);
      undoImport(second);
      expect(listImports().map((i) => i.id)).toEqual([first]);
    });

    it('has one that only brought a balance, while that is still the one it set', () => {
      applyImport(current, ofx('100.00'));
      const { importId } = applyImport(current, ofx('120.00', '20260501', 'GBP', '100.00'));
      expect(listImports()[0]).toMatchObject({ id: importId, added: 0, removes: 0, balanceOn: '2026-05-01' });
      setBalance(current, 5, '2026-05-01');
      expect(listImports().map((i) => i.id)).not.toContain(importId);
    });

    it('holds the latest twenty, and none for someone without records', () => {
      expect(listImports()).toEqual([]);
      for (let day = 1; day <= 22; day++)
        applyImport(current, csv([`2026-04-${String(day).padStart(2, '0')}`, `SHOP ${day}`, '-1.00']));
      const ids = listImports().map((i) => i.id);
      expect(ids).toEqual(Array.from({ length: 20 }, (_, i) => 22 - i));
    });
  });

  it('lets the file be imported again', () => {
    undoImport(applyImport(current, csv(COFFEE)).importId!);
    expect(applyImport(current, csv(COFFEE)).added).toBe(1);
  });
});

describe('a statement read the other way round', () => {
  const lines = (sign: '' | '-', ...days: number[]): Line[] =>
    days.map((day) => [`2026-04-0${day}`, `SHOP ${day}`, `${sign}${day}.00`]);
  const REVERSED = /read the other way round.*twice.*undo the earlier import first/i;

  it('is refused and says so, whatever the page showed before', () => {
    applyImport(current, csv(...lines('-', 1, 2, 3)));
    const text = csv(...lines('', 1, 2, 3));
    expect(previewImport(current, text)).toMatchObject({ fresh: 3, reversed: true });
    const backups = readdirSync(moneyBackupsDir());
    expect(() => applyImport(current, text)).toThrow(REVERSED);
    expect(all()).toHaveLength(3);
    expect(readdirSync(moneyBackupsDir())).toEqual(backups);
    // Another account has none of them.
    expect(previewImport(savings, text)).not.toHaveProperty('reversed');
  });

  it.each([
    ['three of six new ones', [1, 2, 3], [1, 2, 3], [4, 5, 6], true],
    ['three of seven', [1, 2, 3], [1, 2, 3], [4, 5, 6, 7], undefined],
    ['two of two', [1, 2], [1, 2], [], undefined],
  ])('wants at least three and half of the new ones: %s', (_, saved, opposite, other, reversed) => {
    applyImport(current, csv(...lines('-', ...saved)));
    expect(previewImport(current, csv(...lines('', ...opposite), ...lines('-', ...other))).reversed).toBe(reversed);
  });

  it('wants the same day and text, and takes each saved one once', () => {
    applyImport(current, csv(...lines('-', 1, 2, 3)));
    const texts = lines('', 1, 2, 3).map(([on, text, amount]): Line => [on, `${text} REFUND`, amount]);
    const days = lines('', 1, 2, 3).map(([, text, amount]): Line => ['2026-04-09', text, amount]);
    const [first] = lines('', 1);
    for (const rows of [texts, days, [first!, first!, first!]])
      expect(previewImport(current, csv(...rows))).not.toHaveProperty('reversed');
  });

  it('is not a statement that has both the purchases and their refunds', () => {
    applyImport(current, csv(...lines('-', 1, 2, 3)));
    expect(applyImport(current, csv(...lines('-', 1, 2, 3), ...lines('', 1, 2, 3))).added).toBe(3);
  });

  it('can be imported once the earlier import is undone', () => {
    const asRead: Omit<CsvMapping, 'amount'> = { date: 0, description: [1], dateOrder: 'ymd', decimal: '.' };
    const text = csv(...lines('', 1, 2, 3));
    const { importId } = applyImport(current, text, { ...asRead, amount: { column: 2, flip: true } });
    const right = { ...asRead, amount: { column: 2, flip: false } };
    expect(() => applyImport(current, text, right)).toThrow(REVERSED);
    undoImport(importId!);
    expect(applyImport(current, text, right).added).toBe(3);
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

  it('stay apart when the import is undone and made again', () => {
    applyImport(current, csv(OUT));
    const text = csv(SPENT, SPENT, into('10'));
    const { importId } = applyImport(savings, text);
    unpairTransfer(all().find((t) => t.description === 'FROM CURRENT')!.id);
    undoImport(importId!);
    applyImport(savings, text);
    expect(all().filter((t) => t.transferId)).toEqual([]);
  });

  it('lose their pair when the other side is undone', () => {
    applyImport(current, csv(OUT));
    undoImport(applyImport(savings, csv(SPENT, SPENT, into('10'))).importId!);
    expect(all().map((t) => t.transferId)).toEqual([undefined]);
  });
});

describe('an amount too large to keep', () => {
  const why = 'Its amount is more than quail can keep.';

  it('leaves its row of a CSV file out', () => {
    const text =
      'Date,Description,Amount\n2026-04-01,LIDL,-1.00\n2026-04-02,SLIP,-10000000000.01\n2026-04-03,RENT,-10000000000.00';
    expect(readCsv(text)).toMatchObject({
      kind: 'rows',
      rows: [{ cents: -100 }, { cents: -1e12 }],
      skipped: [{ line: 3, why }],
    });
  });

  it('leaves its row and the balance of an OFX file out', () => {
    const read = readOfx(paidToLidl(['-1.00', '99999999999.00'], '99999999999.00', '20260401'));
    expect(read).toMatchObject({
      rows: [{ cents: -100 }],
      skipped: [
        { line: 8, why },
        { line: 13, why },
      ],
    });
    expect(read).not.toHaveProperty('balance');
  });
});

/** An OFX file with a payment to LIDL for each amount, and a balance. */
const paidToLidl = (amounts: string[], balance: string, on: string) =>
  [
    '<OFX>',
    '<CURDEF>GBP',
    ...amounts.flatMap((a) => ['<STMTTRN>', '<DTPOSTED>20260401', `<TRNAMT>${a}`, '<NAME>LIDL', '</STMTTRN>']),
    '<LEDGERBAL>',
    `<BALAMT>${balance}`,
    `<DTASOF>${on}`,
    '</LEDGERBAL>',
    '</OFX>',
  ].join('\n');

describe('a balance from before 1970', () => {
  it('is left out with a reason, and one of 1970 is kept', () => {
    const read = readOfx(paidToLidl(['-1.00'], '5.00', '19691231'));
    expect(read).toMatchObject({
      skipped: [{ line: 8, why: 'It is a balance from before 1970, which quail does not keep.' }],
    });
    expect(read).not.toHaveProperty('balance');
    expect(readOfx(paidToLidl(['-1.00'], '5.00', '19700101'))).toMatchObject({
      skipped: [],
      balance: { cents: 500, on: '1970-01-01' },
    });
  });
});

describe('a long description', () => {
  const long = `LIDL ${'🛒'.repeat(600)}`;
  const kept = `LIDL ${'🛒'.repeat(495)}`;

  it('is cut to 500 characters, never inside one', () => {
    expect(readCsv(`Date,Description,Amount\n2026-04-01,${long},-1.00\n2026-04-02,ALDI,-2.00`)).toMatchObject({
      rows: [{ description: kept }, { description: 'ALDI' }],
    });
    expect(readOfx(paidToLidl(['-1.00'], '5.00', '20260401').replace('LIDL', long))).toMatchObject({
      rows: [{ description: kept }],
    });
  });

  it('gives a merchant of 500 characters at most, also when capitals are longer', () => {
    expect([...merchantOf('ŉa '.repeat(166))].length).toBeLessThanOrEqual(500);
  });
});
