import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeMoneyDb } from '../src/money/db';
import { applyImport, listImports, previewImport, undoImport } from '../src/money/import';
import { listTransactions, saveAccount, setBalance, setCurrency } from '../src/money/records';
import type { CsvMapping } from '../src/money/types';
import { FakeEvent } from './fake-dom';
import { stubDataFolder } from './money-fixture';
import { engine, moneyPage } from './money-mounted';
import { DATA, replyFor } from './money-page-fixture';

/*
 * The Money page over the engine's real importing code: what the owner is asked and answers there, and what is in the
 * records afterwards. All statements are made up.
 */

vi.mock('@astryxdesign/core/Selector', async () => (await import('./money-mounted')).selectorMock);

const { page, open, said, send, tick, fields } = moneyPage();
const settle = () => page.key('Shift');
/** The names of the Undo buttons. */
const undos = () =>
  page.win.document
    .querySelectorAll('button')
    .map((b) => b.getAttribute('aria-label') ?? '')
    .filter((name) => name.startsWith('Undo'));

let card: number;
beforeEach(() => {
  stubDataFolder('money-import-engine');
  setCurrency('GBP');
  card = saveAccount({ name: 'Visa', kind: 'card' }).id;
});
afterEach(() => {
  closeMoneyDb();
  vi.unstubAllEnvs();
});

function realEngine() {
  const texts = new Map<string, string>();
  const text = (upload: unknown) => texts.get(upload as string) ?? '';
  return engine({
    'money.overview': () =>
      replyFor({
        ...DATA,
        accounts: [{ id: card, name: 'Visa', kind: 'card' }],
        investments: undefined,
        investmentValues: [],
      }),
    'money.upload': (p) => {
      texts.set(p.upload as string, text(p.upload) + p.text);
      return { received: 1 };
    },
    'money.preview': (p) => previewImport(card, text(p.upload), p.mapping as CsvMapping | undefined),
    'money.import': (p) => applyImport(card, text(p.upload), p.mapping as CsvMapping | undefined),
    'money.imports': () => ({ imports: listImports() }),
    'money.undo': (p) => undoImport(p.importId as number),
    'money.transactions': () => ({ rows: [], total: 0 }),
  });
}

async function drop(name: string, text: string) {
  const event = new FakeEvent('drop');
  Object.assign(event, { dataTransfer: { types: ['Files'], files: [new File([text], name)], items: [] } });
  page.win.document.querySelector('.money')?.dispatchEvent(event);
  await settle();
  await settle();
}

const csv = (...lines: string[]) => ['Date,Description,Amount', ...lines].join('\n');
const DECEMBER = csv(
  '2026-12-14,SHOE SHOP,40.00',
  '2026-12-15,GROCER,60.00',
  '2026-12-16,DIRECTPAY FULL BALANCE,-500.00',
);
const JANUARY = csv('2027-01-14,SHOE SHOP,25.00', '2027-01-16,DIRECTPAY FULL BALANCE,-100.00');
const amounts = () =>
  Object.fromEntries(listTransactions({ limit: 100 }).map((t) => [`${t.on} ${t.description}`, t.cents]));

describe('a card statement that leaves the sign open', () => {
  it('goes in neither way by Continue alone', async () => {
    await open(realEngine().request);
    await drop('december.csv', DECEMBER);
    expect(page.text()).toContain('How are purchases written?');
    expect(page.text()).toContain('SHOE SHOP: £40.00 out');
    expect(page.text()).toContain('SHOE SHOP: £40.00 in');
    await send('Continue');
    await send('Continue');
    expect(said()).toContain('Choose how purchases are written.');
    expect(page.controls('Import 3 transactions')).toHaveLength(0);
    // Nothing was answered, so nothing is remembered: the next file is asked about as well.
    expect(previewImport(card, JANUARY).read).toMatchObject({ kind: 'ask', sign: true });
  });

  it.each([
    ['As positive amounts', -1],
    ['With a minus', 1],
  ])('goes in as answered, and so does next month’s: %s', async (answer, sign) => {
    await open(realEngine().request);
    await drop('december.csv', DECEMBER);
    await tick(answer);
    await send('Continue');
    await page.press('Import 3 transactions');
    expect(amounts()).toEqual({
      '2026-12-14 SHOE SHOP': 4000 * sign,
      '2026-12-15 GROCER': 6000 * sign,
      '2026-12-16 DIRECTPAY FULL BALANCE': -50000 * sign,
    });
    await page.press('Done');
    await drop('january.csv', JANUARY);
    expect(page.text()).not.toContain('How are purchases written?');
    await page.press('Import 2 transactions');
    expect(amounts()['2027-01-14 SHOE SHOP']).toBe(2500 * sign);
    expect(amounts()['2027-01-16 DIRECTPAY FULL BALANCE']).toBe(-10000 * sign);
  });

  it('has the answer filled in when it is changed after the preview, and forgets it with an Undo', async () => {
    await open(realEngine().request);
    await drop('december.csv', DECEMBER);
    await tick('With a minus');
    await send('Continue');
    await page.press('Change how it’s read');
    expect((fields('With a minus')[0] as unknown as { checked: boolean }).checked).toBe(true);
    await tick('As positive amounts');
    await send('Continue');
    await page.press('Import 3 transactions');
    expect(amounts()['2026-12-14 SHOE SHOP']).toBe(-4000);
    await page.press('Undo: december.csv');
    expect(amounts()).toEqual({});
    await page.press('Done');
    await drop('january.csv', JANUARY);
    expect(page.text()).toContain('How are purchases written?');
  });
});

describe('an account that turns out to be a card', () => {
  // A checking account says that money out has a minus, so its files are never asked about.
  const PURCHASES = csv('2026-12-14,SHOE SHOP,40.00', '2026-12-15,GROCER,-60.00');
  const NEXT = csv('2027-01-14,SHOE SHOP,25.00', '2027-01-15,GROCER,-10.00');
  const read = (text: string) => previewImport(card, text).read;

  beforeEach(() => {
    saveAccount({ id: card, name: 'Visa', kind: 'checking' });
  });

  it('is asked again how its purchases are written', async () => {
    await open(realEngine().request);
    await drop('december.csv', PURCHASES);
    await page.press('Import 2 transactions');
    await page.press('Done');
    expect(read(NEXT).kind).toBe('rows');
    saveAccount({ id: card, name: 'Visa', kind: 'card' });
    await drop('january.csv', NEXT);
    expect(page.text()).toContain('How are purchases written?');
    await tick('As positive amounts');
    await send('Continue');
    await page.press('Import 2 transactions');
    expect(amounts()['2027-01-14 SHOE SHOP']).toBe(-2500);
  });

  it('is asked nothing again when it only gets another name or a kind of the same side', () => {
    applyImport(card, PURCHASES);
    saveAccount({ id: card, name: 'Joint', kind: 'savings' });
    expect(read(NEXT).kind).toBe('rows');
  });

  it('remembers how its files are read when the change is refused', () => {
    applyImport(card, PURCHASES);
    setBalance(card, 100, '2026-12-20');
    expect(() => saveAccount({ id: card, name: 'Visa', kind: 'card' })).toThrow('Type what you owe');
    expect(read(NEXT).kind).toBe('rows');
  });
});

describe('an import, once the page was left', () => {
  it('can be undone from the list, whole', async () => {
    const TRANSACTIONS = { page: 'money', tab: 'transactions' } as const;
    await open(realEngine().request);
    await drop('december.csv', DECEMBER);
    await tick('As positive amounts');
    await send('Continue');
    await page.press('Import 3 transactions');
    await page.close();
    await open(realEngine().request, TRANSACTIONS);
    expect(page.controls('Undo: december.csv')).toHaveLength(0);
    await page.press('Imports');
    const [undo] = undos();
    await page.press(undo);
    expect(page.text()).toContain('3 transactions go from Visa');
    expect(listTransactions({ limit: 10 })).toHaveLength(3);
    await page.press(undo);
    expect(listTransactions({ limit: 10 })).toEqual([]);
    expect(page.text()).toContain('No imports to undo.');
  });
});
