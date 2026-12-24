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
  it('reads only two different currencies', () => {
    expect(currencyPair('gbp-jpy')).toBe('GBPJPY=X');
    for (const text of ['google', 'amazon', 'nvidia', 'USD/USD', 'EUR', 'EUR/USD/JPY', 'BTC-USD'])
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
