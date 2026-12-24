/** Finding the market symbol a name means, so the model can pass "apple" or "gold" as the author said it. */

import { FINANCE_SYMBOL_PATTERN } from '../../interaction/finance';
import { SymbolNotFound, searchSymbols } from './yahoo';

/**
 * Names that mean one thing in a question about markets but that Yahoo's search can match to something else (Gold.com
 * Inc is listed as GOLD). Keyed by the name in lower case. The commodities are their front-month futures.
 */
export const KNOWN_SYMBOLS: ReadonlyMap<string, string> = new Map([
  ['gold', 'GC=F'],
  ['silver', 'SI=F'],
  ['copper', 'HG=F'],
  ['platinum', 'PL=F'],
  ['palladium', 'PA=F'],
  ['oil', 'CL=F'],
  ['crude', 'CL=F'],
  ['crude oil', 'CL=F'],
  ['wti', 'CL=F'],
  ['wti crude', 'CL=F'],
  ['brent', 'BZ=F'],
  ['brent crude', 'BZ=F'],
  ['brent oil', 'BZ=F'],
  ['natural gas', 'NG=F'],
  ['natgas', 'NG=F'],
  ['gasoline', 'RB=F'],
  ['wheat', 'ZW=F'],
  ['corn', 'ZC=F'],
  ['soybeans', 'ZS=F'],
  ['soybean', 'ZS=F'],
  ['coffee', 'KC=F'],
  ['sugar', 'SB=F'],
  ['cocoa', 'CC=F'],
  ['cotton', 'CT=F'],
  ['s&p 500', '^GSPC'],
  ['s&p500', '^GSPC'],
  ['s&p', '^GSPC'],
  ['sp500', '^GSPC'],
  ['sp 500', '^GSPC'],
  ['dow', '^DJI'],
  ['dow jones', '^DJI'],
  ['nasdaq', '^IXIC'],
  ['nasdaq composite', '^IXIC'],
  ['nasdaq 100', '^NDX'],
  ['russell 2000', '^RUT'],
  ['russell', '^RUT'],
  ['ftse 100', '^FTSE'],
  ['ftse', '^FTSE'],
  ['dax', '^GDAXI'],
  ['nikkei', '^N225'],
  ['nikkei 225', '^N225'],
  ['vix', '^VIX'],
  ['bitcoin', 'BTC-USD'],
  ['btc', 'BTC-USD'],
  ['ethereum', 'ETH-USD'],
  ['ether', 'ETH-USD'],
  ['eth', 'ETH-USD'],
]);

/** The currencies a pair can be made of. A list, because any six-letter name ("google") has the shape of a pair. */
const CURRENCIES = new Set(
  (
    'USD EUR GBP JPY CHF CAD AUD NZD CNY CNH HKD SGD KRW TWD INR IDR MYR PHP THB VND PKR ' +
    'SEK NOK DKK ISK PLN CZK HUF RON TRY UAH ILS AED SAR QAR KWD EGP ZAR NGN KES MAD MXN BRL ARS CLP COP PEN'
  ).split(' '),
);

/** What people call a currency, in lower case and one of it; a plural in "s" is understood, and others are listed. */
const CURRENCY_NAMES: ReadonlyMap<string, string> = new Map([
  ['euro', 'EUR'],
  ['dollar', 'USD'],
  ['us dollar', 'USD'],
  ['pound', 'GBP'],
  ['sterling', 'GBP'],
  ['british pound', 'GBP'],
  ['yen', 'JPY'],
  ['japanese yen', 'JPY'],
  ['swiss franc', 'CHF'],
  ['franc', 'CHF'],
  ['canadian dollar', 'CAD'],
  ['australian dollar', 'AUD'],
  ['aussie dollar', 'AUD'],
  ['new zealand dollar', 'NZD'],
  ['kiwi', 'NZD'],
  ['yuan', 'CNY'],
  ['renminbi', 'CNY'],
  ['rupee', 'INR'],
  ['indian rupee', 'INR'],
  ['mexican peso', 'MXN'],
  ['peso', 'MXN'],
  ['won', 'KRW'],
  ['real', 'BRL'],
  ['reais', 'BRL'],
  ['brazilian real', 'BRL'],
  ['brazilian reais', 'BRL'],
  ['krona', 'SEK'],
  ['kronor', 'SEK'],
  ['krone', 'NOK'],
  ['kroner', 'NOK'],
  ['rand', 'ZAR'],
  ['singapore dollar', 'SGD'],
  ['hong kong dollar', 'HKD'],
]);

/** A currency's code or name, as one side of a pair. */
const SIDE = `(${[...CURRENCY_NAMES.keys()].map((name) => `${name}s?`).join('|')}|${[...CURRENCIES].join('|')})`;
/** Two sides with nothing, a space, a mark or a word between them. */
const PAIR = new RegExp(`^${SIDE}(?:\\s*[/-]?\\s*|\\s+(to|in|vs|versus|against|per)\\s+)${SIDE}$`, 'i');

/** The code of a side that PAIR matched. */
function currencyCode(side: string): string {
  const name = side.toLowerCase();
  return CURRENCY_NAMES.get(name) ?? CURRENCY_NAMES.get(name.replace(/s$/, '')) ?? side.toUpperCase();
}

/**
 * Yahoo's symbol for a currency pair, which is the price of its first currency in its second: `EUR/USD`, `EURUSD`,
 * `eur usd` or "euro to dollar". Undefined for anything else, a single currency included. "Dollars per euro" is the
 * price of a euro, so `per` puts its second currency first.
 */
export function currencyPair(text: string): string | undefined {
  const [, first, word, second] = PAIR.exec(text.trim().replace(/\s+/g, ' ')) ?? [];
  if (!first || !second) return undefined;
  const [a, b] = [currencyCode(first), currencyCode(second)];
  if (a === b) return undefined;
  return word?.toLowerCase() === 'per' ? `${b}${a}=X` : `${a}${b}=X`;
}

/**
 * Whether text is written as a symbol: "NVIDIA" is, though its symbol is NVDA. resolveSymbol takes such text as typed,
 * except a name quail knows ("GOLD") or a currency pair ("EURUSD"), which it looks for first. Text is not trimmed here,
 * so a space at either end makes it no symbol.
 */
export const looksLikeSymbol = (text: string): boolean => FINANCE_SYMBOL_PATTERN.test(text);

/** The symbol of Yahoo's best search match for a name. Throws SymbolNotFound when there is none. */
export async function searchSymbol(text: string, signal: AbortSignal): Promise<string> {
  const [best] = await searchSymbols(text, signal);
  if (!best) throw new SymbolNotFound(text);
  return best.symbol;
}

/**
 * The symbol a name or ticker means: a name quail knows, then a currency pair, then text already written as a symbol
 * (in capitals, and not checked: the price request throws SymbolNotFound if there is none), then a search.
 */
export async function resolveSymbol(text: string, signal: AbortSignal): Promise<string> {
  const typed = text.trim().replace(/\s+/g, ' ');
  if (!typed) throw new SymbolNotFound(text);
  const known = KNOWN_SYMBOLS.get(typed.toLowerCase().replace(/^the /, '')) ?? currencyPair(typed);
  if (known) return known;
  return looksLikeSymbol(typed) ? typed : searchSymbol(typed, signal);
}

/**
 * What `fetchFor` gives for the symbol a name means. A company name in capitals ("NVIDIA") is taken for a symbol, so
 * when Yahoo has none by that name it is searched for, once. Only text taken as typed is: "GOLD" stays the metal, and
 * never becomes the company called Gold.com. When there is no price either way, the error names the text that was
 * asked for, and the symbol tried when that is another: the user never said "GC=F".
 */
export async function withSymbol<T>(
  text: string,
  signal: AbortSignal,
  fetchFor: (symbol: string) => Promise<T>,
): Promise<T> {
  const asked = text.trim();
  const symbol = await resolveSymbol(text, signal);
  const fetchNamed = (tried: string) =>
    fetchFor(tried).catch((error: unknown) => {
      throw error instanceof SymbolNotFound && tried !== asked ? new SymbolNotFound(asked, tried) : error;
    });
  try {
    return await fetchNamed(symbol);
  } catch (error) {
    if (!(error instanceof SymbolNotFound) || symbol !== asked) throw error;
    return fetchNamed(await searchSymbol(symbol, signal));
  }
}
