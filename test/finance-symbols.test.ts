import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FINANCE_SYMBOL_PATTERN } from '../src/interaction/finance';
import {
  currencyPair,
  KNOWN_SYMBOLS,
  looksLikeSymbol,
  resolveSymbol,
  searchSymbol,
} from '../src/tools/finance/symbols';
import { SymbolNotFound } from '../src/tools/finance/yahoo';

/** Finding the symbol a name means, against Yahoo's captured search answers; anything else answers 503. */

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/finance/${name}.json`, import.meta.url), 'utf8'));
const { signal } = new AbortController();

/** What was searched for, in order. */
let searched: (string | null)[] = [];
let answer: unknown;

beforeEach(() => {
  searched = [];
  answer = fixture('search-apple');
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.host !== 'query1.finance.yahoo.com' || url.pathname !== '/v1/finance/search')
      return new Response('', { status: 503 });
    searched.push(url.searchParams.get('q'));
    return Response.json(answer);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveSymbol', () => {
  it('takes gold for the metal, not the company called Gold.com', async () => {
    answer = fixture('search-gold');
    for (const text of ['gold', 'Gold', ' GOLD ']) expect(await resolveSymbol(text, signal)).toBe('GC=F');
    expect(searched).toEqual([]);
  });

  it('takes apple for the company, not a future on its shares', async () => {
    expect(await resolveSymbol('apple', signal)).toBe('AAPL');
    expect(searched).toEqual(['apple']);
  });

  it('skips a kind of thing it does not know', async () => {
    const { quotes } = fixture('search-apple');
    answer = { quotes: [{ symbol: 'AAPL270115C00300000', quoteType: 'OPTION' }, ...quotes] };
    expect(await resolveSymbol('apple', signal)).toBe('AAPL');
  });

  it.each([
    ['oil', 'CL=F'],
    ['crude', 'CL=F'],
    ['WTI', 'CL=F'],
    ['Brent', 'BZ=F'],
    ['natural  gas', 'NG=F'],
    ['S&P 500', '^GSPC'],
    ['the Dow', '^DJI'],
    ['Nasdaq', '^IXIC'],
    ['FTSE 100', '^FTSE'],
    ['nikkei', '^N225'],
    ['VIX', '^VIX'],
    ['bitcoin', 'BTC-USD'],
    ['ETH', 'ETH-USD'],
  ])('knows %s without searching', async (text, symbol) => {
    expect(await resolveSymbol(text, signal)).toBe(symbol);
    expect(searched).toEqual([]);
  });

  it('takes capitals as a symbol and searches for small letters', async () => {
    for (const symbol of ['AAPL', '7203.T', '^GSPC', 'BRK-B', 'GC=F'])
      expect(await resolveSymbol(symbol, signal)).toBe(symbol);
    expect(searched).toEqual([]);
    expect(await resolveSymbol('aapl', signal)).toBe('AAPL');
    expect(searched).toEqual(['aapl']);
  });

  it.each(['EUR/USD', 'eurusd', 'eur usd', 'EURUSD'])('takes %s for the currency pair', async (text) => {
    expect(await resolveSymbol(text, signal)).toBe('EURUSD=X');
    expect(searched).toEqual([]);
  });

  it.each([
    ['euro to dollar', 'EURUSD=X'],
    ['EUR to USD', 'EURUSD=X'],
    ['dollar yen', 'USDJPY=X'],
    ['pounds in euros', 'GBPEUR=X'],
    ['Euro vs US dollar', 'EURUSD=X'],
    ['usd/jpy', 'USDJPY=X'],
  ])('takes "%s", as the user said it, for a pair', async (text, symbol) => {
    expect(await resolveSymbol(text, signal)).toBe(symbol);
    expect(searched).toEqual([]);
  });

  it('searches for one currency, and for a pair that is not one', async () => {
    const names = ['euro', 'dollar to dollar', 'gold to dollar', 'apple to dollar'];
    for (const text of names) expect(await resolveSymbol(text, signal)).toBe('AAPL');
    expect(searched).toEqual(names);
    expect(await resolveSymbol('gold', signal)).toBe('GC=F');
  });

  it('says so when nothing is found', async () => {
    answer = { quotes: [] };
    await expect(resolveSymbol('notathing', signal)).rejects.toThrow(
      'No market symbol found for "notathing". Try the ticker.',
    );
    // A name every object has must not be read out of the table.
    await expect(resolveSymbol('constructor', signal)).rejects.toThrow('No market symbol found');
  });

  it('does not search for nothing', async () => {
    await expect(resolveSymbol('  ', signal)).rejects.toThrow('No market symbol found');
    expect(searched).toEqual([]);
  });
});

describe('a company name in capitals', () => {
  it('is taken as typed, and looks like a symbol, so a tool can tell where a not-found came from', async () => {
    expect(await resolveSymbol('NVIDIA', signal)).toBe('NVIDIA');
    expect(searched).toEqual([]);
    expect(looksLikeSymbol('NVIDIA')).toBe(true);
    for (const text of ['nvidia', 'NVIDIA CORP', '']) expect(looksLikeSymbol(text)).toBe(false);
  });

  it('is found by searchSymbol', async () => {
    answer = fixture('search-nvidia');
    expect(await searchSymbol('NVIDIA', signal)).toBe('NVDA');
    expect(searched).toEqual(['NVIDIA']);
  });

  it('is a SymbolNotFound when the search has none', async () => {
    answer = { quotes: [] };
    const error = await searchSymbol('NOTATHING', signal).catch((e) => e);
    expect(error).toBeInstanceOf(SymbolNotFound);
    expect(error.text).toBe('NOTATHING');
  });
});

describe('currencyPair', () => {
  it.each([
    'EURUSD',
    'eur usd',
    'EUR/USD',
    'EUR - USD',
    'euro/dollar',
    'euro to us dollar',
    'euros in dollars',
    'euro versus dollar',
    'euro  against  dollar',
    'EUR dollar',
  ])('reads "%s" with any word or mark between its sides', (text) => {
    expect(currencyPair(text)).toBe('EURUSD=X');
  });

  it('reads "dollars per euro" as what one euro costs', () => {
    expect(currencyPair('dollars per euro')).toBe('EURUSD=X');
    expect(currencyPair('JPY per USD')).toBe('USDJPY=X');
  });

  it.each([
    ['sterling', 'GBP'],
    ['British pounds', 'GBP'],
    ['japanese yen', 'JPY'],
    ['swiss francs', 'CHF'],
    ['franc', 'CHF'],
    ['canadian dollars', 'CAD'],
    ['australian dollar', 'AUD'],
    ['Aussie dollar', 'AUD'],
    ['new zealand dollar', 'NZD'],
    ['kiwi', 'NZD'],
    ['yuan', 'CNY'],
    ['renminbi', 'CNY'],
    ['indian rupees', 'INR'],
    ['rupee', 'INR'],
    ['mexican pesos', 'MXN'],
    ['peso', 'MXN'],
    ['won', 'KRW'],
    ['brazilian real', 'BRL'],
    ['reais', 'BRL'],
    ['krona', 'SEK'],
    ['kronor', 'SEK'],
    ['krone', 'NOK'],
    ['kroner', 'NOK'],
    ['rand', 'ZAR'],
    ['singapore dollar', 'SGD'],
    ['Hong Kong dollars', 'HKD'],
  ])('knows the %s on either side', (name, code) => {
    expect(currencyPair(`${name} to euro`)).toBe(`${code}EUR=X`);
    expect(currencyPair(`us dollar ${name}`)).toBe(`USD${code}=X`);
  });

  it('reads only two different currencies', () => {
    expect(currencyPair('gbp-jpy')).toBe('GBPJPY=X');
    for (const text of [
      'google',
      'amazon',
      'nvidia',
      'USD/USD',
      'EUR',
      'EUR/USD/JPY',
      'BTC-USD',
      'euro',
      'US dollar',
      'euro to',
      'euro to dollar to yen',
      'euroto dollar',
      'dollar in us dollars',
      'Dollar General',
    ])
      expect(currencyPair(text)).toBeUndefined();
  });
});

describe('KNOWN_SYMBOLS', () => {
  it('is keyed as names are looked up, and holds only symbols a card can carry', () => {
    for (const [name, symbol] of KNOWN_SYMBOLS) {
      expect(name).toBe(name.toLowerCase().trim());
      expect(symbol).toMatch(FINANCE_SYMBOL_PATTERN);
    }
  });
});
