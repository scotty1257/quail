import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeMoneyDb, getMoneyDb } from '../src/money/db';
import { followedValue } from '../src/money/followed';
import { addHolding, portfolio, resetPrices } from '../src/money/prices';
import {
  listHoldings,
  listInvestmentValues,
  removeAccount,
  removeHolding,
  saveAccount,
  setCurrency,
} from '../src/money/records';
import { MoneyRefusal } from '../src/money/refusal';
import { type FollowedFund, MAX_CENTS } from '../src/money/types';
import { chartReply, dailyReply, FakeYahoo, type Json, type Session } from './fake-yahoo';

/** What holdings are worth, at Yahoo's prices or the last ones known, and what is stored of it by day. */

const MINUTE = 60_000;
const yahoo = new FakeYahoo();
let isDown: boolean;
let accountId: number;

beforeEach(() => {
  yahoo.reset();
  resetPrices();
  isDown = false;
  vi.stubEnv('TZ', 'America/New_York');
  vi.stubEnv('QUAIL_MONEY_DB', join(mkdtempSync(join(tmpdir(), 'quail-prices-')), 'money.db'));
  // 8 PM in New York, when it is already the 5th in UTC.
  vi.useFakeTimers({ now: Date.parse('2026-03-05T01:00:00Z'), toFake: ['Date'] });
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    const reply = yahoo.reply(url);
    if (isDown) throw new TypeError('fetch failed');
    return reply;
  });
  setCurrency('USD');
  accountId = saveAccount({ name: 'Broker', kind: 'investment' }).id;
  price('AAPL', 100);
  price('MSFT', 10.5);
});
afterEach(() => {
  closeMoneyDb();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const UNREACHABLE =
  'Quail could not reach Yahoo Finance for the price. Check your connection, wait a minute, then save again.';
const signal = new AbortController().signal;
function price(symbol: string, regularMarketPrice: number, meta: Json = {}): void {
  yahoo.charts[symbol] = chartReply({ symbol, longName: `${symbol} Inc.`, regularMarketPrice, ...meta });
}
const add = (symbol: string, units = '1', more: { id?: number; accountId?: number; costCents?: number } = {}) =>
  addHolding({ accountId, symbol, units, costCents: 5000, ...more }, signal);
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const onDay = (day: string) => vi.setSystemTime(Date.parse(`${day}T17:00:00Z`));
const broker = (name: string) => saveAccount({ name, kind: 'investment' }).id;

describe('adding a holding', () => {
  it('finds the symbol, and saves with it', async () => {
    yahoo.searches.apple = { quotes: [{ symbol: 'AAPL', quoteType: 'EQUITY', longname: 'Apple Inc.' }] };
    const saved = await add('apple', '1.5');
    expect(saved).toEqual({ id: saved.id, accountId, symbol: 'AAPL', units: '1.5', costCents: 5000 });
    expect(listHoldings()).toEqual([saved]);
  });

  it('changes one, and takes its own symbol as it is', async () => {
    // Typed alone, CORN means the future.
    yahoo.searches.teucrium = { quotes: [{ symbol: 'CORN', quoteType: 'ETF', longname: 'Teucrium Corn' }] };
    price('CORN', 18);
    const { id } = await add('teucrium');
    expect(await add('CORN', '3', { id })).toEqual({ id, accountId, symbol: 'CORN', units: '3', costCents: 5000 });
    expect(listHoldings()).toHaveLength(1);
  });

  it.each(['0', '0.000', '-1', '1,5', '1e3', '', '0.123456789', 'ten'])('refuses the amount "%s"', async (units) => {
    await expect(add('AAPL', units)).rejects.toThrow(
      'How many you own has to be a number above zero with at most 8 decimals, like 1.5.',
    );
    expect(yahoo.asked).toEqual([]);
  });

  it('refuses an account that is not for investments, or is gone', async () => {
    const checking = saveAccount({ name: 'Current', kind: 'checking' }).id;
    await expect(add('AAPL', '1', { accountId: checking })).rejects.toThrow(
      'Current is not an investment account. Choose one that is, or add one.',
    );
    await expect(add('AAPL', '1', { accountId: 999 })).rejects.toThrow('That account is no longer there.');
    expect(yahoo.asked).toEqual([]);
  });

  it('refuses another currency, an unknown symbol and one it cannot check', async () => {
    price('SAP.DE', 200, { currency: 'EUR' });
    await expect(add('SAP.DE')).rejects.toThrow(
      'SAP.DE is priced in EUR, and your money is in USD. Choose a listing priced in USD.',
    );
    await expect(add('NOPE')).rejects.toThrow('Yahoo Finance has nothing called "NOPE".');
    isDown = true;
    await expect(add('AAPL')).rejects.toThrow(UNREACHABLE);
    expect(listHoldings()).toEqual([]);
  });

  it('refuses a holding worth more than quail keeps, or a larger cost', async () => {
    const tooMuch =
      'That is worth more than quail can keep, which is 10 billion USD for one holding. Check the amount.';
    await expect(add('AAPL', '1000000000000')).rejects.toThrow(tooMuch);
    await expect(add('AAPL', '100000000.0001')).rejects.toThrow(tooMuch);
    await expect(add('AAPL', '9'.repeat(400))).rejects.toThrow(tooMuch);
    const cost = 'The cost can be at most 10 billion. Check it.';
    await expect(add('AAPL', '1', { costCents: MAX_CENTS + 1 })).rejects.toThrow(cost);
    await expect(add('AAPL', '1', { costCents: -MAX_CENTS - 1 })).rejects.toThrow(cost);
    expect(listHoldings()).toEqual([]);
    await add('AAPL', '100000000', { costCents: MAX_CENTS });
    expect((await portfolio(signal))?.cents).toBe(MAX_CENTS);
    expect(listInvestmentValues()[0]?.cents).toBe(MAX_CENTS);
  });

  it.each<[string, () => void, string]>([
    [
      'finds nothing',
      () => {},
      'Yahoo Finance has nothing called "NOPE". Check the spelling, or type its ticker symbol, like AAPL.',
    ],
    [
      'refuses',
      () => {
        yahoo.charts.NOPE = 429;
      },
      'Yahoo Finance would not give the price just now. Wait a minute, then save again.',
    ],
    [
      'can’t be reached',
      () => {
        isDown = true;
      },
      UNREACHABLE,
    ],
    [
      'answers with something else',
      () => {
        yahoo.charts.NOPE = { nonsense: true };
      },
      'Yahoo Finance sent an answer that Quail could not read. Wait a minute, then save again.',
    ],
  ])('says what to do on the page when Yahoo %s', async (_, prepare, message) => {
    prepare();
    const error = await add('NOPE').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MoneyRefusal);
    expect((error as Error).message).toBe(message);
  });

  it('searches once for a name in capitals that is no symbol', async () => {
    yahoo.searches.NVIDIA = { quotes: [{ symbol: 'NVDA', quoteType: 'EQUITY', longname: 'NVIDIA Corporation' }] };
    price('NVDA', 220);
    expect((await add('NVIDIA')).symbol).toBe('NVDA');
    expect(yahoo.searched).toEqual(['NVIDIA']);
  });

  it('changes a holding by its stored price when Yahoo dropped the symbol or is down', async () => {
    const { id } = await add('MSFT');
    later(20 * MINUTE);
    delete yahoo.charts.MSFT;
    expect((await add('MSFT', '2', { id })).units).toBe('2');
    isDown = true;
    later(2 * MINUTE);
    expect((await add('MSFT', '3', { id })).units).toBe('3');
    await expect(add('MSFT', '1000000000000', { id })).rejects.toThrow(/worth more than quail can keep/);
    // A new holding, or another symbol, is still refused.
    await expect(add('MSFT', '4')).rejects.toThrow(UNREACHABLE);
    await expect(add('AAPL', '4', { id })).rejects.toThrow(UNREACHABLE);
    expect(listHoldings().map((h) => [h.symbol, h.units])).toEqual([['MSFT', '3']]);
  });

  it('saves nothing once aborted', async () => {
    const stop = new AbortController();
    const adding = addHolding({ accountId, symbol: 'AAPL', units: '1', costCents: 1 }, stop.signal);
    stop.abort();
    await expect(adding).rejects.toThrow();
    expect(listHoldings()).toEqual([]);
  });

  it('takes a price in hundredths as its currency', async () => {
    removeAccount(accountId);
    setCurrency('GBP');
    accountId = broker('ISA');
    price('VOD.L', 72.46, { currency: 'GBp' });
    await add('VOD.L', '1000');
    expect((await portfolio(signal))?.holdings[0]).toMatchObject({ price: 0.7246, cents: 72460 });
  });
});

describe('the portfolio', () => {
  it('is undefined without holdings', async () => {
    expect(await portfolio(signal)).toBeUndefined();
  });

  it('adds up what the holdings are worth', async () => {
    const [apple, microsoft] = [await add('AAPL', '2'), await add('MSFT', '3', { costCents: 3000 })];
    expect(await portfolio(signal)).toEqual({
      cents: 23150,
      costCents: 8000,
      asOf: Date.now(),
      holdings: [
        { ...apple, name: 'AAPL Inc.', price: 100, cents: 20000 },
        { ...microsoft, name: 'MSFT Inc.', price: 10.5, cents: 3150 },
      ],
    });
  });

  it.each([
    ['1', 1.005, 101], // 1.005 * 100 is 100.49999999999999 in floating point
    ['0.00000001', 500_000, 1], // half a cent
    ['0.00000001', 499_999, 0],
    ['123456789.12345678', 0.07, 864197524],
    ['3000000', 1.5e-7, 45],
  ])('works out %s units at %d exactly', async (units, at, cents) => {
    price('AAPL', at);
    await add('AAPL', units);
    expect((await portfolio(signal))?.cents).toBe(cents);
  });

  it('rounds a price below zero away from zero too', async () => {
    price('CL=F', -0.125, { instrumentType: 'FUTURE' });
    await add('oil', '1');
    expect((await portfolio(signal))?.cents).toBe(-13);
  });

  it('asks once for each symbol, and not again for 15 minutes', async () => {
    await add('AAPL');
    await add('AAPL', '2', { accountId: broker('Other') });
    await add('MSFT');
    await portfolio(signal);
    later(14 * MINUTE);
    await portfolio(signal);
    expect(yahoo.chartsAsked).toEqual(['AAPL 1d', 'MSFT 1d']);
    later(MINUTE);
    await Promise.all([portfolio(signal), portfolio(signal)]);
    expect(yahoo.chartsAsked).toEqual(['AAPL 1d', 'MSFT 1d', 'AAPL 1d', 'MSFT 1d']);
  });

  it('sends Yahoo the symbols and nothing else', async () => {
    await add('AAPL', '17.25', { costCents: 987654 });
    await portfolio(signal);
    expect(yahoo.asked.map(String)).toEqual([
      'https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=1d&interval=5m',
    ]);
  });

  it('uses the last price when Yahoo fails, says so, and waits a minute to ask again', async () => {
    await add('AAPL');
    const fetchedAt = Date.now();
    later(20 * MINUTE);
    await add('MSFT');
    yahoo.charts.AAPL = 500;
    const worth = await portfolio(signal);
    expect(worth?.asOf).toBe(fetchedAt);
    expect(worth?.holdings[0]).toMatchObject({ price: 100, cents: 10000, stale: true });
    expect(worth?.holdings[1]).not.toHaveProperty('stale');
    const asked = yahoo.asked.length;
    later(MINUTE - 1);
    await portfolio(signal);
    expect(yahoo.asked).toHaveLength(asked);
    price('AAPL', 120);
    later(1);
    expect((await portfolio(signal))?.holdings[0]).toEqual(expect.not.objectContaining({ stale: true }));
    expect((await portfolio(signal))?.holdings[0]?.price).toBe(120);
  });

  it('leaves a holding without any usable price out of both sums, and keeps it in the list', async () => {
    await add('AAPL');
    const held = await add('MSFT', '1', { costCents: 700 });
    later(20 * MINUTE);
    price('MSFT', 9, { currency: 'EUR' }); // moved to another listing: never counted as dollars
    const worth = await portfolio(signal);
    expect(worth).toMatchObject({ cents: 10000, costCents: 5000 });
    expect(worth?.holdings[1]).toEqual({ ...held, name: 'MSFT Inc.' });
    price('AAPL', 9, { currency: 'EUR' });
    later(20 * MINUTE);
    expect(await portfolio(signal)).not.toHaveProperty('asOf');
  });

  it('goes on with the prices it has when Yahoo takes too long, and has the new ones later', async () => {
    await add('AAPL');
    later(16 * MINUTE);
    price('AAPL', 120);
    let arrives = () => {};
    const fetched = globalThis.fetch;
    const held = new Promise<void>((resolve) => {
      arrives = resolve;
    });
    vi.stubGlobal('fetch', async (input: string) => {
      await held;
      return fetched(input);
    });
    expect((await portfolio(signal, 5))?.holdings).toMatchObject([{ cents: 10000, stale: true }]);
    arrives();
    const next = await portfolio(signal);
    expect(next?.holdings).toMatchObject([{ cents: 12000 }]);
    expect(next?.holdings[0]).not.toHaveProperty('stale');
  });

  it('ends only the wait of the caller that stopped', async () => {
    await add('AAPL');
    later(20 * MINUTE);
    const stop = new AbortController();
    const [stopped, other] = [portfolio(stop.signal), portfolio(signal)];
    stop.abort();
    await expect(stopped).rejects.toThrow();
    expect((await other)?.holdings[0]).not.toHaveProperty('stale');
    expect(yahoo.asked).toHaveLength(2);
  });
});

describe('values by day', () => {
  const values = () => listInvestmentValues().map((v) => [v.accountId, v.on, v.cents]);

  it('keeps none over the most an amount may be, for one holding or an account', async () => {
    const grown = await add('AAPL', '100000000', { costCents: 700 });
    price('AAPL', 101);
    later(20 * MINUTE);
    expect(await portfolio(signal)).toEqual({ cents: 0, costCents: 0, holdings: [{ ...grown, name: 'AAPL Inc.' }] });
    price('AAPL', 60);
    later(20 * MINUTE);
    await add('AAPL', '100000000');
    expect((await portfolio(signal))?.cents).toBe(1_200_000_000_000);
    expect(values()).toEqual([]);
  });

  it('end also after a value too large to read', async () => {
    const { id } = await add('AAPL');
    getMoneyDb()
      .prepare('INSERT INTO investment_values(account_id, day, cents) VALUES (?, ?, 10000000000000000)')
      .run(accountId, '2026-03-02');
    expect(removeHolding(id)).toBe(true);
    const marks = getMoneyDb().prepare('SELECT day FROM investment_values WHERE cents IS NULL').all();
    expect(marks.map((row) => row.day)).toEqual(['2026-03-04']);
  });

  it("keeps one for each account and day, the local day's latest", async () => {
    await add('AAPL');
    const other = broker('Other');
    await add('MSFT', '2', { accountId: other });
    expect(values()).toEqual([]);
    await portfolio(signal);
    price('AAPL', 110);
    later(20 * MINUTE);
    await portfolio(signal);
    const first = [
      [accountId, '2026-03-04', 11000],
      [other, '2026-03-04', 2100],
    ];
    expect(values()).toEqual(first);
    onDay('2026-03-05');
    await portfolio(signal);
    expect(values()).toEqual([...first, [accountId, '2026-03-05', 11000], [other, '2026-03-05', 2100]]);
  });

  it('keeps none for an account with an old price, or one fetched before midnight', async () => {
    await add('AAPL');
    await add('MSFT');
    const other = broker('Other');
    await add('AAPL', '1', { accountId: other });
    later(20 * MINUTE);
    yahoo.charts.MSFT = 500;
    await portfolio(signal);
    expect(values()).toEqual([[other, '2026-03-04', 10000]]);
    vi.setSystemTime(Date.parse('2026-03-05T04:55:00Z'));
    await portfolio(signal);
    later(10 * MINUTE);
    await portfolio(signal);
    expect(values()).toEqual([[other, '2026-03-04', 10000]]);
  });

  it('ends them when the last holding goes, and not before', async () => {
    const [apple, microsoft] = [await add('AAPL'), await add('MSFT')];
    await portfolio(signal);
    onDay('2026-03-06');
    await portfolio(signal);
    removeHolding(apple.id);
    expect(values().at(-1)).toEqual([accountId, '2026-03-06', 11050]);
    removeHolding(microsoft.id);
    const ended = [
      [accountId, '2026-03-04', 11050],
      [accountId, '2026-03-06', null],
    ];
    expect(values()).toEqual(ended);
    // Added again the same day, it takes the mark away, and its value takes the place.
    const again = await add('AAPL', '3');
    expect(values()).toEqual(ended.slice(0, 1));
    await portfolio(signal);
    expect(values()).toEqual([ended[0], [accountId, '2026-03-06', 30000]]);
    removeHolding(again.id);
    expect(values()).toEqual(ended);
  });

  it('ends those of the account a holding moved away from', async () => {
    const { id } = await add('AAPL');
    await portfolio(signal);
    onDay('2026-03-06');
    const other = broker('Other');
    await add('AAPL', '1', { id, accountId: other });
    await portfolio(signal);
    expect(values()).toEqual([
      [accountId, '2026-03-04', 10000],
      [accountId, '2026-03-06', null],
      [other, '2026-03-06', 10000],
    ]);
  });

  it('forgets those that began the day the last holding went, but not the ones before', async () => {
    const first = await add('AAPL');
    await portfolio(signal);
    removeHolding(first.id);
    expect(values()).toEqual([]);
    const second = await add('AAPL');
    await portfolio(signal);
    onDay('2026-03-06');
    removeHolding(second.id);
    const ended = values();
    onDay('2026-03-08');
    const slip = await add('AAPL');
    await portfolio(signal);
    removeHolding(slip.id);
    expect(values()).toEqual(ended);
  });

  it('keeps no value of a holding that went while its price was asked for', async () => {
    const { id } = await add('AAPL');
    await portfolio(signal);
    onDay('2026-03-06');
    const asking = portfolio(signal);
    removeHolding(id);
    expect(await asking).toBeUndefined();
    expect(values().at(-1)).toEqual([accountId, '2026-03-06', null]);
  });

  it('go with their account', async () => {
    await add('AAPL');
    await portfolio(signal);
    removeAccount(accountId);
    expect(values()).toEqual([]);
  });
});

// ── funds without a ticker ──────────────────────────────────────────────────

const SPARTAN: FollowedFund = {
  name: 'Spartan 500',
  balanceCents: 5_000_000,
  on: '2026-03-02',
  fee: '0.10',
  followedFee: '0.015',
};
/** A holding as it is typed that is a fund without a ticker. */
const typedFund = (fund: Partial<FollowedFund> = {}, more: { id?: number; symbol?: string } = {}) => ({
  accountId,
  symbol: 'FXAIX',
  costCents: 4_000_000,
  ...more,
  fund: { ...SPARTAN, ...fund },
});
const follow = (...typed: Parameters<typeof typedFund>) => addHolding(typedFund(...typed), signal);
const sessions = (list: Session[], meta: Json = {}, symbol = 'FXAIX') => {
  yahoo.charts[symbol] = dailyReply(list, { symbol, ...meta });
};

describe('the value of a fund that follows another', () => {
  const year = { growth: 1.02, until: '2026-12-15' };
  const fund = { ...SPARTAN, on: '2025-12-15' };

  it('is the balance moved by the return, less the difference between the fees', () => {
    expect(followedValue(fund, year)).toBe(5_095_665);
  });

  it('takes no fee off twice: with the same one, only the return counts', () => {
    expect(followedValue({ ...fund, followedFee: '0.1' }, year)).toBe(5_100_000);
  });

  it('gains the difference when it is the cheaper one', () => {
    expect(followedValue({ ...fund, fee: '0.015', followedFee: '0.10' }, year)).toBe(5_104_335);
  });

  it('is the balance until there is a close after its day', () => {
    expect(followedValue({ ...fund, on: '2026-12-15' }, { growth: 1, until: '2026-12-15' })).toBe(5_000_000);
    expect(followedValue({ ...fund, on: '2026-12-20' }, { growth: 1, until: '2026-12-18' })).toBe(5_000_000);
  });
});

describe('a fund without a ticker', () => {
  beforeEach(() =>
    sessions([
      ['2026-02-27', 100],
      ['2026-03-02', 200],
      ['2026-03-03', 190, 200],
      ['2026-03-04', 199.5, 210],
    ]),
  );

  it('is saved with the symbol it follows, and valued by the return since its balance', async () => {
    yahoo.searches['fidelity 500'] = {
      quotes: [{ symbol: 'FXAIX', quoteType: 'MUTUALFUND', longname: 'Fidelity 500 Index Fund' }],
    };
    const saved = await follow({}, { symbol: 'fidelity 500' });
    expect(saved).toEqual({ id: saved.id, accountId, symbol: 'FXAIX', costCents: 4_000_000, fund: SPARTAN });
    expect(listHoldings()).toEqual([saved]);
    const cents = followedValue(SPARTAN, { growth: 1.05, until: '2026-03-04' });
    expect(cents).toBeGreaterThan(5_249_900);
    // No price: the figure is an estimate, and the followed fund's own price would say nothing of it.
    expect(await portfolio(signal)).toEqual({
      cents,
      costCents: 4_000_000,
      asOf: Date.now(),
      holdings: [{ ...saved, name: 'Spartan 500', cents }],
    });
    expect(listInvestmentValues()).toEqual([{ accountId, on: '2026-03-04', cents }]);
  });

  it('sends Yahoo what it follows and a standard range, and nothing of the fund', async () => {
    await follow();
    await portfolio(signal);
    expect(yahoo.asked.map(String)).toEqual([
      'https://query1.finance.yahoo.com/v8/finance/chart/FXAIX?range=1mo&interval=1d',
    ]);
  });

  it('stands beside a share of what it follows', async () => {
    await add('AAPL');
    sessions([['2026-03-02', 50]], {}, 'AAPL');
    await follow({}, { symbol: 'AAPL' });
    expect((await portfolio(signal))?.holdings).toMatchObject([
      { units: '1', cents: 10000 },
      { name: 'Spartan 500', cents: 5_000_000 },
    ]);
  });

  it('shares a request with another since the same day, and asks again after 15 minutes', async () => {
    await follow();
    await follow({ name: 'Spartan 500 B' });
    later(14 * MINUTE);
    await portfolio(signal);
    expect(yahoo.asked).toHaveLength(1);
    later(MINUTE);
    await portfolio(signal);
    expect(yahoo.asked).toHaveLength(2);
  });

  it('goes on from a new balance and day, and becomes a share and back', async () => {
    const { id } = await follow();
    const changed = await follow({ balanceCents: 6_000_000, on: '2026-03-04' }, { id });
    expect(listHoldings()).toEqual([changed]);
    expect((await portfolio(signal))?.cents).toBe(6_000_000);
    const share = await add('AAPL', '2', { id });
    expect(listHoldings()).toEqual([share]);
    expect(share).not.toHaveProperty('fund');
    expect(getMoneyDb().prepare('SELECT count(*) AS n FROM followed_funds').get()?.n).toBe(0);
    const again = await follow({}, { id });
    expect(listHoldings()).toEqual([again]);
  });

  it('goes with its holding, and with its account', async () => {
    const rows = () => getMoneyDb().prepare('SELECT count(*) AS n FROM followed_funds').get()?.n;
    removeHolding((await follow()).id);
    expect(rows()).toBe(0);
    await follow();
    removeAccount(accountId);
    expect(rows()).toBe(0);
  });

  it('uses the last return when Yahoo is down and says so, but takes no new day without one', async () => {
    const { id } = await follow();
    const { cents } = (await portfolio(signal))!;
    const fetchedAt = Date.now();
    later(20 * MINUTE);
    isDown = true;
    const worth = await portfolio(signal);
    expect(worth).toMatchObject({ cents, asOf: fetchedAt, holdings: [{ cents, stale: true }] });
    later(2 * MINUTE);
    expect((await follow({ balanceCents: 6_000_000 }, { id })).fund?.balanceCents).toBe(6_000_000);
    await expect(follow({ on: '2026-03-03' }, { id })).rejects.toThrow(UNREACHABLE);
    expect(listHoldings()[0].fund?.on).toBe('2026-03-02');
  });

  it.each<[string, Partial<FollowedFund>, string]>([
    ['no name', { name: '  ' }, 'Give the fund a name.'],
    ['a long name', { name: 'x'.repeat(101) }, 'Use a name of 100 characters or fewer.'],
    ['no balance', { balanceCents: 0 }, 'The balance has to be above zero.'],
    ['a balance below zero', { balanceCents: -1 }, 'The balance has to be above zero.'],
    ['a huge balance', { balanceCents: MAX_CENTS + 1 }, 'The balance can be at most 10 billion. Check it.'],
    ['tomorrow', { on: '2026-03-05' }, "The balance can't be from a day that is still to come. Check its day."],
    ['no day', { on: '2026-02-30' }, 'The day of the balance has to be one of the calendar, written like 2026-03-14.'],
    ['an old day', { on: '2017-03-03' }, 'The balance can be 9 years old at most. Type a newer one.'],
    ...['', '-1', '10.1', '11', '0.12345', '0,1', 'low', '.', '1e1'].map(
      (fee): [string, Partial<FollowedFund>, string] => [
        `the fee "${fee}"`,
        { fee },
        'Its fee has to be a number from 0 to 10 with at most 4 decimals, like 0.015.',
      ],
    ),
    [
      'a wrong followed fee',
      { followedFee: 'x' },
      'The fee of the fund it follows has to be a number from 0 to 10 with at most 4 decimals, like 0.015.',
    ],
  ])('refuses %s before Yahoo is asked', async (_, fund, message) => {
    const error = await follow(fund).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MoneyRefusal);
    expect((error as Error).message).toBe(message);
    expect(yahoo.asked).toEqual([]);
    expect(listHoldings()).toEqual([]);
  });

  it('takes fees from 0 to 10, a day of nine years ago, and a name without the spaces around it', async () => {
    sessions([['2017-03-03', 100]]);
    const { fund } = await follow({ name: ' Spartan 500 ', on: '2017-03-04', fee: '10.0000', followedFee: '.015' });
    expect(fund).toMatchObject({ name: 'Spartan 500', fee: '10.0000', followedFee: '.015' });
    expect((await follow({ fee: '0' })).fund?.fee).toBe('0');
  });

  it('refuses what can’t be followed: an index, a currency, another currency, and no close by that day', async () => {
    sessions([['2026-03-02', 6000]], { instrumentType: 'INDEX' }, '^GSPC');
    await expect(follow({}, { symbol: 'S&P 500' })).rejects.toThrow(
      '^GSPC is an index, which leaves out dividends. Choose a fund or an ETF that tracks it, like FXAIX.',
    );
    sessions([['2026-03-02', 60_000]], { instrumentType: 'CRYPTOCURRENCY' }, 'BTC-USD');
    await expect(follow({}, { symbol: 'bitcoin' })).rejects.toThrow(
      'BTC-USD is not a share, an ETF or a fund. Choose one of those to follow.',
    );
    sessions([['2026-03-02', 60]], { currency: 'EUR' }, 'VUSA.DE');
    await expect(follow({}, { symbol: 'VUSA.DE' })).rejects.toThrow('VUSA.DE is priced in EUR');
    await expect(follow({ on: '2026-02-26' })).rejects.toThrow(
      'Yahoo Finance has no price of FXAIX from 2026-02-26 or shortly before. Choose a later balance, or another fund to follow.',
    );
    expect(listHoldings()).toEqual([]);
  });

  it('refuses one that would be worth more than quail keeps', async () => {
    await expect(follow({ balanceCents: MAX_CENTS })).rejects.toThrow(/worth more than quail can keep/);
  });
});
