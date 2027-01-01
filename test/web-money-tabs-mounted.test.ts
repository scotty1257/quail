import { describe, expect, it, vi } from 'vitest';
import { UPLOAD_LIMITS } from '../src/engine/protocol/version';
import {
  type CsvMapping,
  type Holding,
  READ_THE_OTHER_WAY,
  type Rule,
  type StatementRow,
  type Transaction,
} from '../src/money/types';
import { timeOfDay } from '../web/src/sessions';
import { FakeEvent, type FakeNode } from './fake-dom';
import { type Answers, engine, moneyPage, type Params } from './money-mounted';
import { DATA, emptyReply, fullReply, replyFor, TODAY } from './money-page-fixture';

/*
 * Importing statements and the Transactions, Budgets and Investments tabs, as their owner uses them. The worst faults
 * here are silent ones: a statement added twice or to the wrong account, an amount that the owner isn't shown, a
 * category changed on rows that weren't selected. All data is made up.
 */

vi.mock('@astryxdesign/core/Selector', async () => (await import('./money-mounted')).selectorMock);

const { page, open, said, fields, typed, type, send, choose, tick } = moneyPage();

const settle = () => page.key('Shift');
/** The names of the Undo buttons. */
const undos = () =>
  page.win.document
    .querySelectorAll('button')
    .map((b) => b.getAttribute('aria-label') ?? '')
    .filter((name) => name.startsWith('Undo'));

const all = (selector: string) => page.win.document.querySelectorAll(selector);
const names = (selector: string) => all(selector).map((n) => n.textContent);
const refuse = (sentence: string) => () => {
  throw new Error(sentence);
};

/** An answer that the test gives when it wants to. */
function held<T>() {
  let give = (_: T) => {};
  const promise = new Promise<T>((yes) => {
    give = yes;
  });
  const resolve = (value: T) => {
    give(value);
    return settle();
  };
  return { promise, resolve };
}

/** Whether the radio button or box with this name is on. */
const chosen = (name: string) => (fields(name)[0] as unknown as { checked?: boolean }).checked === true;

// ── importing ───────────────────────────────────────────────────────────────

const ONE_ACCOUNT = { ...DATA, accounts: DATA.accounts.slice(0, 1), investments: undefined, investmentValues: [] };
const oneAccount = () => replyFor(ONE_ACCOUNT);

const CSV = 'Date,Description,Amount\n03/04/2026,LIDL,-12.50\n05/04/2026,PAY,2000.00\n';
const file = (name: string, text: string | Uint8Array = CSV) => new File([text as BlobPart], name);

const ROWS: StatementRow[] = [
  { on: '2026-04-03', cents: -1250, description: 'LIDL' },
  { on: '2026-04-05', cents: 200000, description: 'PAY' },
];
const MAPPING: CsvMapping = {
  date: 0,
  description: [1],
  dateOrder: 'dmy',
  decimal: '.',
  amount: { column: 2, flip: false },
};
const preview = (over: Params = {}) => ({
  fresh: 2,
  known: 0,
  skipped: [],
  sample: ROWS,
  read: { kind: 'rows', rows: ROWS, skipped: [], mapping: MAPPING },
  ...over,
});
const ask = (about: 'dateOrder' | 'columns', guess: Partial<CsvMapping>, over: Params = {}) => ({
  fresh: 0,
  known: 0,
  skipped: [],
  sample: [],
  read: {
    kind: 'ask',
    about,
    header: ['Date', 'Description', 'Amount'],
    sample: [
      ['03/04/2026', 'LIDL', '12.50'],
      ['05/04/2026', 'SHOE SHOP', '40.00'],
    ],
    guess,
    ...over,
  },
});

/** An engine with one account that takes any statement; the texts of its uploads are kept by their names. */
function importer(answers: Answers = {}) {
  const texts = new Map<string, string>();
  const made = engine({
    'money.overview': oneAccount,
    'money.upload': ({ upload, text }) => {
      texts.set(upload as string, (texts.get(upload as string) ?? '') + text);
      return { received: 1 };
    },
    'money.preview': () => preview(),
    'money.import': () => ({ importId: 7, added: 2 }),
    'money.undo': () => ({ removed: 2 }),
    'money.transactions': () => ({ rows: [], total: 0 }),
    ...answers,
  });
  return { ...made, texts };
}

/** Drops files on the page. */
async function drop(...files: File[]) {
  const event = new FakeEvent('drop');
  Object.assign(event, { dataTransfer: { types: ['Files'], files, items: [] } });
  page.win.document.querySelector('.money')?.dispatchEvent(event);
  await settle();
  await settle();
}

const panel = () => {
  const found = page.win.document.querySelector('.money-import');
  if (!found) throw new Error('nothing is being imported');
  return found;
};

describe('importing a statement', () => {
  it('shows a preview of a dropped file, and adds nothing until Import', async () => {
    const { request, asked, texts } = importer();
    await open(request);
    await drop(file('april.csv'));
    expect([...texts.values()]).toEqual([CSV]);
    const text = panel().textContent;
    for (const words of ['april.csv', 'Everyday checking', '2 new', 'LIDL', '-£12.50', '£2,000.00', '3 Apr 2026'])
      expect(text).toContain(words);
    expect(text).toContain('“Amount”, with the signs as they are in the file');
    expect(asked('money.import')).toEqual([]);
    await page.press('Import 2 transactions');
    expect(asked('money.import')).toEqual([{ upload: [...texts.keys()][0], accountId: 1 }]);
    expect(page.text()).toContain('2 transactions from april.csv added to Everyday checking.');
    expect(said()).toContain('2 transactions from april.csv added');
    expect(asked('money.overview')).toHaveLength(2);
    await page.press('Undo: april.csv');
    expect(asked('money.undo')).toEqual([{ importId: 7 }]);
    expect(said()).toContain('2 transactions from april.csv removed again.');
    expect(page.controls('Undo: april.csv')).toHaveLength(0);
    expect(asked('money.overview')).toHaveLength(3);
    expect(page.focused()).not.toBe('nothing');
  });

  it('adds a statement once, however often Import is pressed', async () => {
    const answer = held<unknown>();
    const { request, asked } = importer({ 'money.import': () => answer.promise });
    await open(request);
    await drop(file('april.csv'));
    const [button] = page.controls('Import 2 transactions');
    button.dispatchEvent(new FakeEvent('click'));
    button.dispatchEvent(new FakeEvent('click'));
    await settle();
    expect(page.controls('Cancel')[0].getAttribute('aria-disabled')).toBe('true');
    await answer.resolve({ importId: 1, added: 2 });
    expect(asked('money.import')).toHaveLength(1);
  });

  it('asks which account a statement is from when there are several, and never assumes one', async () => {
    const { request, asked } = importer({ 'money.overview': () => fullReply() });
    await open(request);
    await drop(file('april.csv'));
    expect(asked('money.preview')).toEqual([]);
    expect(panel().textContent).toContain('Which account is this statement from?');
    await choose('Account', 'Credit card');
    expect(asked('money.preview')).toMatchObject([{ accountId: 3 }]);
    expect(panel().textContent).toContain('2 new');
    await page.press('Import 2 transactions');
    expect(asked('money.import')).toMatchObject([{ accountId: 3 }]);
  });

  it('drops the preview, and the answers given, when another account is chosen', async () => {
    const second = held<unknown>();
    const { request, asked } = importer({
      'money.overview': () => fullReply(),
      'money.preview': ({ accountId, mapping }) =>
        accountId === 3 ? second.promise : mapping ? preview() : ask('dateOrder', { ...MAPPING, dateOrder: undefined }),
    });
    await open(request);
    await drop(file('april.csv'));
    await choose('Account', 'Everyday checking');
    await tick('The day');
    await send('Continue');
    expect(page.controls('Import 2 transactions')).toHaveLength(1);
    await choose('Account', 'Credit card');
    // A bank account's signs say nothing about a card's, so the engine has to work them out again.
    expect(asked('money.preview').at(-1)).not.toHaveProperty('mapping');
    expect(page.controls('Import 2 transactions')).toHaveLength(0);
    await second.resolve(preview({ fresh: 1, known: 1 }));
    await page.press('Import 1 transaction');
    expect(asked('money.import')).toMatchObject([{ accountId: 3 }]);
  });

  it('asks which comes first, the day or the month, with a date from the file', async () => {
    const { request, asked } = importer({
      'money.preview': ({ mapping }) => (mapping ? preview() : ask('dateOrder', { ...MAPPING, dateOrder: undefined })),
    });
    await open(request);
    await drop(file('april.csv'));
    const text = panel().textContent;
    expect(text).toContain('Which comes first, the day or the month?');
    expect(text).toContain('03/04/2026 is 3 April 2026');
    expect(text).toContain('03/04/2026 is 4 March 2026');
    await send('Continue');
    expect(asked('money.preview')).toHaveLength(1);
    expect(said()).toContain('Choose which comes first.');
    await tick('The month');
    await send('Continue');
    const mapping = { ...MAPPING, dateOrder: 'mdy' };
    expect(asked('money.preview')[1]).toMatchObject({ mapping });
    expect(asked('money.import')).toEqual([]);
    await page.press('Import 2 transactions');
    expect(asked('money.import')).toMatchObject([{ mapping }]);
  });

  it('lets the columns be chosen, one amount or two, and which way purchases are written', async () => {
    const { request, asked } = importer({
      'money.preview': ({ mapping }) =>
        mapping
          ? preview({
              read: {
                kind: 'rows',
                rows: ROWS,
                skipped: [],
                mapping: { ...MAPPING, amount: { column: 2, flip: true } },
              },
            })
          : ask('columns', { date: 0, description: [1], amount: { column: 2, flip: false } }, { sign: true }),
    });
    await open(request);
    await drop(file('card.csv'));
    expect(panel().textContent).toContain('SHOE SHOP');
    await send('Continue');
    expect(said()).toMatch(/Choose which comes first|Choose how decimals are written/);
    await tick('The day');
    await send('Continue');
    expect(said()).toContain('Choose how decimals are written.');
    expect(asked('money.preview')).toHaveLength(1);
    await choose('Decimals', 'point');
    await send('Continue');
    expect(said()).toContain('Choose how purchases are written.');
    expect(asked('money.preview')).toHaveLength(1);
    expect(panel().textContent).toContain('LIDL: £12.50 out');
    await tick('As positive amounts');
    await send('Continue');
    expect(asked('money.preview')[1]).toMatchObject({ mapping: { ...MAPPING, amount: { column: 2, flip: true } } });
    // The way back from a preview that looks wrong, with what was chosen still there.
    await page.press('Change how it’s read');
    expect(chosen('As positive amounts')).toBe(true);
    await choose('Amounts', 'Two columns');
    await choose('Money out', 'Amount');
    await send('Continue');
    expect(said()).toContain('Choose the money in column.');
    await choose('Money in', 'Amount');
    await send('Continue');
    expect(said()).toContain('Choose a different column for each.');
    await choose('Money in', 'Description');
    await choose('Description', 'Date');
    await send('Continue');
    expect(said()).toContain('Choose a different column for each.');
    expect(asked('money.preview')).toHaveLength(2);
  });

  it('sends money out and money in as they were chosen', async () => {
    const { request, asked } = importer({
      'money.preview': ({ mapping }) =>
        mapping
          ? preview()
          : ask(
              'columns',
              {},
              { header: ['When', 'What', 'Paid', 'Got'], sample: [['2026-04-03', 'LIDL', '1.00', '']] },
            ),
    });
    await open(request);
    await drop(file('pair.csv'));
    await choose('Date', 'When');
    await choose('Description', 'What');
    await choose('Amounts', 'Two columns');
    await choose('Money out', 'Paid');
    await choose('Money in', 'Got');
    await choose('Decimals', 'point');
    await send('Continue');
    expect(asked('money.preview')[1]).toMatchObject({
      mapping: { date: 0, description: [1], amount: { debit: 2, credit: 3 }, decimal: '.' },
    });
  });

  it('asks how purchases are written by itself when that is all it can’t tell', async () => {
    const { request, asked } = importer({
      'money.preview': ({ mapping }) => (mapping ? preview() : ask('columns', MAPPING, { sign: true })),
    });
    await open(request);
    await drop(file('card.csv'));
    const text = panel().textContent;
    expect(text).toContain('How are purchases written?');
    expect(text).toContain('LIDL: £12.50 in');
    expect(text).toContain('LIDL: £12.50 out');
    expect(page.controls('Decimals')).toHaveLength(0);
    expect([chosen('With a minus'), chosen('As positive amounts')]).toEqual([false, false]);
    await send('Continue');
    expect(said()).toContain('Choose how purchases are written.');
    expect(asked('money.preview')).toHaveLength(1);
    await tick('With a minus');
    await send('Continue');
    expect(asked('money.preview')[1]).toMatchObject({ mapping: MAPPING });
  });

  it('asks for the order of the dates beside it when that is open too', async () => {
    const { request, asked } = importer({
      'money.preview': ({ mapping }) =>
        mapping ? preview() : ask('columns', { ...MAPPING, dateOrder: undefined }, { sign: true }),
    });
    await open(request);
    await drop(file('card.csv'));
    await tick('As positive amounts');
    await send('Continue');
    expect(said()).toContain('Choose which comes first.');
    expect(asked('money.preview')).toHaveLength(1);
    await tick('The month');
    await send('Continue');
    expect(asked('money.preview')[1]).toMatchObject({
      mapping: { ...MAPPING, dateOrder: 'mdy', amount: { column: 2, flip: true } },
    });
  });

  it('lets a file without a header be read another way, with its columns by number', async () => {
    const { request } = importer();
    await open(request);
    await drop(file('bare.csv', '03/04/2026,LIDL,-12.50\n05/04/2026,PAY,2000.00\n'));
    await page.press('Change how it’s read');
    expect(page.controls('Amount')[0].textContent).toBe('Column 3');
    expect(panel().textContent).toContain('LIDL: £12.50 out');
    expect(chosen('With a minus')).toBe(true);
    await choose('Amount', 'Column 2');
    // Another column's signs say nothing of this one's.
    expect(chosen('With a minus')).toBe(false);
    await page.press('Back');
    expect(page.controls('Import 2 transactions')).toHaveLength(1);
  });

  it('keeps what was chosen in the form about its columns while an Undo asks for the preview again', async () => {
    const BARE = '03/04/2026,LIDL,-12.50\n05/04/2026,PAY,2000.00\n';
    const again = held<unknown>();
    let isUndone = false;
    const { request, asked } = importer({
      'money.undo': () => {
        isUndone = true;
        return { removed: 2 };
      },
      'money.preview': () => (isUndone ? again.promise : preview()),
    });
    await open(request);
    await drop(file('one.csv', BARE), file('two.csv', BARE));
    await page.press('Import 2 transactions');
    await page.press('Change how it’s read');
    await choose('Description', 'Column 3');
    await choose('Amount', 'Column 2');
    await tick('As positive amounts');
    const isKept = () => {
      expect(page.controls('Description')[0]?.textContent).toBe('Column 3');
      expect(page.controls('Amount')[0]?.textContent).toBe('Column 2');
      expect(chosen('As positive amounts')).toBe(true);
    };
    await page.press('Undo: one.csv');
    isKept();
    await again.resolve(preview());
    isKept();
    await send('Continue');
    expect(asked('money.preview').at(-1)?.mapping).toMatchObject({
      description: [2],
      amount: { column: 1, flip: true },
    });
  });

  it('keeps the account while a statement is on its way into it', async () => {
    const answer = held<unknown>();
    const { request } = importer({ 'money.overview': () => fullReply(), 'money.import': () => answer.promise });
    await open(request);
    await drop(file('april.csv'));
    await choose('Account', 'Credit card');
    expect(page.controls('Account')[0].getAttribute('aria-disabled')).not.toBe('true');
    await page.press('Import 2 transactions');
    expect(page.controls('Account')[0].getAttribute('aria-disabled')).toBe('true');
    await answer.resolve({ importId: 1, added: 2 });
  });

  it('asks for an open preview again after an Undo, before Import works', async () => {
    const again = held<unknown>();
    let isUndone = false;
    const { request, asked } = importer({
      'money.undo': () => {
        isUndone = true;
        return { removed: 2 };
      },
      'money.preview': () => (isUndone ? again.promise : preview({ fresh: 1, known: 1 })),
    });
    await open(request);
    await drop(file('one.csv'), file('two.csv'));
    await page.press('Import 1 transaction');
    expect(panel().textContent).toContain('1 already in');
    await page.press('Undo: one.csv');
    expect(page.controls('Import 1 transaction')).toHaveLength(0);
    await again.resolve(preview());
    await page.press('Import 2 transactions');
    expect(asked('money.import')).toHaveLength(2);
    // The file itself was not sent again.
    expect(asked('money.upload')).toHaveLength(2);
  });

  it('offers no Import for a statement read the other way round, until the earlier one is undone', async () => {
    const { request, asked } = importer({ 'money.preview': () => preview({ reversed: true }) });
    await open(request);
    await drop(file('april.csv'));
    expect(panel().textContent).toContain(READ_THE_OTHER_WAY);
    expect(page.controls('Import 2 transactions')).toHaveLength(0);
    expect(page.controls('Change how it’s read')).toHaveLength(1);
    expect(asked('money.import')).toEqual([]);
  });

  it('says that amounts have to be checked when the lines are uneven, and still imports', async () => {
    const { request, asked } = importer({ 'money.preview': () => preview({ uneven: true }) });
    await open(request);
    await drop(file('april.csv'));
    expect(panel().textContent).toContain(
      'The lines in this file have different lengths. Check the amounts before you add them.',
    );
    await page.press('Import 2 transactions');
    expect(asked('money.import')).toHaveLength(1);
  });

  it('shows every row when asked, what was left out and why, and how many more there are', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ ...ROWS[0], description: `SHOP ${i + 1}.` }));
    const skipped = [{ line: 9, why: 'It is a balance, not a transaction.' }];
    const { request } = importer({
      'money.preview': () =>
        preview({
          fresh: 25,
          known: 5,
          skipped,
          sample: rows.slice(0, 8),
          read: { kind: 'rows', rows, skipped, mapping: MAPPING },
          leftOut: { rows: 10, skipped: 4 },
        }),
    });
    await open(request);
    await drop(file('long.csv'));
    const text = () => panel().textContent;
    expect(text()).toContain('25 new');
    expect(text()).toContain('5 already in Everyday checking');
    expect(text()).toContain('5 lines left out');
    expect(text()).toContain('Line 9: It is a balance, not a transaction.');
    expect(text()).toContain('and 4 more');
    expect(text()).not.toMatch(/error/i);
    expect(text()).not.toContain('SHOP 20.');
    await page.press('Show more rows');
    expect(text()).toContain('SHOP 20.');
    expect(text()).toContain('10 more transactions are in the file');
  });

  it('offers no Undo when the account had them all', async () => {
    const { request } = importer({
      'money.preview': () => preview({ fresh: 0, known: 2 }),
      'money.import': () => ({ added: 0 }),
    });
    await open(request);
    await drop(file('april.csv'));
    expect(panel().textContent).toContain('Everyday checking has all of these already.');
    await page.press('Import');
    expect(page.text()).toContain('Nothing was added: Everyday checking has everything in april.csv already.');
    expect(page.controls('Undo: april.csv')).toHaveLength(0);
  });

  it('takes several files one after another, each with its own preview, past one that is refused or left', async () => {
    const { request, asked, texts } = importer({
      'money.preview': ({ upload }) => {
        if (texts.get(upload as string)?.includes('EUR'))
          throw new Error('This statement is in EUR, and your accounts are in GBP. Import one in GBP.');
        return preview();
      },
    });
    await open(request);
    await drop(file('one.csv'), file('two.ofx', 'EUR'), file('three.csv'), file('four.csv'));
    expect(panel().textContent).toContain('one.csv');
    expect(panel().textContent).toContain('File 1 of 4');
    expect(texts.size).toBe(1);
    await page.press('Import 2 transactions');
    expect(panel().textContent).toContain('two.ofx');
    expect(panel().textContent).toContain('This statement is in EUR, and your accounts are in GBP. Import one in GBP.');
    expect(page.controls('Import 2 transactions')).toHaveLength(0);
    await page.press('Skip this file');
    expect(panel().textContent).toContain('three.csv');
    await page.press('Skip this file');
    expect(panel().textContent).toContain('File 4 of 4');
    await page.press('Import 2 transactions');
    expect(asked('money.import')).toHaveLength(2);
    expect(page.controls('Undo: one.csv')).toHaveLength(1);
    expect(page.controls('Undo: four.csv')).toHaveLength(1);
    await page.press('Done');
    expect(page.win.document.querySelector('.money-import')).toBeNull();
    expect(page.focused()).toBe('Import a statement');
  });

  it('drops a late answer for the file before', async () => {
    const first = held<unknown>();
    let asks = 0;
    const { request } = importer({
      'money.preview': () => (++asks === 1 ? first.promise : preview({ fresh: 1, known: 1 })),
    });
    await open(request);
    await drop(file('one.csv'), file('two.csv'));
    await page.press('Skip this file');
    await first.resolve(preview({ fresh: 99 }));
    expect(panel().textContent).toContain('two.csv');
    expect(panel().textContent).toContain('1 new');
    expect(panel().textContent).not.toContain('99');
  });

  it('sends no more of a file, and adds nothing, once the page is closed', async () => {
    const part = held<unknown>();
    const { request, asked } = importer({ 'money.upload': () => part.promise });
    await open(request);
    await drop(file('long.csv', 'x'.repeat(UPLOAD_LIMITS.partBytes * 2 + 5)));
    expect(asked('money.upload')).toHaveLength(1);
    expect(asked('money.upload')[0]).toMatchObject({ part: 1, parts: 3 });
    await page.close();
    await part.resolve({ received: 1 });
    expect(asked('money.upload')).toHaveLength(1);
    expect(asked('money.preview')).toEqual([]);
    expect(asked('money.import')).toEqual([]);
  });

  it('looks at the file again after an import that failed, so nothing is taken for added', async () => {
    let tries = 0;
    const { request, asked } = importer({
      'money.preview': () => (tries === 0 ? preview() : preview({ fresh: 0, known: 2 })),
      'money.import': () => {
        tries++;
        throw new Error('Quail can’t tell whether that went through.');
      },
    });
    await open(request);
    await drop(file('april.csv'));
    await page.press('Import 2 transactions');
    expect(said()).toContain('Quail can’t tell whether that went through.');
    expect(asked('money.upload')).toHaveLength(2);
    expect(panel().textContent).toContain('Everyday checking has all of these already.');
    expect(asked('money.overview')).toHaveLength(2);
  });

  it('sends the file again when the connection dropped, since the engine lets go of it then', async () => {
    let isDropped = false;
    const { request, asked } = importer({
      'money.preview': () => {
        if (isDropped) return preview();
        isDropped = true;
        throw Object.assign(new Error('The connection dropped.'), { code: 'offline' });
      },
    });
    await open(request);
    await drop(file('april.csv'));
    await settle();
    const [first, second] = asked('money.upload').map((p) => p.upload);
    expect(second).not.toBe(first);
    await page.press('Import 2 transactions');
    expect(asked('money.import')).toEqual([{ upload: second, accountId: 1 }]);
  });

  it('says so when every amount is money in, as purchases read the wrong way are', async () => {
    const rows = ROWS.map((r) => ({ ...r, cents: Math.abs(r.cents) }));
    const read = { kind: 'rows', rows, skipped: [], mapping: MAPPING };
    const { request } = importer({ 'money.preview': () => preview({ sample: rows, read }) });
    await open(request);
    await drop(file('card.csv'));
    expect(panel().textContent).toContain('All of it is money in.');
  });

  it('leaves a dropped folder to the app', async () => {
    const { request, asked } = importer();
    await open(request);
    const event = new FakeEvent('drop');
    const folder = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) };
    Object.assign(event, { dataTransfer: { types: ['Files'], files: [file('folder')], items: [folder] } });
    page.win.document.querySelector('.money')?.dispatchEvent(event);
    await settle();
    expect(event.defaultPrevented).toBe(false);
    expect(asked('money.upload')).toEqual([]);
  });

  it('says plainly that a file is too large or no statement, and sends none of it', async () => {
    const { request, asked } = importer();
    await open(request);
    const large = file('large.csv');
    Object.defineProperty(large, 'size', { value: UPLOAD_LIMITS.bytes + 1 });
    await drop(large, file('photo.csv', new Uint8Array([0x89, 0x50, 0, 0])));
    expect(panel().textContent).toContain('A statement can be at most 16 MiB.');
    await page.press('Skip this file');
    expect(panel().textContent).toContain('isn’t a statement Quail can read');
    expect(asked('money.upload')).toEqual([]);
  });

  it('makes the first account on the way', async () => {
    let isAdded = false;
    const { request, asked } = importer({
      'money.overview': () => (isAdded ? oneAccount() : emptyReply()),
      'money.account.save': (p) => {
        isAdded = true;
        return { account: { id: 1, name: p.name, kind: p.kind } };
      },
    });
    await open(request);
    await drop(file('april.csv'));
    expect(page.text()).not.toContain('Drop a bank statement here');
    expect(asked('money.preview')).toEqual([]);
    await type('Name', 'Everyday checking');
    await choose('Currency', 'GBP');
    page.controls('Name')[0].focus();
    await page.submit();
    expect(asked('money.account.save')).toMatchObject([{ name: 'Everyday checking', currency: 'GBP' }]);
    expect(asked('money.preview')).toMatchObject([{ accountId: 1 }]);
    expect(panel().textContent).toContain('-£12.50');
    expect(page.focused()).not.toBe('nothing');
  });

  it('takes the files of the picker, which every button opens', async () => {
    const { request, asked } = importer();
    await open(request);
    const picker = page.win.document.querySelectorAll('input').find((n) => n.hasAttribute('accept'))!;
    const click = vi.fn();
    Object.assign(picker, { click });
    await page.press('Import a statement');
    expect(click).toHaveBeenCalledTimes(1);
    Object.assign(picker, { files: [file('april.csv')] });
    picker.dispatchEvent(new FakeEvent('change'));
    await settle();
    await settle();
    expect(asked('money.preview')).toHaveLength(1);
  });
});

// ── transactions ────────────────────────────────────────────────────────────

const row = (id: number, over: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId: 1,
  on: '2026-12-10',
  cents: -1000 - id,
  description: `CARD ${id}`,
  merchant: 'Lidl',
  suggested: false,
  ...over,
});

/** An engine that keeps transactions and answers for them in pages, as the real one does. */
function book(all: Transaction[], answers: Answers = {}, pageSize = 100) {
  let rows = all;
  let rules: Rule[] = [{ id: 5, merchant: 'Streamly', category: 'Subscriptions' }];
  const found = ({ q, accountId, category, from, to }: Params) =>
    rows.filter(
      (t) =>
        (!q || t.merchant.toLowerCase().includes(String(q).toLowerCase())) &&
        (accountId === undefined || t.accountId === accountId) &&
        (category === undefined || (t.category ?? null) === category) &&
        (!from || t.on >= String(from)) &&
        (!to || t.on <= String(to)),
    );
  return engine({
    'money.transactions': (p) => {
      const before = p.before as { id: number } | undefined;
      const from = before ? found(p).findIndex((t) => t.id === before.id) + 1 : 0;
      const shown = found(p).slice(from, from + pageSize);
      const last = shown.at(-1);
      const isMore = from + pageSize < found(p).length;
      return { rows: shown, total: found(p).length, ...(isMore && last && { next: { on: last.on, id: last.id } }) };
    },
    'money.edit': ({ ids, category, note, always }) => {
      const merchant = rows.find((t) => t.id === (ids as number[])[0])?.merchant;
      rows = rows.map((t) =>
        (ids as number[]).includes(t.id) || (always && t.merchant === merchant && !t.category)
          ? {
              ...t,
              ...(category !== undefined && { category: (category as string | null) ?? undefined, suggested: false }),
              ...(note !== undefined && { note: (note as string | null) ?? undefined }),
            }
          : t,
      );
      return { changed: (ids as number[]).length };
    },
    'money.rules': () => ({ rules }),
    'money.rule.remove': ({ id }) => ({ rules: (rules = rules.filter((r) => r.id !== id)) }),
    ...answers,
  });
}

const TRANSACTIONS = { page: 'money', tab: 'transactions' } as const;
const listed = () => all('[data-row="transaction"]').map((n) => n.querySelector('.money-row-name')?.textContent);
const rowOf = (name: string): FakeNode => {
  const found = page.win.document
    .querySelectorAll('[data-row="transaction"]')
    .find((n) => n.textContent.includes(name));
  if (!found) throw new Error(`no row ${name}`);
  return found;
};

describe('the transactions', () => {
  it('start from the route’s category and month, and say how many there are', async () => {
    const { request, asked } = book([row(1, { category: 'Eating out', merchant: 'Noodle Bar', on: '2026-11-30' })]);
    await open(request, { ...TRANSACTIONS, category: 'Eating out', month: '2026-11' });
    expect(asked('money.transactions')).toEqual([{ category: 'Eating out', from: '2026-11-01', to: '2026-11-30' }]);
    expect(listed()).toEqual(['Noodle Bar']);
    expect(page.text()).toContain('1 transaction');
    expect(page.text()).toContain('-£10.01');
  });

  it('find those without a category, and by account and words', async () => {
    const { request, asked } = book([row(1), row(2, { category: 'Other', merchant: 'Kiosk' })]);
    const { went } = await open(request, { ...TRANSACTIONS, category: 'Uncategorised' });
    expect(asked('money.transactions')).toEqual([{ category: null }]);
    await choose('Category', 'All categories');
    expect(went.at(-1)).toEqual(TRANSACTIONS);
    await choose('Account', 'Savings');
    expect(asked('money.transactions').at(-1)).toEqual({ accountId: 2 });
    expect(page.text()).toContain('No transactions match');
    await page.press('Clear filters');
    expect(asked('money.transactions').at(-1)).toEqual({});
    await type('Search', ' kiosk ');
    expect(asked('money.transactions').at(-1)).toEqual({ q: 'kiosk' });
    expect(listed()).toEqual(['Kiosk']);
  });

  it('drop the answer for a filter that has since changed', async () => {
    const late = held<unknown>();
    const { request } = engine({
      'money.transactions': ({ q }) =>
        q === 'a' ? late.promise : { rows: [row(1, { merchant: q ? 'Right' : 'All' })], total: 1 },
    });
    await open(request, TRANSACTIONS);
    await type('Search', 'a');
    await type('Search', 'ab');
    expect(listed()).toEqual(['Right']);
    await late.resolve({ rows: [row(2, { merchant: 'Wrong' })], total: 1 });
    expect(listed()).toEqual(['Right']);
  });

  it('show 100 at a time, and as many again after a change', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => row(i + 1, { merchant: `Shop ${i + 1}` }));
    const { request, asked } = book(rows);
    await open(request, TRANSACTIONS);
    expect(listed()).toHaveLength(100);
    expect(page.text()).toContain('250 transactions');
    await page.press('Show more');
    expect(asked('money.transactions').at(-1)).toEqual({ before: { on: '2026-12-10', id: 100 } });
    expect(listed()).toHaveLength(200);
    await page.press('Edit: Shop 150');
    await choose('Category', 'Groceries', 1);
    await send('Save');
    expect(listed()).toHaveLength(200);
    expect(rowOf('Shop 150').textContent).toContain('Groceries');
    // Seconds of work on a busy Mac: past 5 s it failed, and took the tests after it along.
  }, 30_000);

  it('drop the rest of a list whose filter has since changed', async () => {
    const late = held<unknown>();
    const { request } = engine({
      'money.transactions': ({ q, before }) =>
        before
          ? late.promise
          : q
            ? { rows: [row(5, { merchant: 'Right' })], total: 1 }
            : { rows: [row(1)], total: 2, next: { on: '2026-12-10', id: 1 } },
    });
    await open(request, TRANSACTIONS);
    await page.press('Show more');
    await type('Search', 'r');
    expect(listed()).toEqual(['Right']);
    await late.resolve({ rows: [row(2, { merchant: 'Wrong' })], total: 2 });
    expect(listed()).toEqual(['Right']);
  });

  it('show no more of a list that is being read again, and add to it as it is then', async () => {
    const reread = held<unknown>();
    let reads = 0;
    const next = { on: '2026-12-10', id: 1 };
    const { request, asked } = engine({
      'money.transactions': ({ before }) => {
        if (before) return { rows: [row(9, { merchant: 'Last' })], total: 2 };
        return ++reads === 1 ? { rows: [row(1)], total: 2, next } : reread.promise;
      },
      'money.edit': () => ({ changed: 1 }),
    });
    await open(request, TRANSACTIONS);
    await tick('Select Lidl');
    await choose('New category', 'Groceries');
    await page.press('Set category');
    const more = () => asked('money.transactions').filter((p) => p.before);
    expect(page.controls('Show more')[0].getAttribute('aria-disabled')).toBe('true');
    page.controls('Show more')[0].dispatchEvent(new FakeEvent('click'));
    await settle();
    expect(more()).toEqual([]);
    await reread.resolve({ rows: [row(1, { category: 'Groceries' })], total: 2, next });
    await page.press('Show more');
    expect(more()).toHaveLength(1);
    expect(listed()).toEqual(['Lidl', 'Last']);
    expect(rowOf('Lidl').textContent).toContain('Groceries');
  });

  it('say what went wrong with a change of those selected, and are read again', async () => {
    const { request, asked } = book([row(1), row(2, { merchant: 'Aldi' })], {
      'money.edit': refuse('Your money records are in use.'),
    });
    await open(request, TRANSACTIONS);
    await tick('Select Lidl');
    await choose('New category', 'Groceries');
    await page.press('Set category');
    expect(said()).toContain('Your money records are in use.');
    expect(asked('money.transactions')).toHaveLength(2);
    expect(page.text()).toContain('1 selected');
  });

  it('say how many suggestions were accepted when that stops halfway', async () => {
    const suggest = (id: number, category: string) => row(id, { category, suggested: true, merchant: `Shop ${id}` });
    const all = [1, 2, 3].map((id) => suggest(id, 'Groceries')).concat([4, 5].map((id) => suggest(id, 'Transport')));
    const { request } = book(all, {
      'money.edit': ({ ids, category }) => {
        if (category === 'Transport') throw new Error('Your money records are in use.');
        return { changed: (ids as number[]).length };
      },
    });
    await open(request, TRANSACTIONS);
    await tick('Select all 5 shown');
    await page.press('Accept 5 suggestions');
    expect(said()).toContain('3 of 5 accepted. Your money records are in use.');
  });

  it('change the category of those selected and of no others', async () => {
    const { request, asked } = book([row(1), row(2, { merchant: 'Aldi' }), row(3, { merchant: 'Kiosk' })]);
    await open(request, TRANSACTIONS);
    await tick('Select Lidl');
    await tick('Select Kiosk');
    expect(page.text()).toContain('2 selected');
    await choose('New category', 'Groceries');
    await page.press('Set category');
    expect(asked('money.edit')).toEqual([{ ids: [1, 3], category: 'Groceries' }]);
    expect(rowOf('Aldi').textContent).not.toContain('Groceries');
    expect(page.text()).not.toContain('2 selected');
    expect(said()).toContain('2 transactions are Groceries now.');
    expect(asked('money.overview')).toHaveLength(2);
  });

  it('change the rows that were selected as Set category was pressed, whatever is selected by then', async () => {
    const answer = held<unknown>();
    const { request, asked } = book([row(1), row(2, { merchant: 'Aldi' })], { 'money.edit': () => answer.promise });
    await open(request, TRANSACTIONS);
    await tick('Select Lidl');
    await choose('New category', 'Groceries');
    await page.press('Set category');
    await tick('Select Aldi');
    await page.press('Saving…');
    await answer.resolve({ changed: 1 });
    expect(asked('money.edit')).toEqual([{ ids: [1], category: 'Groceries' }]);
  });

  it('forget what was selected as soon as the filter changes', async () => {
    const late = held<unknown>();
    const { request, asked } = book([row(1), row(2, { merchant: 'Aldi' })], {
      'money.transactions': ({ q }) => (q ? late.promise : { rows: [row(1), row(2, { merchant: 'Aldi' })], total: 2 }),
    });
    await open(request, TRANSACTIONS);
    await tick('Select all 2 shown');
    expect(page.text()).toContain('2 selected');
    await type('Search', 'aldi');
    // The rows of the old filter are still there, and can't be used.
    expect(page.controls('Set category')).toHaveLength(0);
    expect(page.win.document.querySelector('[data-list="transactions"]')?.getAttribute('inert')).not.toBeNull();
    await late.resolve({ rows: [row(2, { merchant: 'Aldi' })], total: 1 });
    expect(page.text()).not.toContain('selected');
    await type('Search', '');
    expect(page.text()).not.toContain('selected');
    expect(asked('money.edit')).toEqual([]);
  });

  it('make a rule with Always use this category, and read the list again', async () => {
    const { request, asked } = book([row(1), row(2, { on: '2026-12-01' })]);
    await open(request, TRANSACTIONS);
    await page.press('Edit: Lidl, 10 Dec 2026');
    await choose('Category', 'Groceries', 1);
    await tick('Always use this category for Lidl');
    await send('Save');
    expect(asked('money.edit')).toEqual([{ ids: [1], category: 'Groceries', always: true }]);
    expect(names('[data-row="transaction"]').filter((t) => t.includes('Groceries'))).toHaveLength(2);
    expect(said()).toContain('Lidl is Groceries from now on.');
    expect(page.focused()).toMatch(/^Edit/);
  });

  it('save a note without accepting the category that was suggested', async () => {
    const { request, asked } = book([row(1, { category: 'Groceries', suggested: true })]);
    await open(request, TRANSACTIONS);
    await page.press('Edit: Lidl');
    await type('Note', 'for the party');
    await page.submit();
    expect(asked('money.edit')).toEqual([{ ids: [1], note: 'for the party' }]);
    expect(rowOf('Lidl').textContent).toContain('for the party');
    await page.press('Edit: Lidl');
    await type('Note', ' ');
    await page.submit();
    expect(asked('money.edit').at(-1)).toEqual({ ids: [1], note: null });
  });

  it('keep the form and what was typed when the engine refuses', async () => {
    const { request } = book([row(1)], { 'money.edit': refuse('Your money records are in use.') });
    await open(request, TRANSACTIONS);
    await page.press('Edit: Lidl');
    await type('Note', 'party');
    await page.submit();
    expect(said()).toContain('Your money records are in use.');
    expect(fields('Note')).toHaveLength(1);
  });

  it('mark what was suggested, to accept it one by one or as selected', async () => {
    const { request, asked } = book([
      row(1, { category: 'Groceries', suggested: true }),
      row(2, { category: 'Transport', suggested: true, merchant: 'Metro' }),
      row(3, { category: 'Groceries', suggested: true, merchant: 'Aldi' }),
      row(4, { category: 'Other', merchant: 'Kiosk' }),
    ]);
    await open(request, TRANSACTIONS);
    expect(rowOf('Lidl').textContent).toContain('Suggested: Groceries');
    expect(rowOf('Kiosk').textContent).not.toContain('Suggested');
    await page.press('Accept: Lidl');
    expect(asked('money.edit')).toEqual([{ ids: [1], category: 'Groceries' }]);
    expect(rowOf('Lidl').textContent).not.toContain('Suggested');
    await tick('Select all 4 shown');
    await page.press('Accept 2 suggestions');
    expect(asked('money.edit').slice(1)).toEqual([
      { ids: [2], category: 'Transport' },
      { ids: [3], category: 'Groceries' },
    ]);
  });

  it('ask for suggestions, and show the engine’s sentence when it is refused', async () => {
    const NOT_HERE = 'Categories are suggested only by a model on this Mac. Set models.fast to a local one.';
    let reply: unknown = { refused: NOT_HERE };
    const { request, asked } = book([row(1)], { 'money.suggest': () => reply });
    await open(request, TRANSACTIONS);
    await page.press('Suggest categories');
    expect(said()).toContain(NOT_HERE);
    reply = { suggested: 3 };
    await page.press('Suggest categories');
    expect(said()).toContain('3 transactions have a suggested category.');
    expect(asked('money.transactions').length).toBeGreaterThan(1);
  });

  it('show a move between your own accounts, which can be undone', async () => {
    const { request, asked } = book([row(1, { transferId: 9, merchant: 'To savings' })], {
      'money.unpair': () => ({ done: true }),
    });
    await open(request, TRANSACTIONS);
    expect(rowOf('To savings').textContent).toContain('Between your own accounts');
    await page.press('Not a transfer: To savings');
    expect(asked('money.unpair')).toEqual([{ id: 1 }]);
    expect(asked('money.transactions')).toHaveLength(2);
    expect(asked('money.overview')).toHaveLength(2);
  });

  it('take a split between your own accounts back, for as long as nothing else is done', async () => {
    let answer: () => unknown = refuse('The disk is full.');
    const { request, asked } = book([row(1, { transferId: 9, merchant: 'To savings' })], {
      'money.unpair': () => ({ done: true }),
      'money.pair': () => answer(),
    });
    await open(request, TRANSACTIONS);
    expect(page.controls('Undo')).toHaveLength(0);
    await page.press('Not a transfer: To savings');
    expect(said()).toContain('Not a transfer any more.');
    await page.press('Undo');
    expect(asked('money.pair')).toEqual([{ id: 1, with: 9 }]);
    expect(said()).toContain('The disk is full.');
    answer = () => ({ done: true });
    await page.press('Undo');
    expect(said()).toContain('A move between your own accounts again, so neither side counts.');
    expect(said()).not.toContain('The disk is full.');
    expect(page.controls('Undo')).toHaveLength(0);
    expect(page.focused()).not.toBe('nothing');
    expect(asked('money.transactions')).toHaveLength(3);
    await page.press('Not a transfer: To savings');
    await page.press('Rules');
    expect(page.controls('Undo')).toHaveLength(0);
    expect(said()).not.toContain('Not a transfer any more.');
  });

  it('say of money into a card without a category that it isn’t counted', async () => {
    const { request } = book([
      row(1, { accountId: 3, cents: 81240, merchant: 'Payment received' }),
      row(2, { cents: 5000, merchant: 'Salary' }),
    ]);
    await open(request, TRANSACTIONS);
    expect(rowOf('Payment received').textContent).toContain('No category, so not counted');
    expect(rowOf('Salary').textContent).not.toContain('not counted');
  });

  it('take a message away as soon as the next thing is done', async () => {
    const { request } = book([row(1)]);
    await open(request, TRANSACTIONS);
    await page.press('Edit: Lidl');
    await type('Note', 'party');
    await send('Save');
    expect(said()).toContain('The note is saved.');
    await type('Search', 'li');
    expect(said()).not.toContain('The note is saved.');
    await page.press('Edit: Lidl');
    await type('Note', '');
    await send('Save');
    expect(said()).toContain('The note is removed.');
    await page.press('Edit: Lidl');
    expect(said()).not.toContain('The note is removed.');
  });

  it('list the rules, and remove one', async () => {
    const { request, asked } = book([row(1)]);
    await open(request, TRANSACTIONS);
    await page.press('Rules');
    expect(page.text()).toContain('Streamly');
    await page.press('Remove: Streamly');
    expect(asked('money.rule.remove')).toEqual([{ id: 5 }]);
    expect(page.text()).toContain('No rules yet');
    expect(page.focused()).not.toBe('nothing');
  });

  it('list the imports, each with an Undo that says first what goes', async () => {
    const at = new Date(2026, 11, 20, 14, 5).getTime();
    let imports = [
      { id: 8, accountId: 1, at, added: 3, removes: 3 },
      { id: 6, accountId: 2, at: at - 86_400_000, added: 2, removes: 1, balanceOn: '2026-12-18' },
      { id: 5, accountId: 2, at: at - 90_000_000, added: 0, removes: 0, balanceOn: '2026-12-17' },
    ];
    const { request, asked } = book([row(1)], {
      'money.imports': () => ({ imports }),
      'money.undo': ({ importId }) => {
        imports = imports.filter((i) => i.id !== importId);
        return { removed: 1 };
      },
    });
    await open(request, TRANSACTIONS);
    expect(asked('money.imports')).toEqual([]);
    await page.press('Imports');
    expect(names('[data-row="import"]')[0]).toContain('Everyday checking');
    expect(names('[data-row="import"]')[0]).toContain('3 transactions');
    expect(names('[data-row="import"]')[0]).toContain(`20 Dec 2026, ${timeOfDay(at)}`);
    const [, savings] = undos();
    await page.press(savings);
    expect(asked('money.undo')).toEqual([]);
    const question = names('[data-row="import"]')[1];
    expect(question).toContain('1 transaction goes from Savings, with its category and note.');
    expect(question).toContain('1 stays, because another import has it too.');
    expect(question).toContain('Its balance on 18 Dec 2026 goes back to what it was before.');
    await page.press(savings);
    expect(asked('money.undo')).toEqual([{ importId: 6 }]);
    expect(names('[data-row="import"]')).toHaveLength(2);
    expect(said()).toContain('1 transaction removed from Savings.');
    expect(asked('money.transactions')).toHaveLength(2);
    expect(asked('money.overview')).toHaveLength(2);
    expect(page.focused()).not.toBe('nothing');
    await page.press(undos()[1]);
    const balanceOnly = names('[data-row="import"]')[1];
    expect(balanceOnly).toContain('The balance of Savings on 17 Dec 2026 goes back to what it was before.');
    expect(balanceOnly).not.toMatch(/transaction|categor|stay/);
  });

  it.each([
    [{ added: 3, removes: 3 }, '3 transactions go from Everyday checking, with their categories and notes.'],
    [{ added: 5, removes: 2 }, '3 stay, because another import has them too.'],
    [{ added: 2, removes: 0, balanceOn: '2026-12-18' }, '2 transactions stay, because another import has them too.'],
  ])('ask before an Undo what goes and what stays: %j', async (what, sentence) => {
    const imports = [{ id: 8, accountId: 1, at: 0, ...what }];
    const { request } = book([row(1)], { 'money.imports': () => ({ imports }) });
    await open(request, TRANSACTIONS);
    await page.press('Imports');
    await page.press(undos()[0]);
    const question = names('[data-row="import"]')[0];
    expect(question).toContain(sentence);
    expect(question.includes('balance')).toBe('balanceOn' in what);
    expect(question.includes(' stay')).toBe(what.added > what.removes);
  });

  it('take no answer to an Undo from the second press of a double click', async () => {
    const at = new Date(2026, 11, 20, 14, 5).getTime();
    const imports = [{ id: 8, accountId: 1, at, added: 3, removes: 3 }];
    const { request, asked } = book([row(1)], {
      'money.imports': () => ({ imports }),
      'money.undo': () => ({ removed: 3 }),
    });
    await open(request, TRANSACTIONS);
    await page.press('Imports');
    const [undo] = undos();
    await page.press(undo);
    const press = async (init: object) => {
      const click = new FakeEvent('click', { timeStamp: await page.win.read() });
      page.controls(undo)[0].dispatchEvent(Object.assign(click, init));
      await settle();
    };
    await press({ detail: 2 });
    // A phone counts the second tap as a first one.
    await press({ detail: 1, timeStamp: performance.now() });
    expect(asked('money.undo')).toEqual([]);
    expect(names('[data-row="import"]')[0]).toContain('Undo this import?');
    await press({ detail: 1 });
    expect(asked('money.undo')).toEqual([{ importId: 8 }]);
  });

  it('say so when there is no import to undo', async () => {
    const { request } = book([row(1)], { 'money.imports': () => ({ imports: [] }) });
    await open(request, TRANSACTIONS);
    await page.press('Imports');
    expect(page.text()).toContain('No imports to undo.');
  });

  it('export everything the filter finds, not only what is shown', async () => {
    const rows = Array.from({ length: 230 }, (_, i) => row(i + 1, { merchant: `Shop ${i + 1}` }));
    const { request, asked } = book([...rows, row(999, { merchant: 'Elsewhere', accountId: 2 })]);
    const blobs: Blob[] = [];
    const make = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      blobs.push(b as Blob);
      return 'blob:x';
    });
    const drop = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const element = page.win.document.createElement.bind(page.win.document);
    const link = vi
      .spyOn(page.win.document, 'createElement')
      .mockImplementation((tag: string) => Object.assign(element(tag), tag === 'a' ? { click: () => {} } : {}));
    await open(request, TRANSACTIONS);
    await choose('Account', 'Everyday checking');
    await page.press('Export as CSV');
    await settle();
    expect(blobs).toHaveLength(1);
    const text = await blobs[0].text();
    expect(text.trim().split('\r\n')).toHaveLength(231);
    expect(text).toContain('Everyday checking');
    expect(text).not.toContain('Elsewhere');
    expect(asked('money.transactions').every((p, i) => i === 0 || p.accountId === 1)).toBe(true);
    expect(said()).toContain('230 transactions exported.');
    expect(listed()).toHaveLength(100);
    link.mockRestore();
    make.mockRestore();
    drop.mockRestore();
  });

  it('are asked for again once a statement is imported', async () => {
    const { request, asked } = importer({ 'money.transactions': () => ({ rows: [row(1)], total: 1 }) });
    await open(request, TRANSACTIONS);
    await drop(file('april.csv'));
    const before = asked('money.transactions').length;
    await page.press('Import 2 transactions');
    expect(asked('money.transactions').length).toBe(before + 1);
  });
});

// ── budgets ─────────────────────────────────────────────────────────────────

const budgetRow = (category: string) => {
  const found = page.win.document
    .querySelectorAll('[data-row="budget"]')
    .find((n) => n.querySelector('.money-row-name')?.textContent === category);
  if (!found) throw new Error(`no budget row ${category}`);
  return found.textContent;
};

describe('the budgets', () => {
  const BUDGETS = { page: 'money', tab: 'budgets' } as const;

  it('stand beside what each category usually takes', async () => {
    const { request } = engine();
    await open(request, BUDGETS);
    expect(budgetRow('Shopping')).toContain('£310.00 of £300.00');
    expect(budgetRow('Shopping')).toContain('£10.00 over');
    expect(budgetRow('Housing')).toContain('Usually £1,450.00 a month');
    expect(budgetRow('Travel')).toContain('Usually nothing');
    expect(page.text()).toContain('1 transaction in December has no category, so it is in none of these figures.');
    expect(
      page.win.document.querySelectorAll('[data-row="budget"]').some((n) => n.textContent.startsWith('Income')),
    ).toBe(false);
  });

  it('show no average where there are not three months', async () => {
    const { request } = engine({ 'money.overview': () => ({ ...fullReply(), usual: [] }) });
    await open(request, BUDGETS);
    expect(page.text()).not.toMatch(/Usually/);
    expect(page.text()).toContain('three whole months');
  });

  it('are set, and removed by clearing the field', async () => {
    const { request, asked } = engine({ 'money.budget': (p) => p });
    await open(request, BUDGETS);
    await page.press('Set a limit: Housing');
    await type('Limit a month', '-5');
    await page.submit();
    expect(asked('money.budget')).toEqual([]);
    expect(said()).toContain('A limit can’t be below zero.');
    await type('Limit a month', 'lots');
    await page.submit();
    expect(said()).toContain('Write the amount like 1234.56.');
    await type('Limit a month', '1,500');
    await page.submit();
    expect(asked('money.budget')).toEqual([{ category: 'Housing', cents: 150000 }]);
    expect(said()).toContain('Housing has a limit of £1,500.00 a month.');
    expect(asked('money.overview')).toHaveLength(2);
    await page.press('Change: Groceries');
    expect(said()).not.toContain('Housing has a limit');
    expect(typed('Limit a month')).toBe('600.00');
    await type('Limit a month', '');
    await page.submit();
    expect(asked('money.budget').at(-1)).toEqual({ category: 'Groceries', cents: null });
    expect(said()).toContain('Groceries has no limit any more.');
  });
});

// ── investments ─────────────────────────────────────────────────────────────

describe('the investments', () => {
  const INVESTMENTS = { page: 'money', tab: 'investments' } as const;
  const APPLE = { id: 9, accountId: 4, symbol: 'AAPL', units: '10', costCents: 100000, name: 'Apple Inc.' };

  it('keep what was typed when the symbol is unknown', async () => {
    const UNKNOWN =
      'Yahoo Finance has nothing called "aple". Check the spelling, or type its ticker symbol, like AAPL.';
    let isKnown = false;
    const { request, asked } = engine({
      'money.holding.save': () => {
        if (!isKnown) throw new Error(UNKNOWN);
        return APPLE;
      },
      'money.holding.remove': () => APPLE,
    });
    await open(request, INVESTMENTS);
    await page.press('Add an investment');
    await type('Share or fund', 'aple');
    await type('How many you own', '10');
    await type('Total you paid', '1,000');
    await page.submit();
    expect(said()).toContain(UNKNOWN);
    expect(typed('Share or fund')).toBe('aple');
    isKnown = true;
    await type('Share or fund', 'apple');
    await page.submit();
    expect(asked('money.holding.save').at(-1)).toEqual({
      accountId: 4,
      symbol: 'apple',
      units: '10',
      costCents: 100000,
    });
    // What was typed may have found another share, so the one found is named, with a way to take it back.
    expect(said()).toContain('Apple Inc. (AAPL)');
    expect(asked('money.overview')).toHaveLength(2);
    await page.press('Remove it');
    expect(asked('money.holding.remove')).toEqual([{ id: 9 }]);
    expect(page.controls('Remove it')).toHaveLength(0);
  });

  it('say that the total paid is asked for, and what that makes one', async () => {
    const { request, asked } = engine();
    await open(request, INVESTMENTS);
    await page.press('Add an investment');
    expect(page.text()).toContain('For all of them together, in GBP. Not the price of one.');
    await type('Share or fund', 'apple');
    await type('How many you own', '10');
    await page.submit();
    expect(said()).toContain('Type the total you paid.');
    expect(asked('money.holding.save')).toEqual([]);
    await type('Total you paid', '1,000');
    expect(page.text()).toContain('For all of them together. That is £100.00 each.');
  });

  const FUND = { name: 'Spartan 500', balanceCents: 5_000_000, on: '2026-12-21', fee: '0.10', followedFee: '0.015' };
  const SPARTAN = { id: 9, accountId: 4, symbol: 'FXAIX', costCents: 4_000_000, fund: FUND, name: 'Spartan 500' };

  it('add a fund without a ticker, by what it follows', async () => {
    const { request, asked } = engine({ 'money.holding.save': () => SPARTAN });
    await open(request, INVESTMENTS);
    await page.press('Add an investment');
    expect(chosen('Share or fund with a ticker')).toBe(true);
    expect(fields('Name of the fund')).toHaveLength(0);
    await tick('Fund without a ticker');
    expect(fields('How many you own')).toHaveLength(0);
    await type('Name of the fund', 'Spartan 500');
    await type('Fund it follows', 'FXAIX');
    await type('Balance', '50,000');
    await type('Total you paid', '40,000');
    await type('Its fee, % a year', '0.10');
    await page.submit();
    expect(said()).toContain('Type the fee of the fund it follows.');
    expect(asked('money.holding.save')).toEqual([]);
    await type('Fee of the fund it follows, % a year', '0.015');
    await page.submit();
    // The balance is yesterday's unless another day is chosen.
    expect(asked('money.holding.save')).toEqual([{ accountId: 4, symbol: 'FXAIX', costCents: 4_000_000, fund: FUND }]);
    expect(said()).toContain('Saved Spartan 500. It follows FXAIX.');
  });

  it('show a fund without a ticker as an estimate, and change it as the kind that it is', async () => {
    const holdings = [{ ...SPARTAN, cents: 5_095_665 }];
    const { request, asked } = engine({
      'money.overview': () => replyFor({ ...DATA, investments: { ...DATA.investments!, holdings } }),
      'money.holding.save': () => SPARTAN,
    });
    await open(request, INVESTMENTS);
    const [row] = names('[data-row="holding"]');
    expect(row).toContain('Follows FXAIX · estimate · Brokerage');
    expect(row).toContain('Balance from 21 Dec 2026 · fee costs about £43 a year more than FXAIX');
    expect(row).toContain('Paid £40,000.00');
    expect(row).not.toMatch(/undefined|held/);
    await page.press('Edit: Spartan 500');
    expect(fields('Fund without a ticker')).toHaveLength(0);
    expect(typed('Its fee, % a year')).toBe('0.10');
    await type('Balance', '60,000');
    await page.submit();
    expect(asked('money.holding.save')).toEqual([
      { id: 9, accountId: 4, symbol: 'FXAIX', costCents: 4_000_000, fund: { ...FUND, balanceCents: 6_000_000 } },
    ]);
  });

  const editFund = async (on: string) => {
    const fund = { ...FUND, on };
    const holdings = [{ ...SPARTAN, fund, cents: 5_095_665 }];
    const { request, asked } = engine({
      'money.overview': () => replyFor({ ...DATA, investments: { ...DATA.investments!, holdings } }),
      'money.holding.save': () => SPARTAN,
    });
    await open(request, INVESTMENTS);
    await page.press('Edit: Spartan 500');
    return () => asked('money.holding.save').map((p) => (p as { fund: typeof FUND }).fund);
  };

  it('move the day of a balance that is typed anew, unless one was chosen', async () => {
    // With the old day, what the fund gained since would count twice.
    const sent = await editFund('2026-09-30');
    await type('Balance', '60,000');
    await type('Balance', '50,000.00');
    await page.submit();
    expect(sent().at(-1)).toEqual({ ...FUND, on: '2026-09-30' });
    await page.press('Edit: Spartan 500');
    await type('Balance', '60,000');
    await page.submit();
    expect(sent().at(-1)).toEqual({ ...FUND, balanceCents: 6_000_000, on: '2026-12-21' });
    await page.press('Edit: Spartan 500');
    await type('As of', '15 December 2026');
    await type('Balance', '61,000');
    await page.submit();
    expect(sent().at(-1)).toEqual({ ...FUND, balanceCents: 6_100_000, on: '2026-12-15' });
  });

  it.each(['', '31 November 2026', '5 January 2027', 'soon'])('refuse the day "%s" for a balance', async (day) => {
    const sent = await editFund('2026-09-30');
    await type('Balance', '60,000');
    await type('As of', day);
    // The field judges what is unfinished as it is left, which a press on Save does in a browser.
    fields('As of')[0].dispatchEvent(new FakeEvent('focusout'));
    await settle();
    await page.submit();
    expect(sent()).toEqual([]);
    expect(said()).toContain('Check the day under “As of”. It can be today at the latest.');
    await type('As of', '20 December 2026');
    await page.submit();
    expect(sent()).toEqual([{ ...FUND, balanceCents: 6_000_000, on: '2026-12-20' }]);
  });

  it('take “Saved as” and its way back away with the next action', async () => {
    const { request } = engine({ 'money.holding.save': () => APPLE });
    await open(request, INVESTMENTS);
    await page.press('Add an investment');
    await type('Share or fund', 'apple');
    await type('How many you own', '10');
    await type('Total you paid', '1,000');
    await page.submit();
    expect(said()).toContain('Saved as Apple Inc. (AAPL).');
    await page.press('Add an investment');
    expect(said()).not.toContain('Saved as');
    expect(page.controls('Remove it')).toHaveLength(0);
  });

  it('name a holding without a price and one with an old price', async () => {
    const [a, b, c] = DATA.investments!.holdings;
    const holdings = [a, { ...b, cents: undefined, price: undefined }, { ...c, stale: true as const }];
    const { request } = engine({
      'money.overview': () => replyFor({ ...DATA, investments: { ...DATA.investments!, holdings } }),
    });
    await open(request, INVESTMENTS);
    const rows = names('[data-row="holding"]');
    expect(rows[1]).toContain('US total market');
    expect(rows[1]).toContain('No price');
    expect(rows[2]).toContain('Old price');
    expect(rows[0]).not.toMatch(/No price|Old price/);
  });

  it('draw their history by day, with a gap left open', async () => {
    const invested = ['2026-09-01', '2026-09-20', '2026-12-10', '2026-12-20'].map((on) => ({ on, cents: 100000 }));
    const { request } = engine({ 'money.overview': () => ({ ...fullReply(), invested }) });
    await open(request, INVESTMENTS);
    const chart = page.win.document.querySelectorAll('[role="slider"]').find((n) => n.querySelector('.money-line'));
    expect(chart?.getAttribute('aria-label')).toBe('Value of your investments over time');
    expect(chart?.querySelectorAll('.money-line')).toHaveLength(2);
    await page.press('Show as table: History');
    expect(names('.money-table')[0]).toContain('20 Dec 2026');
  });

  it('ask for the balance of an account whose last holding goes', async () => {
    let holdings = DATA.investments!.holdings.slice(0, 1);
    const { request, asked } = engine({
      'money.overview': () =>
        replyFor({ ...DATA, investments: holdings.length ? { ...DATA.investments!, holdings } : undefined }),
      'money.holding.remove': ({ id }) => {
        const gone = holdings.find((h) => h.id === id);
        holdings = [];
        return gone as Holding;
      },
      'money.balance': () => ({ account: DATA.accounts[3] }),
    });
    await open(request, INVESTMENTS);
    await page.press('Edit: World index fund');
    await page.press('Remove…');
    await page.press('Remove: World index fund');
    expect(page.text()).toContain('Brokerage holds nothing now');
    await type('Balance', '250');
    await type('As of', '31 November 2026');
    await page.submit();
    expect(said()).toContain('Check the day under “As of”.');
    expect(asked('money.balance')).toEqual([]);
    await type('As of', '22 December 2026');
    await page.submit();
    expect(asked('money.balance')).toEqual([{ accountId: 4, cents: 25000, on: TODAY }]);
    expect(page.text()).not.toContain('Brokerage holds nothing now');
  });

  it('need an investment account, which can be added there', async () => {
    const { request, asked } = engine({
      'money.overview': oneAccount,
      'money.account.save': (p) => ({ account: { id: 8, ...p } }),
    });
    await open(request, INVESTMENTS);
    await page.press('Add an investment account');
    expect(page.text()).toContain('Leave the balance empty if you will add the shares and funds in it.');
    await type('Name', 'Broker');
    await page.submit();
    expect(asked('money.account.save')).toEqual([{ name: 'Broker', kind: 'investment' }]);
  });
});

describe('the tabs', () => {
  it('keep the month as one goes from tab to tab, and the category to the transactions', async () => {
    const { request } = book([]);
    const { went } = await open(request, { ...TRANSACTIONS, category: 'Eating out', month: '2026-11' });
    await page.press('Budgets');
    expect(went.at(-1)).toEqual({ page: 'money', tab: 'budgets', month: '2026-11' });
    expect(page.text()).toContain('November 2026');
    await page.press('Overview');
    expect(went.at(-1)).toEqual({ page: 'money', month: '2026-11' });
  });
});
