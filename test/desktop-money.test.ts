import { EventEmitter } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { type Config, DEFAULTS } from '../src/config';
import { type FramePort, serveChannel } from '../src/engine/channel';
import { type DataContext, serveData } from '../src/engine/data';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import { type Method, methodSchemas } from '../src/engine/protocol/intents';
import type { MethodResult } from '../src/engine/protocol/results';
import { MAX_FRAME_BYTES, MONEY_LIMITS, PROTOCOL, UPLOAD_LIMITS } from '../src/engine/protocol/version';
import { StatementUploads } from '../src/engine/uploads';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { localDay } from '../src/money/dates';
import { closeMoneyDb, getMoneyDb } from '../src/money/db';
import { resetPrices } from '../src/money/prices';
import {
  getLayout,
  listAccounts,
  listBalances,
  listHoldings,
  listRules,
  listTransactions,
  saveAccount,
  setCurrency,
} from '../src/money/records';
import { DEFAULT_LAYOUT, MAX_CENTS } from '../src/money/types';
import { moneyBackupsDir, moneyDbPath } from '../src/paths';
import * as store from '../src/store/db';
import * as yahooFinance from '../src/tools/finance/yahoo';
import * as surfaces from '../src/util/surface';
import { serveSocket } from '../src/web/wschannel';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { chartReply, dailyReply, FakeYahoo } from './fake-yahoo';
import { NO_LOCAL_SERVER, realTempDir, tempDir } from './helpers';

/*
 * The Money page's requests (protocol 1.36). They are for the desktop app on the owner's Mac alone, whatever another
 * client sends, and nothing of them reaches anyone else. All statements here are made up.
 */

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type Reply = { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } };
type MoneyMethod = Extract<Method, `money.${string}`>;

const ONLY_THE_APP = 'Money can only be seen and changed in the Quail app on your Mac.';
/** Every method, with params that would work. */
const REQUESTS: Record<MoneyMethod, Record<string, unknown>> = {
  'money.overview': {},
  'money.transactions': { q: 'secret' },
  'money.edit': { ids: [1], category: 'Travel' },
  'money.unpair': { id: 1 },
  'money.pair': { id: 1, with: 2 },
  'money.account.save': { name: 'Mine', kind: 'cash' },
  'money.account.remove': { id: 1 },
  'money.balance': { accountId: 1, cents: 5, on: '2026-04-01' },
  'money.budget': { category: 'Travel', cents: 100 },
  'money.holding.save': { accountId: 1, symbol: 'AAPL', units: '1', costCents: 1 },
  'money.holding.remove': { id: 1 },
  'money.rules': {},
  'money.rule.remove': { id: 1 },
  'money.upload': { upload: 'u', part: 1, parts: 1, text: 'x' },
  'money.preview': { upload: 'u', accountId: 1 },
  'money.import': { upload: 'u', accountId: 1 },
  'money.imports': {},
  'money.undo': { importId: 1 },
  'money.suggest': {},
  'money.layout': { layout: [] },
};
const METHODS = Object.keys(REQUESTS) as MoneyMethod[];

const ollama = new FakeOllama();
const yahoo = new FakeYahoo();
/** While set, Yahoo's answer waits for it. */
let yahooWaits: Promise<void> | undefined;
let platform: PropertyDescriptor | undefined;
let config: Config;
let uploads: StatementUploads;
let requests = 0;
const realFetch = globalThis.fetch;

beforeAll(() => ollama.start());
afterAll(() => ollama.close());
beforeEach(() => {
  const data = join(tempDir('desktop-money'), 'quail');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  vi.stubEnv('TZ', 'UTC');
  store.closeDb();
  ollama.script = [];
  ollama.requests = [];
  ollama.cloud = [];
  yahoo.reset();
  resetPrices();
  yahooWaits = undefined;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!url.host.endsWith('yahoo.com')) return realFetch(input, init);
    await yahooWaits;
    return yahoo.reply(url);
  });
  config = { ...structuredClone(DEFAULTS), host: ollama.host, local: NO_LOCAL_SERVER };
  config.models = { ...config.models, fast: 'small' };
  uploads = new StatementUploads();
  platform = Object.getOwnPropertyDescriptor(process, 'platform');
  runningOn('darwin');
});
afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  uploads.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  closeMoneyDb();
  store.closeDb();
  vi.unstubAllEnvs();
});
const runningOn = (value: string) => Object.defineProperty(process, 'platform', { value });
const today = (day: string) => vi.useFakeTimers({ now: Date.parse(`${day}T12:00:00Z`), toFake: ['Date'] });

function frameOf(method: string, params: Record<string, unknown>, requestId = `r${++requests}`): RequestFrame {
  const decoded = decodeFrame(JSON.stringify({ kind: 'request', requestId, method, params }));
  if (!decoded.ok) throw new Error(`${decoded.code}: ${decoded.message}`);
  return decoded.frame as RequestFrame;
}
/** Why the frame itself is refused; undefined when it isn't. */
function refusal(method: string, params: Record<string, unknown>): string | undefined {
  const decoded = decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r', method, params }));
  return decoded.ok ? undefined : decoded.message;
}

/** What the engine answers one client. */
const ask = async (method: string, params: Record<string, unknown> = {}, who: Partial<DataContext> = APP) =>
  (await serveData(
    { config, cwdOf: () => undefined, isLive: () => false, surface: () => 'desktop', uploads, ...who },
    frameOf(method, params) as Parameters<typeof serveData>[1],
  )) as Reply;
const APP = { operator: true };
async function answer<M extends MoneyMethod>(method: M, params: Record<string, unknown> = {}) {
  const reply = await ask(method, params);
  if (!reply.ok) throw new Error(`${reply.error?.code}: ${reply.error?.message}`);
  return reply.result as unknown as MethodResult<M>;
}
const refused = async (method: MoneyMethod, params: Record<string, unknown> = {}) => (await ask(method, params)).error;

const addAccount = async (name = 'Current', kind = 'checking') =>
  (await answer('money.account.save', { name, kind, currency: 'GBP' })).account.id;
type Line = [on: string, description: string, amount: string];
const csv = (...lines: Line[]) => ['Date,Description,Amount', ...lines.map((line) => line.join(','))].join('\n');
const APRIL = csv(
  ['2026-04-23', 'LIDL LEEDS', '-23.40'],
  ['2026-04-24', 'SECRET SHOP', '-3.20'],
  ['2026-04-25', 'ACME WAGES', '2000.00'],
);
/** Sends the text as the page does, in parts that fit a frame. */
async function upload(text: string, name = 'april'): Promise<string> {
  const size = 200_000;
  const parts = Math.max(1, Math.ceil(text.length / size));
  for (let n = 0; n < parts; n++)
    await answer('money.upload', { upload: name, part: n + 1, parts, text: text.slice(n * size, (n + 1) * size) });
  return name;
}
const importText = async (accountId: number, text = APRIL) =>
  answer('money.import', { upload: await upload(text), accountId });
const rows = () => listTransactions({ limit: -1 });

describe('who may ask', () => {
  it('has every method in the list of these tests', () => {
    expect(METHODS.toSorted()).toEqual(
      Object.keys(methodSchemas)
        .filter((m) => m.startsWith('money.'))
        .sort(),
    );
  });

  describe.each(METHODS)('%s', (method) => {
    it.each([
      ['another client', { operator: false }],
      ['a client whose transport said nothing', { operator: undefined }],
      ['one with something else for an answer', { operator: 'true' as never }],
    ])('is refused to %s, which leaves no file', async (_, who) => {
      expect(await ask(method, REQUESTS[method], who)).toEqual({
        ok: false,
        error: { code: 'untrusted', message: ONLY_THE_APP },
      });
      expect(existsSync(moneyDbPath())).toBe(false);
    });

    it('is refused to the app too on an engine that is not on the owner’s Mac', async () => {
      const elsewhere = { ok: false, error: { code: 'unavailable', message: ONLY_THE_APP } };
      runningOn('linux');
      expect(await ask(method, REQUESTS[method])).toEqual(elsewhere);
      runningOn('darwin');
      vi.spyOn(surfaces, 'surface').mockReturnValue('web');
      expect(await ask(method, REQUESTS[method])).toEqual(elsewhere);
      expect(existsSync(moneyDbPath())).toBe(false);
    });
  });

  it('refuses a method added later too, by the start of its name', async () => {
    const frame = { ...frameOf('money.rules', {}), method: 'money.later' } as never;
    const reply = await serveData({ config, cwdOf: () => undefined, isLive: () => false, surface: () => 'web' }, frame);
    expect(reply).toEqual({ ok: false, error: { code: 'untrusted', message: ONLY_THE_APP } });
  });

  it('answers the app’s window, and lets nothing of it reach a browser on the same engine', async () => {
    const hub = new SessionHub({ config, roots: [], voice: false });
    const app = memoryPort();
    serveChannel(app.port, hub, { operator: true });
    app.say(HELLO);
    const browser = fakeSocket();
    serveSocket(browser as unknown as WebSocket, hub);
    // A page can call itself what it likes.
    browser.say({ ...HELLO, client: { name: 'quail-desktop', version: '1' } });
    const say = (requestId: string, method: string, params: object) => {
      app.say({ kind: 'request', requestId, method, params });
      return app.reply(requestId);
    };
    const saved = await say('account', 'money.account.save', { name: 'Hoard', kind: 'cash', currency: 'GBP' });
    const { id: accountId } = (saved.result as { account: { id: number } }).account;
    await say('upload', 'money.upload', { upload: 'u', part: 1, parts: 1, text: APRIL });
    expect(await say('import', 'money.import', { upload: 'u', accountId })).toMatchObject({ result: { added: 3 } });
    expect(await say('rows', 'money.transactions', {})).toMatchObject({ result: { total: 3 } });

    for (const method of METHODS) {
      browser.say({ kind: 'request', requestId: method, method, params: REQUESTS[method] });
      expect((await browser.reply(method)).error).toEqual({ code: 'untrusted', message: ONLY_THE_APP });
    }
    // Nor by what became of the app's own requests, or of a statement that the app is sending.
    for (const asked of ['account', 'import']) {
      browser.say({ kind: 'request', requestId: `of-${asked}`, method: 'request.outcome', params: { asked } });
      expect((await browser.reply(`of-${asked}`)).result).toEqual({ reply: null });
    }
    expect(browser.sent.join('')).not.toMatch(/Hoard|SECRET|LIDL|april|importId/i);
    expect(rows()).toHaveLength(3);
    await hub.closeAll();
  });
});

describe('the overview', () => {
  it('is null without an account, and asking makes no file', async () => {
    expect(await answer('money.overview')).toEqual({
      overview: null,
      layout: DEFAULT_LAYOUT,
      usual: [],
      invested: [],
    });
    expect(existsSync(moneyDbPath())).toBe(false);
  });

  it('has the figures of the month asked for, else of this one', async () => {
    today('2026-05-10');
    const accountId = await addAccount();
    await importText(accountId);
    await answer('money.balance', { accountId, cents: -5000, on: '2026-05-01' });
    const april = await answer('money.overview', { month: '2026-04' });
    expect(april.overview).toMatchObject({
      month: '2026-04',
      currency: 'GBP',
      in: { now: 200000 },
      out: { now: 2660 },
    });
    const now = await answer('money.overview');
    expect(now.overview).toMatchObject({ month: '2026-05', in: { now: 0 }, out: { now: 0 } });
    expect(now.overview?.accounts[0]?.balance).toEqual({ cents: -5000, on: '2026-05-01' });
    expect(refusal('money.overview', { month: '2026-13' })).toMatch(/month/);
  });

  it('fits a frame with a balance of 1970', async () => {
    today('2026-05-10');
    for (const [name, on] of [
      ['Current', '1970-01-01'],
      ['Savings', '1970-01-01'],
    ] as const)
      await answer('money.balance', { accountId: await addAccount(name), cents: -123_456_789_012, on });
    const { overview } = await answer('money.overview');
    expect(overview?.netWorth[0]).toEqual({ on: '1970-01-01', cents: -246_913_578_024 });
    expect(overview?.netWorth.at(-1)?.on).toBe('2026-05-10');
    expect(Buffer.byteLength(JSON.stringify(overview))).toBeLessThan(MAX_FRAME_BYTES / 2);
  });

  it('says what each category usually takes, over the three months before', async () => {
    today('2026-05-10');
    const accountId = await addAccount();
    await importText(accountId, csv(['2026-02-03', 'LIDL', '-30.00'], ['2026-04-03', 'LIDL', '-60.00']));
    await answer('money.edit', { ids: rows().map((t) => t.id), category: 'Groceries' });
    expect((await answer('money.overview')).usual).toEqual([{ category: 'Groceries', cents: 3000 }]);
    expect((await answer('money.overview', { month: '2026-04' })).usual).toEqual([]);
  });

  it('waits three seconds for Yahoo, then answers with the prices it has, and the next request has the new ones', async () => {
    today('2026-05-10');
    const accountId = await addAccount('Broker', 'investment');
    price('AAPL', 100);
    await answer('money.holding.save', { accountId, symbol: 'AAPL', units: '2', costCents: 15000 });
    vi.useFakeTimers({ now: Date.parse('2026-05-10T13:00:00Z') });
    price('AAPL', 110);
    let arrives = () => {};
    yahooWaits = new Promise((resolve) => {
      arrives = resolve;
    });
    let isAnswered = false;
    const waiting = answer('money.overview').finally(() => {
      isAnswered = true;
    });
    await vi.advanceTimersByTimeAsync(2900);
    expect(isAnswered).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    const { overview } = await waiting;
    expect(overview?.investments).toMatchObject({ cents: 20000, holdings: [{ name: 'AAPL Inc.', stale: true }] });
    arrives();
    vi.useRealTimers();
    today('2026-05-10');
    await vi.waitFor(async () => {
      const next = await answer('money.overview');
      expect(next.overview?.investments).toMatchObject({ cents: 22000 });
      expect(next.invested).toEqual([{ on: '2026-05-10', cents: 22000 }]);
    });
  });
});

const price = (symbol: string, regularMarketPrice: number) => {
  yahoo.charts[symbol] = chartReply({ symbol, longName: `${symbol} Inc.`, regularMarketPrice, currency: 'GBP' });
};

describe('accounts, balances, budgets, holdings and rules', () => {
  it('takes the currency with the first account, and refuses another one later', async () => {
    const account = { name: ' Current ', kind: 'checking' };
    expect((await refused('money.account.save', account))?.message).toBe('Choose the currency of your accounts.');
    expect((await refused('money.account.save', { ...account, currency: 'QQQ' }))?.message).toBe(
      "Quail doesn't know the currency QQQ. Use the code of one, like USD.",
    );
    expect(refusal('money.account.save', { ...account, currency: 'gbp' })).toMatch(/three capital letters/);
    expect(refusal('money.account.save', { ...account, name: '  ' })).toBe('Give the account a name.');
    expect(listAccounts()).toEqual([]);
    const { account: saved } = await answer('money.account.save', { ...account, currency: 'GBP' });
    expect(saved).toEqual({ id: saved.id, name: 'Current', kind: 'checking' });
    expect(await answer('money.account.save', { name: 'Card', kind: 'card' })).toMatchObject({
      account: { name: 'Card' },
    });
    expect((await refused('money.account.save', { ...account, currency: 'USD' }))?.message).toMatch(
      /^The currency can't change once you have an account/,
    );
    expect(listAccounts()).toHaveLength(2);
  });

  it('changes an account and its balances, and removes it', async () => {
    const id = await addAccount();
    const { account } = await answer('money.balance', { accountId: id, cents: -120, on: '2026-04-01' });
    expect(account.balance).toEqual({ cents: -120, on: '2026-04-01' });
    expect(await answer('money.account.save', { id, name: 'Joint', kind: 'savings' })).toEqual({
      account: { id, name: 'Joint', kind: 'savings', balance: { cents: -120, on: '2026-04-01' } },
    });
    expect(await answer('money.account.remove', { id })).toEqual({ removed: true });
    expect(await answer('money.account.remove', { id })).toEqual({ removed: false });
    const gone = { code: 'invalid', message: 'That account is no longer there.' };
    expect(await refused('money.balance', { accountId: id, cents: 1, on: '2026-04-01' })).toEqual(gone);
    expect(await refused('money.account.save', { id, name: 'Visa', kind: 'card' })).toEqual(gone);
  });

  it('says when a change of kind leaves imported transactions with the sign they had', async () => {
    const id = await addAccount();
    await importText(id);
    expect(await answer('money.account.save', { id, name: 'Visa', kind: 'card' })).toMatchObject({ signsKept: true });
    expect(await answer('money.account.save', { id, name: 'Visa', kind: 'loan' })).not.toHaveProperty('signsKept');
  });

  it('counts the moves that removing an account would leave as money in or out', async () => {
    today('2026-05-10');
    const [current, savings, card] = [
      await addAccount(),
      await addAccount('Savings', 'savings'),
      await addAccount('Visa', 'card'),
    ];
    await importText(current, csv(['2026-04-01', 'TO SAVINGS', '-50.00'], ['2026-04-09', 'TO CARD', '-80.00']));
    await importText(savings, csv(['2026-04-02', 'FROM CURRENT', '50.00'], ['2026-04-03', 'FEE', '-1.00']));
    const text = csv(['2026-04-09', 'PAYMENT', '80.00'], ['2026-04-10', 'SHOP', '-3.00']);
    const amounts = { date: 0, description: [1], dateOrder: 'ymd', decimal: '.', amount: { column: 2, flip: false } };
    await answer('money.import', { upload: await upload(text), accountId: card, mapping: amounts });
    const { overview } = await answer('money.overview');
    // Without the current account, the card's payment has no category and so counts as nothing.
    expect(overview?.accounts.map(({ id, moves }) => [id, moves])).toEqual([
      [current, 1],
      [savings, 1],
      [card, 1],
    ]);
  });

  it('saves a balance with the account, and all of it or nothing', async () => {
    const balance = { cents: 5000, on: '2026-04-01' };
    const { account } = await answer('money.account.save', {
      name: 'Visa',
      kind: 'checking',
      currency: 'GBP',
      balance,
    });
    expect(account).toEqual({ id: account.id, name: 'Visa', kind: 'checking', balance });
    const asCard = { id: account.id, name: 'Visa card', kind: 'card' };
    expect(await refused('money.account.save', asCard)).toEqual({
      code: 'invalid',
      message: 'Type what you owe, since it counts the other way now.',
    });
    expect(listAccounts()).toEqual([account]);
    const owed = { cents: -700, on: '2026-04-03' };
    expect((await answer('money.account.save', { ...asCard, balance: owed })).account).toEqual({
      ...asCard,
      balance: owed,
    });
  });

  it.each([
    ['money.balance', (balance: object) => ({ accountId: 1, ...balance })],
    ['money.account.save', (balance: object) => ({ name: 'Visa', kind: 'card', balance })],
  ])('takes whole cents within what quail keeps, and days of the calendar, in %s', (method, paramsFor) => {
    const balance = (more: object) => refusal(method, paramsFor({ cents: 1, on: '2026-04-01', ...more }));
    expect(balance({ cents: -MAX_CENTS })).toBeUndefined();
    expect(balance({ cents: MAX_CENTS + 1 })).toBe('An amount can be at most 10 billion.');
    expect(balance({ cents: -MAX_CENTS - 1 })).toBe('An amount can be at most 10 billion.');
    expect(balance({ cents: 1.5 })).toBeTruthy();
    for (const on of ['2026-02-30', '2026-4-1', '1026-04-01', '2026-04-01T00:00', ''])
      expect(balance({ on }), on).toMatch(/^A date has to be a day/);
    expect(balance({ on: '1970-01-01' })).toBeUndefined();
    expect(balance({ on: '1969-12-31' })).toBe('A balance can be from 1970-01-01 at the earliest.');
  });

  it('takes a budget of a category from zero up', () => {
    expect(refusal('money.budget', { category: 'Travel', cents: -1 })).toBe("That amount can't be below zero.");
    expect(refusal('money.budget', { category: 'Yachts', cents: 1 })).toMatch(/one of the categories/);
  });

  it('sets a budget and clears it', async () => {
    await addAccount();
    expect(await answer('money.budget', { category: 'Travel', cents: 0 })).toEqual({ category: 'Travel', cents: 0 });
    expect((await answer('money.overview')).overview?.budgets).toMatchObject([{ category: 'Travel', limit: 0 }]);
    expect(await answer('money.budget', { category: 'Travel', cents: null })).toEqual({
      category: 'Travel',
      cents: null,
    });
    expect((await answer('money.overview')).overview?.budgets).toEqual([]);
  });

  it('saves a holding with the symbol and the name it found, and gives back the one it removes', async () => {
    const accountId = await addAccount('Broker', 'investment');
    yahoo.searches.apple = { quotes: [{ symbol: 'AAPL', quoteType: 'EQUITY', longname: 'Apple Inc.' }] };
    price('AAPL', 100);
    const typed = { accountId, symbol: 'apple', units: '1.5', costCents: 100 };
    const saved = await answer('money.holding.save', typed);
    expect(saved).toEqual({ id: saved.id, ...typed, symbol: 'AAPL', name: 'AAPL Inc.' });
    expect((await refused('money.holding.save', { ...typed, units: '1,5' }))?.message).toMatch(
      /^How many you own has to be/,
    );
    expect((await refused('money.holding.save', { ...typed, symbol: 'NOPE' }))?.message).toMatch(
      /^Yahoo Finance has nothing called "NOPE"/,
    );
    expect(await answer('money.holding.remove', { id: saved.id })).toEqual(saved);
    expect(listHoldings()).toEqual([]);
    expect(await refused('money.holding.remove', { id: saved.id })).toEqual({
      code: 'invalid',
      message: 'That holding is no longer there.',
    });
  });

  it('saves a fund without a ticker with its own name, and gives it back as it is removed', async () => {
    const accountId = await addAccount('Plan', 'investment');
    const today = localDay(Date.now());
    yahoo.charts.FXAIX = dailyReply([[today, 250]], { currency: 'GBP' });
    const fund = { name: 'Spartan 500', balanceCents: 5_000_000, on: today, fee: '0.10', followedFee: '0.015' };
    const saved = await answer('money.holding.save', { accountId, symbol: 'FXAIX', costCents: 100, fund });
    expect(saved).toEqual({ id: saved.id, accountId, symbol: 'FXAIX', costCents: 100, fund, name: 'Spartan 500' });
    expect((await answer('money.overview')).overview?.investments).toMatchObject({
      cents: 5_000_000,
      holdings: [{ name: 'Spartan 500', symbol: 'FXAIX', fund }],
    });
    expect(await answer('money.holding.remove', { id: saved.id })).toEqual(saved);
  });

  it('takes a holding with either its units or the fund that it is', () => {
    const holding = { accountId: 1, symbol: 'FXAIX', costCents: 1 };
    const fund = { name: 'Spartan 500', balanceCents: 1, on: '2026-03-02', fee: '0.10', followedFee: '0.015' };
    expect(refusal('money.holding.save', { ...holding, units: '1' })).toBeUndefined();
    expect(refusal('money.holding.save', { ...holding, fund })).toBeUndefined();
    expect(refusal('money.holding.save', holding)).toMatch(/either units or fund/);
    expect(refusal('money.holding.save', { ...holding, units: '1', fund })).toMatch(/either units or fund/);
    expect(refusal('money.holding.save', { ...holding, fund: { ...fund, units: '1' } })).toMatch(/units/);
    expect(refusal('money.holding.save', { ...holding, fund: { ...fund, on: '2026-02-30' } })).toMatch(
      /^A date has to be a day/,
    );
    expect(refusal('money.holding.save', { ...holding, fund: { ...fund, balanceCents: MAX_CENTS + 1 } })).toBe(
      'An amount can be at most 10 billion.',
    );
    expect(refusal('money.holding.save', { ...holding, fund: { ...fund, fee: '0'.repeat(50) } })).toMatch(/^A fee/);
  });

  it('passes on nothing about a price that was not written for the owner', async () => {
    const accountId = await addAccount('Broker', 'investment');
    vi.spyOn(yahooFinance, 'fetchChart').mockRejectedValue(new Error('meta is not iterable'));
    expect(await refused('money.holding.save', { accountId, symbol: 'AAPL', units: '1', costCents: 1 })).toEqual({
      code: 'unavailable',
      message: 'Quail could not do that with your money records. Try again.',
    });
  });

  it('keeps the layout', async () => {
    const layout = [
      { id: 'accounts', columns: 4 },
      { id: 'networth', columns: 2 },
    ];
    expect(await answer('money.layout', { layout })).toEqual({ layout });
    expect(getLayout()).toEqual(layout);
    expect(refusal('money.layout', { layout: [{ id: 'accounts', columns: 3 }] })).toBeTruthy();
    expect(refusal('money.layout', { layout: [{ id: 'stocks', columns: 1 }] })).toBeTruthy();
  });
});

describe('transactions', () => {
  it('come a hundred at a time, with how many the whole filter finds', async () => {
    const accountId = await addAccount();
    const lines = Array.from(
      { length: 230 },
      (_, i): Line => [`2026-04-${String((i % 28) + 1).padStart(2, '0')}`, `SHOP ${'ABCDEFGH'[i % 8]}`, `-${i + 1}.00`],
    );
    await importText(accountId, csv(...lines));
    const seen: number[] = [];
    let before: unknown;
    for (const count of [100, 100, 30]) {
      const page = await answer('money.transactions', before ? { before } : {});
      expect(page.rows).toHaveLength(count);
      expect(page.total).toBe(230);
      seen.push(...page.rows.map((t) => t.id));
      before = page.next;
    }
    expect(before).toBeUndefined();
    expect(new Set(seen).size).toBe(230);
    expect((await answer('money.transactions', { q: 'shop a' })).total).toBe(29);
    expect(await answer('money.transactions', { from: '2026-04-28' })).toMatchObject({ total: 8 });
  });

  it('finds those without a category', async () => {
    await importText(await addAccount());
    const [first] = rows();
    await answer('money.edit', { ids: [first?.id], category: 'Income' });
    expect((await answer('money.transactions', { category: null })).total).toBe(2);
    expect((await answer('money.transactions', { category: 'Income' })).rows.map((t) => t.id)).toEqual([first?.id]);
  });

  it('always fit a frame, however long the bank’s texts are', async () => {
    const long = 'long word '.repeat(9000);
    const shops = ['LIDL', 'ALDI', 'BOOTS'].flatMap((s) => [1, 2, 3, 4, 5].map((n) => `${s} ${'I'.repeat(n)} ${long}`));
    await importText(await addAccount(), csv(...shops.map((s): Line => ['2026-04-01', s, '-1.00'])));
    const page = await answer('money.transactions');
    expect(JSON.stringify(page).length).toBeLessThan(MAX_FRAME_BYTES);
    expect(page.rows).toHaveLength(15);
    expect(page.rows.every((t) => t.description.length <= 500 && t.merchant.length <= 500)).toBe(true);
    // The same text again is the same transaction, though its end was cut off.
    expect(await importText(1, csv(...shops.map((s): Line => ['2026-04-01', s, '-1.00'])))).toEqual({ added: 0 });
  });

  it('take a category and a note, and give them up again', async () => {
    await importText(await addAccount());
    const ids = rows().map((t) => t.id);
    expect(await answer('money.edit', { ids, category: 'Travel', note: 'trip' })).toEqual({ changed: 3 });
    expect(rows().every((t) => t.category === 'Travel' && !t.suggested && t.note === 'trip')).toBe(true);
    await answer('money.edit', { ids, category: null });
    expect(rows().every((t) => t.category === undefined && t.note === 'trip')).toBe(true);
    expect(listRules()).toEqual([]);
    expect(refusal('money.edit', { ids })).toMatch(/category or the note/);
    expect(
      refusal('money.edit', { ids: Array.from({ length: MONEY_LIMITS.ids + 1 }, () => 1), note: 'x' }),
    ).toBeTruthy();
    expect(refusal('money.edit', { ids, note: 'x'.repeat(MONEY_LIMITS.noteChars + 1) })).toMatch(/^A note can be/);
  });

  it('make a rule for their merchant with always, and none for two merchants', async () => {
    const accountId = await addAccount();
    await importText(
      accountId,
      csv(['2026-04-01', 'LIDL', '-1.00'], ['2026-04-02', 'LIDL', '-2.00'], ['2026-04-03', 'ALDI', '-3.00']),
    );
    const [aldi, lidl] = rows();
    const both = { ids: [aldi?.id, lidl?.id], category: 'Groceries', always: true };
    expect((await refused('money.edit', both))?.message).toMatch(/more than one merchant/);
    expect(rows().some((t) => t.category)).toBe(false);
    expect(await answer('money.edit', { ...both, ids: [lidl?.id] })).toEqual({ changed: 1 });
    expect(rows().map((t) => t.category)).toEqual([undefined, 'Groceries', 'Groceries']);
    const { rules } = await answer('money.rules');
    expect(rules).toMatchObject([{ merchant: 'Lidl', category: 'Groceries' }]);
    expect(await answer('money.rule.remove', { id: rules[0]?.id })).toEqual({ rules: [] });
    for (const more of [{ category: null }, { category: undefined, note: 'x' }])
      expect(refusal('money.edit', { ...both, ...more })).toBe('Choose a category to always use.');
    expect((await refused('money.edit', { ...both, ids: [999] }))?.message).toMatch(/no longer there/);
  });

  it('are split when they were no transfer', async () => {
    const [current, savings] = [await addAccount(), await addAccount('Savings', 'savings')];
    await importText(current, csv(['2026-04-01', 'TO SAVINGS', '-50.00']));
    await importText(savings, csv(['2026-04-02', 'FROM CURRENT', '50.00'], ['2026-04-03', 'FEE', '-1.00']));
    const row = rows().find((t) => t.description === 'TO SAVINGS');
    expect(row?.transferId).toBeDefined();
    expect(await answer('money.unpair', { id: row?.id })).toEqual({ done: true });
    expect(await answer('money.unpair', { id: row?.id })).toEqual({ done: false });
    // And paired again, when that was a slip.
    const both = { id: row?.id, with: row?.transferId };
    expect(await answer('money.pair', both)).toEqual({ done: true });
    expect(rows().find((t) => t.id === row?.id)?.transferId).toBe(row?.transferId);
    expect(await answer('money.pair', both)).toEqual({ done: false });
  });
});

describe('a statement', () => {
  const part = (n: number, text: string, more: object = {}) => ({ upload: 'april', part: n, parts: 3, text, ...more });

  it('comes in three parts, in any order, and is previewed and imported', async () => {
    const accountId = await addAccount();
    const cut = [APRIL.slice(0, 30), APRIL.slice(30, 60), APRIL.slice(60)];
    expect(await answer('money.upload', part(3, cut[2] ?? ''))).toEqual({ received: 1 });
    expect(await answer('money.upload', part(1, 'sent wrong'))).toEqual({ received: 2 });
    expect(await answer('money.upload', part(1, cut[0] ?? ''))).toEqual({ received: 2 });
    expect((await refused('money.preview', { upload: 'april', accountId }))?.message).toBe(
      'A part of the file did not arrive. Choose the file again.',
    );
    expect(await answer('money.upload', part(2, cut[1] ?? ''))).toEqual({ received: 3 });
    const preview = await answer('money.preview', { upload: 'april', accountId });
    expect(preview).toMatchObject({ fresh: 3, known: 0, skipped: [], read: { kind: 'rows', mapping: { date: 0 } } });
    expect(preview).not.toHaveProperty('leftOut');
    expect(rows()).toEqual([]);

    const { importId, added } = await answer('money.import', { upload: 'april', accountId });
    expect(added).toBe(3);
    expect(rows()).toHaveLength(3);
    // It is gone now, so asking again adds nothing.
    expect((await refused('money.import', { upload: 'april', accountId }))?.message).toMatch(
      /^Quail doesn't have that file any more/,
    );
    const again = await answer('money.import', { upload: await upload(APRIL), accountId });
    expect(again).toEqual({ added: 0 });
    const { imports } = await answer('money.imports');
    expect(imports).toEqual([{ id: importId, accountId, at: expect.any(Number), added: 3, removes: 3 }]);
    expect(await answer('money.undo', { importId })).toEqual({ removed: 3 });
    expect(await answer('money.imports')).toEqual({ imports: [] });
    expect(await answer('money.undo', { importId })).toEqual({ removed: 0 });
  });

  it('is asked about, and stays for the answer', async () => {
    const accountId = await addAccount();
    const text = csv(['03/04/2026', 'LIDL', '-1.00']);
    const { read } = await answer('money.preview', { upload: await upload(text), accountId });
    expect(read).toMatchObject({ kind: 'ask', about: 'dateOrder', sample: [['03/04/2026', 'LIDL', '-1.00']] });
    expect((await refused('money.import', { upload: 'april', accountId }))?.message).toMatch(/Choose one/);
    const mapping = { ...(read.kind === 'ask' ? read.guess : {}), dateOrder: 'dmy' };
    expect(await answer('money.preview', { upload: 'april', accountId, mapping })).toMatchObject({ fresh: 1 });
    await answer('money.import', { upload: 'april', accountId, mapping });
    expect(rows()[0]?.on).toBe('2026-04-03');
  });

  it('says that its amounts have to be checked', async () => {
    const accountId = await addAccount();
    const uneven = 'Date,Description,Amount,Memo\n2026-04-01,LIDL,-1.00\n2026-04-02,ALDI,-2.00,x';
    expect(await answer('money.preview', { upload: await upload(uneven), accountId })).toMatchObject({ uneven: true });
  });

  it('is at most 16 MiB, in parts of at most 256 KiB, counted in bytes', async () => {
    const most = 'é'.repeat(UPLOAD_LIMITS.partBytes / 2);
    expect(refusal('money.upload', part(1, `${most}x`))).toBe('A part of a statement can be at most 256 KiB.');
    expect(refusal('money.upload', part(4, 'x'))).toBeTruthy();
    expect(refusal('money.upload', part(1, 'x', { parts: UPLOAD_LIMITS.parts + 1 }))).toBeTruthy();
    const parts = UPLOAD_LIMITS.bytes / UPLOAD_LIMITS.partBytes + 1;
    for (let n = 1; n < parts; n++) await answer('money.upload', part(n, most, { parts }));
    // One sent again counts once.
    await answer('money.upload', part(1, most, { parts }));
    expect(await refused('money.upload', part(parts, 'x', { parts }))).toEqual({
      code: 'invalid',
      message: 'A statement can be at most 16 MiB. Export a shorter period, then try again.',
    });
    // Whatever else of it arrives, it stays refused, for as long as an upload is kept.
    const tooLarge = 'A statement can be at most 16 MiB. Export a shorter period, then try again.';
    expect((await refused('money.upload', part(2, 'x', { parts })))?.message).toBe(tooLarge);
    expect((await refused('money.preview', { upload: 'april', accountId: 1 }))?.message).toBe(tooLarge);
    expect((await refused('money.import', { upload: 'april', accountId: 1 }))?.message).toBe(tooLarge);
    // Another file under the same name begins again.
    expect(await answer('money.upload', part(1, 'x'))).toEqual({ received: 1 });
  });

  it('is let go ten minutes after it was last used', async () => {
    const accountId = await addAccount();
    vi.useFakeTimers();
    await upload(APRIL);
    vi.advanceTimersByTime(9 * 60_000);
    await answer('money.preview', { upload: 'april', accountId });
    vi.advanceTimersByTime(9 * 60_000);
    await answer('money.preview', { upload: 'april', accountId });
    vi.advanceTimersByTime(10 * 60_000);
    expect((await refused('money.import', { upload: 'april', accountId }))?.message).toBe(
      'Quail keeps a statement for 10 minutes, and those are over. Choose the file again.',
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives way to the fifth one', async () => {
    const accountId = await addAccount();
    for (const name of ['a', 'b', 'c', 'd', 'e']) await upload(APRIL, name);
    expect((await refused('money.preview', { upload: 'a', accountId }))?.message).toMatch(/^Quail doesn't have/);
    expect(await answer('money.preview', { upload: 'b', accountId })).toMatchObject({ fresh: 3 });
  });

  it('belongs to the client that sent it, and goes with it', async () => {
    const accountId = await addAccount();
    const cleared = vi.spyOn(StatementUploads.prototype, 'clear');
    const hub = new SessionHub({ config, roots: [], voice: false });
    const frames: Frame[] = [];
    const page = () => hub.attach({ send: (f) => frames.push(f) }, { operator: true });
    const first = page();
    await first.handle(frameOf('money.upload', { upload: 'u', part: 1, parts: 1, text: APRIL }));
    await page().handle(frameOf('money.preview', { upload: 'u', accountId }));
    expect(frames.at(-1)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/doesn't have that/) } });
    await first.handle(frameOf('money.preview', { upload: 'u', accountId }));
    expect(frames.at(-1)).toMatchObject({ ok: true, result: { fresh: 3 } });
    first.detach();
    expect(cleared).toHaveBeenCalledTimes(1);
    await hub.closeAll();
  });

  it('is previewed within one frame, and says how much was left out', async () => {
    const accountId = await addAccount();
    const long = 'LONG NAME '.repeat(40);
    const good = Array.from({ length: 4_000 }, (_, i): Line => ['2026-04-01', `SHOP NUMBER ${i} ${long}`, '-1.00']);
    const bad = Array.from({ length: 300 }, (): Line => ['2026-04-01', 'SHOP', 'one']);
    const text = csv(...good, ...bad);
    const preview = await answer('money.preview', { upload: await upload(text), accountId });
    expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThan(MAX_FRAME_BYTES);
    expect(preview.fresh).toBe(4_000);
    const shown = preview.read.kind === 'rows' ? preview.read.rows.length : 0;
    expect(shown).toBeGreaterThan(1000);
    expect(preview.leftOut).toEqual({ rows: 4_000 - shown, skipped: 100 });
    expect(await answer('money.import', { upload: 'april', accountId })).toMatchObject({ added: 4_000 });
  });

  it('can have more than a hundred thousand lines, near 16 MiB', async () => {
    const accountId = await addAccount();
    const memo = 'x'.repeat(80);
    const lines = Array.from({ length: 140_000 }, (_, i) => `2026-04-01,SHOP,-${(i % 900) + 1}.00,${memo}`);
    const text = ['Date,Description,Amount,Memo', ...lines].join('\n');
    expect(text.length).toBeGreaterThan(14 * 1024 ** 2);
    const preview = await answer('money.preview', { upload: await upload(text), accountId });
    expect(preview.fresh).toBe(140_000);
  }, 20_000);

  it('leaves out an amount too large to keep, and says so', async () => {
    const accountId = await addAccount();
    const text = csv(['2026-04-01', 'LIDL', '-1.00'], ['2026-04-02', 'BANK SLIP', '10000000000.01']);
    const { fresh, skipped } = await answer('money.preview', { upload: await upload(text), accountId });
    expect({ fresh, skipped }).toEqual({
      fresh: 1,
      skipped: [{ line: 3, why: 'Its amount is more than quail can keep.' }],
    });
  });

  it('is never quoted by an error', async () => {
    const accountId = await addAccount();
    const secret = 'SECRET SHOP';
    const files = [
      csv(['31/02/2026', secret, '-1.00']),
      csv(['2026-04-01', secret, 'one']),
      `${secret},${secret}`,
      `Date,Description,Amount\n"${secret}`,
      `<OFX><CURDEF>${secret}<STMTTRN><DTPOSTED>20260401<TRNAMT>-1.00<NAME>${secret}</STMTTRN></OFX>`,
      `<OFX><STMTTRN><DTPOSTED>${secret}<TRNAMT>-1.00<NAME>${secret}</STMTTRN></OFX>`,
      '',
    ];
    const messages = [];
    for (const text of files) {
      const said = await refused('money.import', { upload: await upload(text), accountId });
      messages.push(said?.message);
      expect(said?.message, text).toMatch(/^[A-Zq].*\.$/);
    }
    expect(messages.join('\n')).not.toContain('SECRET');
    expect(rows()).toEqual([]);
  });
});

describe('an import whose reply was lost with the connection', () => {
  it('is told to the page that comes back, and not made again', async () => {
    const accountId = await addAccount();
    const hub = new SessionHub({ config, roots: [], voice: false });
    const page = hub.attach({ send: () => {} }, { operator: true });
    await page.handle(frameOf('money.upload', { upload: 'u', part: 1, parts: 1, text: APRIL }));
    await page.handle(frameOf('money.import', { upload: 'u', accountId }, 'import-1'));
    page.detach();
    const frames: Frame[] = [];
    const back = hub.attach({ send: (f) => frames.push(f) }, { operator: true });
    await back.handle(frameOf('request.outcome', { asked: 'import-1' }));
    const reply = { ok: true, result: { importId: expect.any(Number), added: 3 } };
    expect(frames).toEqual([expect.objectContaining({ ok: true, result: { reply } })]);
    // The statement itself is not what the hub remembers.
    expect(JSON.stringify(frames)).not.toContain('LIDL');
    expect(rows()).toHaveLength(3);
    await hub.closeAll();
  });

  it.each([
    ['money.account.save', { name: 'Card', kind: 'card' }],
    ['money.import', { upload: 'u', accountId: 1 }],
  ])('%s is refused when it arrives after its page was told it never came', async (method, params) => {
    await addAccount();
    const hub = new SessionHub({ config, roots: [], voice: false });
    const frames: Frame[] = [];
    const page = hub.attach({ send: (f) => frames.push(f) }, { operator: true });
    await page.handle(frameOf('money.upload', { upload: 'u', part: 1, parts: 1, text: APRIL }));
    await page.handle(frameOf('request.outcome', { asked: 'late' }));
    await page.handle(frameOf(method, params, 'late'));
    expect(frames.at(-1)).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(rows()).toEqual([]);
    expect(listAccounts()).toHaveLength(1);
    await hub.closeAll();
  });
});

describe('suggesting categories', () => {
  /** The answer of the fast model for the merchants of APRIL, in the order it is asked about them. */
  const ANSWER = { content: JSON.stringify({ 1: 'Income', 2: 'Shopping', 3: 'Groceries' }) };

  it('asks Ollama first where the model runs, and one run serves two requests', async () => {
    config.models.fast = 'big';
    await importText(await addAccount());
    ollama.script = [ANSWER];
    const both = await Promise.all([answer('money.suggest'), answer('money.suggest')]);
    expect(both).toEqual([{ suggested: 3 }, { suggested: 3 }]);
    expect(ollama.requests).toHaveLength(1);
    expect(rows().every((t) => t.suggested)).toBe(true);
    expect(await answer('money.suggest')).toEqual({ suggested: 0 });
  });

  describe('beside open conversations', () => {
    const router = new FakeOpenAI('llama');
    beforeAll(() => router.start());
    afterAll(() => router.close());
    afterEach(() => setProviders(DEFAULT_PROVIDERS));

    /** Imports APRIL, opens a conversation for each model in turn, and says which models the suggestions asked. */
    async function askedBeside(...models: string[]): Promise<unknown[]> {
      const port = Number(new URL(router.base).port);
      router.reset();
      router.routerModels = ['small', 'big'].map((id) => ({ id, status: 'unloaded' }));
      router.script = [ANSWER];
      config.local = { ...config.local, port };
      config.providers = {
        ...config.providers,
        local: { kind: 'llama-server', baseUrl: `http://127.0.0.1:${port}/v1` },
        away: { baseUrl: 'https://hosted.example/v1', apiKey: 'test-key', models: ['large'] },
      };
      config.models = { ...config.models, fast: 'local/small', embed: '' };
      setProviders(config.providers);
      const folder = realTempDir('money-hub');
      const hub = new SessionHub({ config, roots: [folder], voice: false });
      const frames: Frame[] = [];
      const page = hub.attach({ send: (f) => frames.push(f) }, { operator: true });
      for (const model of models) {
        await page.handle(frameOf('session.open', { cwd: folder, mode: 'chat', model }));
        expect(frames.findLast((f) => f.kind === 'reply')).toMatchObject({ ok: true });
      }
      await importText(await addAccount());
      await page.handle(frameOf('money.suggest', {}));
      expect(frames.findLast((f) => f.kind === 'reply')).toMatchObject({ ok: true, result: { suggested: 3 } });
      await hub.closeAll();
      return router.requests.map((r) => r.model);
    }

    /** Answers for the hosted provider, which offers one model, and gives the paths it was asked for. */
    function hostedServer(): string[] {
      const elsewhere: string[] = [];
      const local = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.host !== 'hosted.example') return local(input, init);
        elsewhere.push(url.pathname);
        return Response.json({ data: [{ id: 'large' }] });
      });
      return elsewhere;
    }

    it('asks the fast model when none is open', async () => {
      expect(await askedBeside()).toEqual(['small']);
    });

    it('asks the model of the open one, which the fast one would push out of memory', async () => {
      expect(await askedBeside('local/big')).toEqual(['big']);
    });

    it('never asks a hosted one, and passes it over for one on this Mac', async () => {
      const elsewhere = hostedServer();
      expect(await askedBeside('local/big', 'away/large')).toEqual(['big']);
      expect(elsewhere.filter((path) => path.includes('chat'))).toEqual([]);
    });

    it('asks the fast model when only a hosted one is open', async () => {
      const elsewhere = hostedServer();
      expect(await askedBeside('away/large')).toEqual(['small']);
      expect(elsewhere.filter((path) => path.includes('chat'))).toEqual([]);
    });
  });

  it('sends nothing to a model of Ollama’s cloud', async () => {
    config.models.fast = 'looks-local';
    ollama.cloud = ['looks-local'];
    await importText(await addAccount());
    expect(await answer('money.suggest')).toEqual({ refused: expect.stringMatching(/only by a model on this Mac/) });
    expect(ollama.requests).toEqual([]);
  });

  it('says so when Ollama does not answer', async () => {
    config.host = 'http://127.0.0.1:1';
    config.models.fast = 'not-heard-of';
    await importText(await addAccount());
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    expect(await answer('money.suggest')).toEqual({ refused: 'Ollama is not answering. Start it, then try again.' });
  });
});

describe('when something is wrong with the file', () => {
  it('says where the copies are, and leaves a damaged one as it is', async () => {
    await importText(await addAccount());
    closeMoneyDb();
    const damaged = Buffer.concat([Buffer.from('not a database'), Buffer.alloc(5000, 7)]);
    writeFileSync(moneyDbPath(), damaged);
    const db = moneyDbPath();
    const before = readdirSync(moneyBackupsDir());
    for (const method of ['money.overview', 'money.transactions', 'money.account.save'] as const) {
      const error = await refused(method, REQUESTS[method]);
      expect(error?.code).toBe('unavailable');
      expect(error?.message).toBe(
        `Quail can't read your money records. To go back to the last backup, quit Quail and every quail in a terminal, move ${db}, ${db}-wal and ${db}-shm to another folder, and copy the newest file in ${moneyBackupsDir()} to ${db}.`,
      );
    }
    expect(readFileSync(moneyDbPath())).toEqual(damaged);
    expect(readdirSync(moneyBackupsDir())).toEqual(before);
  });

  it('has advice that brings the last backup back, also when a log was left beside the damaged file', async () => {
    const accountId = await addAccount();
    const payments = (count: number, to: string) =>
      csv(
        ...Array.from(
          { length: count },
          (_, i): Line => ['2026-04-01', `${to} ${'ABCDEFGHIJ'[i % 10]}`, `-${i + 1}.00`],
        ),
      );
    await importText(accountId, payments(300, 'FIRST'));
    await importText(accountId, payments(500, 'SECOND'));
    const db = moneyDbPath();
    const log = readFileSync(`${db}-wal`);
    expect(log.length).toBeGreaterThan(0);
    closeMoneyDb();
    writeFileSync(db, Buffer.alloc(8192, 7));
    const message = (await refused('money.transactions'))?.message ?? 'it was read';
    writeFileSync(`${db}-wal`, log); // as a crash leaves it

    // Does what the sentence says, with the paths it names.
    const [, moved = '', folder = '', to = ''] =
      / move (.*) to another folder, and copy the newest file in (.*) to (.*)\.$/.exec(message) ?? [];
    const elsewhere = tempDir('moved');
    for (const path of moved.split(/, | and /)) if (existsSync(path)) renameSync(path, join(elsewhere, basename(path)));
    copyFileSync(join(folder, readdirSync(folder).sort().at(-1) ?? ''), to);
    expect((await answer('money.transactions')).total).toBe(300);
  });

  it.each([
    ['is a file', (folder: string) => writeFileSync(folder, '')],
    [
      'can’t be written',
      (folder: string) => {
        mkdirSync(folder);
        chmodSync(folder, 0o500);
      },
    ],
  ])('imports nothing when the folder of the copies %s, and names it', async (_, spoil) => {
    const accountId = await addAccount();
    const folder = moneyBackupsDir();
    rmSync(folder, { recursive: true, force: true });
    spoil(folder);
    expect(await refused('money.import', { upload: await upload(APRIL), accountId })).toEqual({
      code: 'invalid',
      message: `Quail could not make a backup in ${folder}, so it changed nothing. Check that the folder can be written to and the disk has room, then try again.`,
    });
    expect(rows()).toEqual([]);
    chmodSync(folder, 0o700);
    rmSync(folder, { recursive: true, force: true });
    expect(await answer('money.import', { upload: 'april', accountId })).toMatchObject({ added: 3 });
  });

  it('passes on no error that is not written for the owner', async () => {
    const id = await addAccount();
    getMoneyDb().exec(`CREATE TRIGGER no BEFORE INSERT ON balances BEGIN SELECT RAISE(ABORT, 'row LIDL -23.40'); END`);
    expect(await refused('money.balance', { accountId: id, cents: 1, on: '2026-04-01' })).toEqual({
      code: 'unavailable',
      message: 'Quail could not do that with your money records. Try again.',
    });
    expect(listBalances()).toEqual([]);
  });

  it('says when another program is using it', async () => {
    setCurrency('GBP');
    saveAccount({ name: 'Current', kind: 'checking' });
    vi.spyOn(getMoneyDb(), 'prepare').mockImplementation(() => {
      throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 517 });
    });
    expect(await refused('money.rules')).toEqual({
      code: 'busy',
      message: 'Your money records are in use. Try again in a moment.',
    });
  });
});

const HELLO = {
  kind: 'hello',
  protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
  client: { name: 't', version: '0' },
  requires: [],
};

/** The reply to a request among what was sent, once it is there. */
async function replyIn(sent: readonly string[], requestId: string): Promise<Reply> {
  return vi.waitFor(() => {
    const reply = sent.map((text) => JSON.parse(text)).find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (!reply) throw new Error(`no reply to ${requestId}`);
    return reply;
  });
}

/** The desktop app's port, as electron/engine-core.ts hands it to serveChannel. */
function memoryPort() {
  const sent: string[] = [];
  let hear: (text: string) => void = () => {};
  const port: FramePort = {
    post: (text) => sent.push(text),
    onMessage: (fn) => {
      hear = fn;
    },
    onClose: () => {},
    close: () => {},
  };
  return { port, say: (f: unknown) => hear(JSON.stringify(f)), reply: (id: string) => replyIn(sent, id) };
}

/** Enough of a browser's WebSocket for serveSocket. */
function fakeSocket() {
  const sent: string[] = [];
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    send: (t: string) => sent.push(t),
    close() {},
  });
  return Object.assign(ws, {
    sent,
    say: (frame: unknown) => ws.emit('message', Buffer.from(JSON.stringify(frame)), false),
    reply: (id: string) => replyIn(sent, id),
  });
}
