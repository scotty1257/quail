import { FINANCE_MAX_NAME } from '../interaction/finance';
import { plainLabel } from '../interaction/plainline';
import { withSymbol } from '../tools/finance/symbols';
import { majorCurrency } from '../tools/finance/text';
import { fetchChart, SymbolNotFound, YahooRefused, YahooUnreachable, YahooUnreadable } from '../tools/finance/yahoo';
import { rejectOnStop, within } from '../util/within';
import { isTooLarge } from './cells';
import { localDay } from './dates';
import { inMoneyTransaction } from './db';
import { smallest } from './extremes';
import { sumOf } from './figures';
import { groupBy } from './group';
import {
  getCurrency,
  getPrice,
  listAccounts,
  listHoldings,
  type Price,
  saveHolding,
  saveInvestmentValue,
  savePrice,
} from './records';
import { MoneyRefusal } from './refusal';
import type { Holding, Portfolio } from './types';

/** What holdings are worth, at Yahoo Finance's prices. Yahoo is sent symbols, and nothing else of the records. */

/** How long a fetched price is used before Yahoo is asked again. */
const FRESH_MS = 15 * 60_000;
/** How long after a failure the same symbol isn't asked for again. */
const RETRY_MS = 60_000;

/** The requests under way, so that two for one symbol share one. */
const pending = new Map<string, Promise<void>>();
const failures = new Map<string, { at: number; error: unknown }>();

/** Forgets the failures and the requests under way, so a test starts without the last one's. */
export function resetPrices(): void {
  pending.clear();
  failures.clear();
}

/** Within `ms` of `now`. A time further ahead, from before the clock was set back, doesn't count as recent. */
const isRecent = (at: number, ms: number, now: number): boolean => Math.abs(now - at) < ms;

// --- Decimal numbers, exactly ---

/** `digits` divided by ten `places` times; `places` is below 0 for a large number written as 1e21. */
interface Decimal {
  digits: bigint;
  places: number;
}

/** Reads what a holding's units or String(number) can hold. */
function decimalOf(text: string): Decimal {
  const [, sign, whole, fraction = '', exponent = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(text) ?? [];
  if (whole === undefined)
    throw new MoneyRefusal("A holding has an amount quail can't read. Remove it and add it again.");
  return { digits: BigInt(`${sign}${whole}${fraction}`), places: fraction.length - Number(exponent) };
}

/** What the units are worth in cents, rounded once, half away from zero. */
function valueInCents(units: string, price: number): number {
  const [a, b] = [decimalOf(units), decimalOf(String(price))];
  const digits = a.digits * b.digits;
  const places = a.places + b.places - 2;
  if (places <= 0) return Number(digits * 10n ** BigInt(-places));
  const one = 10n ** BigInt(places);
  const half = digits < 0n ? -one / 2n : one / 2n;
  return Number((digits + half) / one);
}

/** A hundredth of a price, moved by its decimal point: 72.46 / 100 is 0.7245999999999999 in floating point. */
function hundredthOf(price: number): number {
  const { digits, places } = decimalOf(String(price));
  return Number(`${digits}e${-(places + 2)}`);
}

// --- Prices ---

async function fetchPrice(symbol: string): Promise<void> {
  try {
    // Without a caller's signal, since others may be waiting for it too; fetchChart gives up by itself.
    const { meta } = await fetchChart(symbol, '1d', new AbortController().signal);
    const currency = majorCurrency(meta.currency);
    const price = currency === meta.currency ? meta.price : hundredthOf(meta.price);
    savePrice(symbol, { name: meta.name, currency, price, at: Date.now() });
    failures.delete(symbol);
  } catch (error) {
    failures.set(symbol, { at: Date.now(), error });
    throw error;
  }
}

/** Fetches the symbol's price, unless the stored one is recent. Throws the last failure again within a minute of it. */
async function refreshPrice(symbol: string, signal: AbortSignal): Promise<void> {
  const now = Date.now();
  const stored = getPrice(symbol);
  if (stored && isRecent(stored.at, FRESH_MS, now)) return;
  const failure = failures.get(symbol);
  if (failure && isRecent(failure.at, RETRY_MS, now)) throw failure.error;
  let request = pending.get(symbol);
  if (!request) {
    request = fetchPrice(symbol).finally(() => pending.delete(symbol));
    pending.set(symbol, request);
  }
  await rejectOnStop(signal, request);
}

// --- Holdings ---

function checkUnits(units: string): void {
  if (!/^\d+(\.\d{1,8})?$/.test(units) || !/[1-9]/.test(units))
    throw new MoneyRefusal('How many you own has to be a number above zero with at most 8 decimals, like 1.5.');
}

function checkAccount(id: number): void {
  const account = listAccounts().find((a) => a.id === id);
  if (!account) throw new MoneyRefusal('That account is no longer there.');
  if (account.kind !== 'investment')
    throw new MoneyRefusal(`${account.name} is not an investment account. Choose one that is, or add one.`);
}

function checkCost(cents: number): void {
  if (isTooLarge(cents)) throw new MoneyRefusal('The cost can be at most 10 billion. Check it.');
}

/** Refuses a price in another currency, and units that are worth too much at this one. */
function checkPrice(symbol: string, units: string): void {
  const own = getCurrency();
  const { currency, price } = getPrice(symbol)!;
  if (!own) throw new MoneyRefusal('Choose the currency of your money first.');
  if (currency !== own)
    throw new MoneyRefusal(
      `${symbol} is priced in ${currency}, and your money is in ${own}. Choose a listing priced in ${own}.`,
    );
  if (isTooLarge(valueInCents(units, price)))
    throw new MoneyRefusal(
      `That is worth more than quail can keep, which is 10 billion ${own} for one holding. Check the amount.`,
    );
}

/** The symbol the text means, once its price is stored. */
const pricedSymbol = (text: string, signal: AbortSignal): Promise<string> =>
  withSymbol(text, signal, async (symbol) => {
    await refreshPrice(symbol, signal);
    return symbol;
  });

/** Refreshes the price of a symbol that a holding has already. When that fails, one stored earlier will do. */
async function refreshKnown(symbol: string, signal: AbortSignal): Promise<string> {
  await refreshPrice(symbol, signal).catch((error: unknown) => {
    if (!getPrice(symbol)) throw error;
  });
  return symbol;
}

/**
 * Why there is no price, for the page: yahoo.ts words its errors for the chat, whose model can search the web instead.
 * Any other error goes on as it is, and is none of the owner's. A failed request isn't made again for a minute.
 */
function forThePage(error: unknown): never {
  const why = whyNoPrice(error);
  throw why === undefined ? error : new MoneyRefusal(why, { cause: error });
}

function whyNoPrice(error: unknown): string | undefined {
  if (error instanceof SymbolNotFound)
    return `Yahoo Finance has nothing called "${plainLabel(error.text, FINANCE_MAX_NAME)}". Check the spelling, or type its ticker symbol, like AAPL.`;
  if (error instanceof YahooRefused)
    return 'Yahoo Finance would not give the price just now. Wait a minute, then save again.';
  if (error instanceof YahooUnreachable)
    return 'Quail could not reach Yahoo Finance for the price. Check your connection, wait a minute, then save again.';
  if (error instanceof YahooUnreadable)
    return 'Yahoo Finance sent an answer that Quail could not read. Wait a minute, then save again.';
  return undefined;
}

/**
 * Adds a holding, or changes the one with `id`. `symbol` can be a ticker or a name, and the holding returned has the
 * symbol it was taken for. Throws a sentence when it can't be saved, also when Yahoo can't be reached: its currency
 * can't be checked then, unless the holding had the symbol before and a price of it is stored.
 */
export async function addHolding(
  holding: Omit<Holding, 'id'> & { id?: number },
  signal: AbortSignal,
): Promise<Holding> {
  checkUnits(holding.units);
  checkCost(holding.costCents);
  checkAccount(holding.accountId);
  // Its own symbol isn't looked up again: CORN, found by a fund's name, would now be taken for the future.
  const isUnchanged = listHoldings().some((h) => h.id === holding.id && h.symbol === holding.symbol);
  const symbol = await (isUnchanged ? refreshKnown : pricedSymbol)(holding.symbol, signal).catch(forThePage);
  signal.throwIfAborted();
  checkPrice(symbol, holding.units);
  return inMoneyTransaction(() => {
    checkAccount(holding.accountId); // it may have gone in the meantime
    return saveHolding({ ...holding, symbol });
  });
}

type Valued = Portfolio['holdings'][number];

/**
 * The holding with its value, as far as a price in your currency is known. One worth too much counts as having none.
 */
function valued(holding: Holding, price: Price | undefined, now: number): Valued {
  const name = price?.name ?? holding.symbol;
  if (!price || price.currency !== getCurrency()) return { ...holding, name };
  const cents = valueInCents(holding.units, price.price);
  if (isTooLarge(cents)) return { ...holding, name };
  return {
    ...holding,
    name,
    price: price.price,
    cents,
    ...(!isRecent(price.at, FRESH_MS, now) && { stale: true }),
  };
}

/** Stores today's value of each account whose holdings all have a price from today, for the net worth line. */
function storeValues(holdings: Valued[], prices: Map<string, Price | undefined>): void {
  const today = localDay(Date.now());
  const isFromToday = (h: Valued) => {
    const at = prices.get(h.symbol)?.at;
    return h.cents !== undefined && !h.stale && at !== undefined && localDay(at) === today;
  };
  inMoneyTransaction(() => {
    for (const [accountId, own] of groupBy(holdings, (h) => h.accountId)) {
      const cents = sumOf(own.map((h) => h.cents ?? 0));
      if (own.every(isFromToday) && !isTooLarge(cents)) saveInvestmentValue(accountId, today, cents);
    }
  });
}

/**
 * Every holding with its value, and their sums; undefined when there are none. When Yahoo fails, the last price known
 * is used and marked `stale`. A holding without any has no `cents` and is in neither sum. Also stores today's values.
 * After `patience` ms it goes on with the prices it has, as when Yahoo fails; the requests go on, for the next call.
 */
export async function portfolio(signal: AbortSignal, patience?: number): Promise<Portfolio | undefined> {
  const now = Date.now();
  const symbols = new Set(listHoldings().map((h) => h.symbol));
  const refreshed = Promise.allSettled([...symbols].map((symbol) => refreshPrice(symbol, signal)));
  await (patience === undefined ? refreshed : within(patience, refreshed));
  signal.throwIfAborted();

  // Read again: a holding that went while Yahoo was asked has no value any more.
  const saved = listHoldings();
  if (saved.length === 0) return undefined;
  const prices = new Map(saved.map(({ symbol }) => [symbol, getPrice(symbol)]));
  const holdings = saved.map((h) => valued(h, prices.get(h.symbol), now));
  storeValues(holdings, prices);
  const counted = holdings.filter((h) => h.cents !== undefined);
  const times = counted.flatMap((h) => prices.get(h.symbol)?.at ?? []);
  return {
    cents: sumOf(counted.map((h) => h.cents ?? 0)),
    costCents: sumOf(counted.map((h) => h.costCents)),
    ...(times.length > 0 && { asOf: smallest(times) }),
    holdings,
  };
}
