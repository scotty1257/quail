import { FINANCE_MAX_NAME } from '../interaction/finance';
import { plainLabel } from '../interaction/plainline';
import { withSymbol } from '../tools/finance/symbols';
import { majorCurrency } from '../tools/finance/text';
import {
  fetchChart,
  fetchReturn,
  SymbolNotFound,
  YahooRefused,
  YahooUnreachable,
  YahooUnreadable,
} from '../tools/finance/yahoo';
import { rejectOnStop, within } from '../util/within';
import { isTooLarge } from './cells';
import { localDay } from './dates';
import { inMoneyTransaction } from './db';
import { smallest } from './extremes';
import { sumOf } from './figures';
import { checkedFund, followedValue } from './followed';
import { groupBy } from './group';
import {
  getCurrency,
  getPrice,
  getReturn,
  listAccounts,
  listHoldings,
  saveHolding,
  saveInvestmentValue,
  savePrice,
  saveReturn,
} from './records';
import { MoneyRefusal } from './refusal';
import type { Holding, Portfolio, TypedHolding } from './types';

/** What holdings are worth, at Yahoo Finance's prices. Yahoo is sent symbols, and nothing else of the records. */

/** How long a fetched price or return is used before Yahoo is asked again. */
const FRESH_MS = 15 * 60_000;
/** How long after a failure the same isn't asked for again. */
const RETRY_MS = 60_000;

/** The requests under way by the key of their feed, so that two for the same share one. */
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

// Neither fetch has a caller's signal, since others may be waiting for it too; yahoo.ts gives up by itself.

async function fetchPrice(symbol: string): Promise<void> {
  const { meta } = await fetchChart(symbol, '1d', new AbortController().signal);
  const currency = majorCurrency(meta.currency);
  const price = currency === meta.currency ? meta.price : hundredthOf(meta.price);
  savePrice(symbol, { name: meta.name, currency, price, at: Date.now() });
}

/** What a fund can follow: Yahoo's adjusted closes have the dividends of these. */
const FOLLOWED: ReadonlySet<string> = new Set(['stock', 'etf', 'fund']);

/** Fetches the return since the end of a day. Refuses one that can't be followed, so none of it is ever stored. */
async function fetchReturnSince(symbol: string, since: string): Promise<void> {
  const found = await fetchReturn(symbol, since, new AbortController().signal);
  if (!found)
    throw new MoneyRefusal(
      `Yahoo Finance has no price of ${symbol} from ${since} or shortly before. Choose a later balance, or another fund to follow.`,
    );
  const { meta, growth, until } = found;
  if (meta.asset === 'index')
    throw new MoneyRefusal(
      `${symbol} is an index, which leaves out dividends. Choose a fund or an ETF that tracks it, like FXAIX.`,
    );
  if (!FOLLOWED.has(meta.asset))
    throw new MoneyRefusal(`${symbol} is not a share, an ETF or a fund. Choose one of those to follow.`);
  saveReturn(symbol, since, { name: meta.name, currency: majorCurrency(meta.currency), growth, until, at: Date.now() });
}

/** What Yahoo is asked for the value of a holding, and what is stored of its answer. */
interface Feed {
  /** The same for two holdings that need the same. */
  key: string;
  stored: () => { at: number } | undefined;
  fetch: () => Promise<void>;
}

/** The return since its balance for a fund that follows the symbol, and the symbol's price for any other holding. */
function feedOf({ symbol, fund }: Pick<TypedHolding, 'symbol' | 'fund'>): Feed {
  if (!fund) return { key: symbol, stored: () => getPrice(symbol), fetch: () => fetchPrice(symbol) };
  const { on } = fund;
  return {
    key: `${symbol} since ${on}`,
    stored: () => getReturn(symbol, on),
    fetch: () => fetchReturnSince(symbol, on),
  };
}

async function fetchFeed({ key, fetch }: Feed): Promise<void> {
  try {
    await fetch();
    failures.delete(key);
  } catch (error) {
    failures.set(key, { at: Date.now(), error });
    throw error;
  }
}

/** Fetches a feed, unless what is stored is recent. Throws the last failure again within a minute of it. */
async function refresh(feed: Feed, signal: AbortSignal): Promise<void> {
  const now = Date.now();
  const stored = feed.stored();
  if (stored && isRecent(stored.at, FRESH_MS, now)) return;
  const failure = failures.get(feed.key);
  if (failure && isRecent(failure.at, RETRY_MS, now)) throw failure.error;
  let request = pending.get(feed.key);
  if (!request) {
    request = fetchFeed(feed).finally(() => pending.delete(feed.key));
    pending.set(feed.key, request);
  }
  await rejectOnStop(signal, request);
}

/** What a holding is worth by what is stored of its feed. */
interface Worth {
  name: string;
  currency: string;
  /** In whole units of the currency; a fund that follows another has none. */
  price?: number;
  cents: number;
  /** When its price or return was fetched, in ms. */
  at: number;
}

function worthOf(holding: TypedHolding): Worth | undefined {
  if (holding.fund) {
    const found = getReturn(holding.symbol, holding.fund.on);
    if (!found) return undefined;
    const { currency, at } = found;
    return { name: holding.fund.name, currency, cents: followedValue(holding.fund, found), at };
  }
  const found = getPrice(holding.symbol);
  return found && { ...found, cents: valueInCents(holding.units, found.price) };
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

/** Refuses a price in another currency, and a holding that is worth too much. */
function checkWorth(symbol: string, { currency, cents }: Worth): void {
  const own = getCurrency();
  if (!own) throw new MoneyRefusal('Choose the currency of your money first.');
  if (currency !== own)
    throw new MoneyRefusal(
      `${symbol} is priced in ${currency}, and your money is in ${own}. Choose a listing priced in ${own}.`,
    );
  if (isTooLarge(cents))
    throw new MoneyRefusal(
      `That is worth more than quail can keep, which is 10 billion ${own} for one holding. Check the amount.`,
    );
}

/** The symbol that the holding's text means, once its feed is stored. */
const foundSymbol = ({ symbol: text, fund }: TypedHolding, signal: AbortSignal): Promise<string> =>
  withSymbol(text, signal, async (symbol) => {
    await refresh(feedOf({ symbol, fund }), signal);
    return symbol;
  });

/** Refreshes the feed of a holding that has its symbol already. When that fails, one stored earlier will do. */
async function knownSymbol(holding: TypedHolding, signal: AbortSignal): Promise<string> {
  const feed = feedOf(holding);
  await refresh(feed, signal).catch((error: unknown) => {
    if (!feed.stored()) throw error;
  });
  return holding.symbol;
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

/** The holding as typed, with what can be refused before Yahoo is asked. */
function checked(typed: TypedHolding): TypedHolding {
  if (!typed.fund) checkUnits(typed.units);
  const holding = typed.fund ? { ...typed, fund: checkedFund(typed.fund) } : typed;
  checkCost(holding.costCents);
  checkAccount(holding.accountId);
  return holding;
}

/**
 * Adds a holding, or changes the one with `id`. `symbol` can be a ticker or a name, and the holding returned has the
 * symbol it was taken for. Throws a sentence when it can't be saved, also when Yahoo can't be reached: its currency
 * can't be checked then, unless the holding had the symbol before and a price of it is stored; for a fund, a return
 * since the day of its balance.
 */
export async function addHolding(typed: TypedHolding, signal: AbortSignal): Promise<Holding> {
  const holding = checked(typed);
  // Its own symbol isn't looked up again: CORN, found by a fund's name, would now be taken for the future.
  const isUnchanged = listHoldings().some((h) => h.id === holding.id && h.symbol === holding.symbol);
  const symbol = await (isUnchanged ? knownSymbol : foundSymbol)(holding, signal).catch(forThePage);
  signal.throwIfAborted();
  const found = { ...holding, symbol };
  checkWorth(symbol, worthOf(found)!);
  return inMoneyTransaction(() => {
    checkAccount(holding.accountId); // it may have gone in the meantime
    return saveHolding(found);
  });
}

type Valued = Portfolio['holdings'][number];

/** The holding with its value, as far as one in your currency is known. One worth too much counts as having none. */
function valued(holding: Holding, worth: Worth | undefined, now: number): Valued {
  const name = holding.fund?.name ?? worth?.name ?? holding.symbol;
  if (!worth || worth.currency !== getCurrency() || isTooLarge(worth.cents)) return { ...holding, name };
  const { price, cents, at } = worth;
  return {
    ...holding,
    name,
    ...(price !== undefined && { price }),
    cents,
    ...(!isRecent(at, FRESH_MS, now) && { stale: true }),
  };
}

/** Stores today's value of each account whose holdings all have a price from today, for the net worth line. */
function storeValues(holdings: Valued[], worths: Map<number, Worth | undefined>): void {
  const today = localDay(Date.now());
  const isFromToday = (h: Valued) => {
    const at = worths.get(h.id)?.at;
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
  const refreshed = Promise.allSettled(listHoldings().map((h) => refresh(feedOf(h), signal)));
  await (patience === undefined ? refreshed : within(patience, refreshed));
  signal.throwIfAborted();

  // Read again: a holding that went while Yahoo was asked has no value any more.
  const saved = listHoldings();
  if (saved.length === 0) return undefined;
  const worths = new Map(saved.map((h) => [h.id, worthOf(h)]));
  const holdings = saved.map((h) => valued(h, worths.get(h.id), now));
  storeValues(holdings, worths);
  const counted = holdings.filter((h) => h.cents !== undefined);
  const times = counted.flatMap((h) => worths.get(h.id)?.at ?? []);
  return {
    cents: sumOf(counted.map((h) => h.cents ?? 0)),
    costCents: sumOf(counted.map((h) => h.costCents)),
    ...(times.length > 0 && { asOf: smallest(times) }),
    holdings,
  };
}
