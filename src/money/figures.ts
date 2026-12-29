import { addDays, addMonths, dayIn, dayNumber, dayOf, dayOfMonth, daysIn, monthOf } from './dates';
import { groupBy } from './group';
import { type Bill, findBills } from './recurring';
import type { Account, Budget, Portfolio, Transaction } from './types';

/** `before` is the month before, up to the same day; absent when nothing was known by then. */
export interface Compared {
  now: number;
  before?: number;
}

/** What the Overview tab shows. Amounts are cents; a figure that can't be worked out is absent. */
export interface Overview {
  month: string;
  currency: string;
  /** One point a day up to today, from the first day every account is known. Empty when one isn't known at all. */
  netWorth: { on: string; cents: number }[];
  in: Compared;
  /** Net of refunds, so a large one can take it below zero. */
  out: Compared;
  left: Compared;
  /** The share of money in that was left over; absent without income. */
  rate?: Compared;
  /** 12, oldest first. */
  months: { month: string; in: number; out: number }[];
  /** Running totals of `out` by day, up to today. */
  pace: { now: number[]; before: number[] };
  /** Largest first, net of refunds; none that comes to zero or less. */
  categories: { category: string; cents: number }[];
  budgets: { category: string; limit: number; spent: number }[];
  upcoming: Bill[];
  days: { on: string; cents: number }[];
  /** The ten paid most. */
  merchants: { merchant: string; cents: number }[];
  unusual: { category: string; cents: number; usual: number }[];
  /** `balance` is today's, worked out; `on` is still the day it was last known. */
  accounts: Account[];
  uncategorised: number;
  investments?: Portfolio;
}

/** Everything the figures are worked out from. */
export interface MoneyData {
  currency: string;
  /** Their own `balance` isn't used: `balances` has them all. */
  accounts: Account[];
  balances: { accountId: number; cents: number; on: string }[];
  transactions: Transaction[];
  budgets: Budget[];
  /** Absent when there are no holdings. */
  investments?: Portfolio;
  /** What all holdings together were worth on the days it was stored. */
  investmentValues?: { on: string; cents: number }[];
}

type DayValue = { on: string; cents: number };

const UNCATEGORISED = 'Uncategorised';
const MONTHS_SHOWN = 12;
const MERCHANTS_SHOWN = 10;
const UNUSUAL_SHOWN = 6;
const USUAL_MONTHS = 3;
const UPCOMING_DAYS = 30;

const sumOf = (values: number[]): number => values.reduce((sum, value) => sum + value, 0);
const byDay = (a: DayValue, b: DayValue): number => (a.on < b.on ? -1 : a.on > b.on ? 1 : 0);

// --- Money in and out ---

const isMoneyIn = (t: Transaction): boolean => t.category === 'Income' || (t.category === undefined && t.cents > 0);

const totalIn = (moves: Transaction[]): number => sumOf(moves.filter(isMoneyIn).map((t) => t.cents));
/** Refunds lower it. Subtracted from 0 rather than negated: that never gives -0. */
const totalOut = (moves: Transaction[]): number => 0 - sumOf(moves.filter((t) => !isMoneyIn(t)).map((t) => t.cents));

/** What went out for each category, merchant or day, net of refunds and so below zero after a large one. */
function outBy(moves: Transaction[], keyOf: (t: Transaction) => string): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of moves) if (!isMoneyIn(t)) out.set(keyOf(t), (out.get(keyOf(t)) ?? 0) - t.cents);
  return out;
}

const categoryOf = (t: Transaction): string => t.category ?? UNCATEGORISED;
/** Spending is never shown below zero. */
const spentOn = (out: Map<string, number>, key: string): number => Math.max(0, out.get(key) ?? 0);

/** What was spent, largest first, without what comes to zero or less. */
const ranked = (out: Map<string, number>): [key: string, cents: number][] =>
  [...out].filter(([, cents]) => cents > 0).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));

// --- Periods ---

/** The first `days` days of a month. */
interface Period {
  month: string;
  days: number;
  /** The month is over, so all of it counts. */
  isOver: boolean;
}

/** How much of a month has passed: all of it, up to today, or none. */
function elapsed(month: string, today: string): Period {
  const current = monthOf(today);
  if (month < current) return { month, days: daysIn(month), isOver: true };
  return { month, days: month === current ? dayOfMonth(today) : 0, isOver: false };
}

/** The part of an earlier month that `period` is compared with: whole with whole, else the same days. */
function sameDays({ days, isOver }: Period, earlier: string): Period {
  const length = daysIn(earlier);
  return { month: earlier, days: isOver ? length : Math.min(days, length), isOver };
}

/** The month's running total of `out`, day by day. */
function runningOut(moves: Transaction[], { month, days }: Period): number[] {
  const out = outBy(moves, (t) => t.on);
  let total = 0;
  return Array.from({ length: days }, (_, i) => {
    total += out.get(dayIn(month, i + 1)) ?? 0;
    return total;
  });
}

function unusualOf(now: Transaction[], usual: Transaction[][]): Overview['unusual'] {
  const outNow = outBy(now, categoryOf);
  const outUsual = usual.map((moves) => outBy(moves, categoryOf));
  const categories = new Set([outNow, ...outUsual].flatMap((out) => [...out.keys()]));
  const distance = (u: { cents: number; usual: number }) => Math.abs(u.cents - u.usual);
  return [...categories]
    .map((category) => ({
      category,
      cents: spentOn(outNow, category),
      usual: Math.round(sumOf(outUsual.map((out) => spentOn(out, category))) / outUsual.length),
    }))
    .filter((u) => distance(u) > 0)
    .sort((a, b) => distance(b) - distance(a) || (a.category < b.category ? -1 : 1))
    .slice(0, UNUSUAL_SHOWN);
}

// --- Balances ---

/**
 * What the account held at the end of a day, from its nearest known balance and the transactions between; undefined when
 * that day comes before all that is known of it. This goes through every transaction: for a run of days, use dailyBalances.
 */
export function balanceOn(accountId: number, data: MoneyData, on: string): number | undefined {
  const balances = data.balances.filter((b) => b.accountId === accountId).sort(byDay);
  const moves = data.transactions.filter((t) => t.accountId === accountId);
  const between = (after: string, upTo: string) =>
    sumOf(moves.filter((t) => t.on > after && t.on <= upTo).map((t) => t.cents));

  const latest = balances.findLast((b) => b.on <= on);
  if (latest) return latest.cents + between(latest.on, on);
  const next = balances[0];
  if (!next || !moves.some((t) => t.on <= on)) return undefined;
  return next.cents - between(on, next.on);
}

/** Values for each day from the `start`th on, as dayNumber counts them. */
interface Daily {
  start: number;
  cents: number[];
}

const valueOn = ({ start, cents }: Daily, day: number): number => cents[day - start];

/** What balanceOn gives for each day up to `today`, in one pass; undefined when the account isn't known by then. */
function dailyBalances(balances: DayValue[], moves: DayValue[], today: string): Daily | undefined {
  if (balances.length === 0) return undefined;
  const movedOn = new Map<number, number>();
  for (const t of moves) {
    const day = dayNumber(t.on);
    movedOn.set(day, (movedOn.get(day) ?? 0) + t.cents);
  }
  const knownOn = new Map(balances.map((b) => [dayNumber(b.on), b.cents]));
  const firstKnown = Math.min(...knownOn.keys());
  let start = firstKnown;
  for (const day of movedOn.keys()) start = Math.min(start, day);

  // Run back from the first known balance to the first day, then forward from there.
  let balance = knownOn.get(firstKnown) ?? 0;
  for (const [day, cents] of movedOn) if (day > start && day <= firstKnown) balance -= cents;
  const cents = [balance];
  for (let day = start + 1; day <= dayNumber(today); day++) {
    balance = knownOn.get(day) ?? balance + (movedOn.get(day) ?? 0);
    cents.push(balance);
  }
  return { start, cents };
}

/** The latest value on or before each day up to `end`; undefined without one. */
function carriedForward(values: DayValue[], end: number): Daily | undefined {
  if (values.length === 0) return undefined;
  const storedOn = new Map(values.map((v) => [dayNumber(v.on), v.cents]));
  const start = Math.min(...storedOn.keys());
  let value = 0;
  const cents: number[] = [];
  for (let day = start; day <= end; day++) {
    value = storedOn.get(day) ?? value;
    cents.push(value);
  }
  return { start, cents };
}

/** The sum of all of them by day, from the first day each has a value, up to `end`. */
function addUp(parts: Daily[], end: number): Daily {
  const start = Math.max(...parts.map((part) => part.start));
  const cents = Array.from({ length: Math.max(0, end - start + 1) }, (_, i) =>
    sumOf(parts.map((part) => valueOn(part, start + i))),
  );
  return { start, cents };
}

/** Today's value of each account with holdings, and undefined for one with a holding that has no price. */
function holdingValues(investments: Portfolio | undefined): Map<number, number | undefined> {
  const values = new Map<number, number | undefined>();
  for (const { accountId, cents } of investments?.holdings ?? []) {
    const soFar = values.has(accountId) ? values.get(accountId) : 0;
    values.set(accountId, soFar === undefined || cents === undefined ? undefined : soFar + cents);
  }
  return values;
}

/**
 * What the accounts with holdings are worth together by day: their typed balances until a value was first stored, then
 * the stored values, and today's prices today. Without a price for each holding it ends on the last stored day.
 */
function dailyInvestments(
  typed: (Daily | undefined)[],
  stored: DayValue[],
  priced: number | undefined,
  today: number,
): Daily | undefined {
  const lastStored = stored.length > 0 ? Math.max(...stored.map((v) => dayNumber(v.on))) : today - 1;
  const end = priced === undefined ? lastStored : today;
  const known = priced === undefined ? stored : [...stored, { on: dayOf(today), cents: priced }];
  const values = carriedForward(known, end);
  const firstValue = values?.start ?? end + 1;
  const isTyped = typed.every((daily) => daily !== undefined);
  const before = isTyped ? addUp(typed, firstValue - 1) : { start: firstValue, cents: [] };
  if (before.cents.length === 0) return values;
  return { start: before.start, cents: [...before.cents, ...(values?.cents ?? [])] };
}

/** Net worth by day, and each account with its balance today. `transactions` are those up to today. */
function worthOf(data: MoneyData, transactions: Transaction[], today: string): Pick<Overview, 'netWorth' | 'accounts'> {
  const daily = new Map(
    data.accounts.map(({ id }) => {
      const balances = data.balances.filter((b) => b.accountId === id && b.on <= today).sort(byDay);
      const moves = transactions.filter((t) => t.accountId === id);
      return [id, { lastKnown: balances.at(-1)?.on, balances: dailyBalances(balances, moves, today) }];
    }),
  );
  const todayNumber = dayNumber(today);
  const held = holdingValues(data.investments);

  const balanceToday = (id: number): DayValue | undefined => {
    if (held.has(id)) {
      const cents = held.get(id);
      return cents === undefined ? undefined : { cents, on: today };
    }
    const { lastKnown, balances } = daily.get(id) ?? {};
    return lastKnown && balances ? { cents: valueOn(balances, todayNumber), on: lastKnown } : undefined;
  };
  const accounts = data.accounts.map(({ balance: _, ...account }) => {
    const balance = balanceToday(account.id);
    return { ...account, ...(balance && { balance }) };
  });

  const ordinary = data.accounts.filter(({ id }) => !held.has(id)).map(({ id }) => daily.get(id)?.balances);
  const parts = [...ordinary];
  if (data.investments && held.size > 0) {
    const typed = [...held.keys()].map((id) => daily.get(id)?.balances);
    const stored = (data.investmentValues ?? []).filter((v) => v.on <= today);
    const isPriced = [...held.values()].every((cents) => cents !== undefined);
    parts.push(dailyInvestments(typed, stored, isPriced ? data.investments.cents : undefined, todayNumber));
  }
  // A sum without one of the accounts would be wrong, so there is none.
  if (parts.length === 0 || !parts.every((part) => part !== undefined)) return { netWorth: [], accounts };
  const end = Math.min(...parts.map((part) => part.start + part.cents.length - 1));
  const { start, cents } = addUp(parts, end);
  return { netWorth: cents.map((value, i) => ({ on: dayOf(start + i), cents: value })), accounts };
}

// --- The overview ---

/** Every figure of the Overview tab for `month`. Nothing dated after `today` counts. */
export function overviewOf(data: MoneyData, month: string, today: string): Overview {
  const past = data.transactions.filter((t) => t.on <= today);
  const byMonth = groupBy(
    past.filter((t) => t.transferId === undefined),
    (t) => monthOf(t.on),
  );
  const movesIn = ({ month, days }: Period): Transaction[] =>
    (byMonth.get(month) ?? []).filter((t) => dayOfMonth(t.on) <= days);
  /** Whether anything had happened by the end of a day: without that, a zero would only mean that nothing is known. */
  const isKnownBy = (on: string) => past.some((t) => t.on <= on);

  const period = elapsed(month, today);
  const previous = addMonths(month, -1);
  const comparedTo = sameDays(period, previous);
  const now = movesIn(period);
  const before = period.days > 0 && isKnownBy(dayIn(previous, comparedTo.days)) ? movesIn(comparedTo) : undefined;
  const compare = (figure: (moves: Transaction[]) => number): Compared => ({
    now: figure(now),
    ...(before && { before: figure(before) }),
  });
  const leftOver = (moves: Transaction[]) => totalIn(moves) - totalOut(moves);
  const rateOf = (moves: Transaction[]) => (totalIn(moves) > 0 ? leftOver(moves) / totalIn(moves) : undefined);
  const rate = rateOf(now);
  const rateBefore = before && rateOf(before);

  const firstUsual = addMonths(month, -USUAL_MONTHS);
  const usualMonths = Array.from({ length: USUAL_MONTHS }, (_, i) => addMonths(firstUsual, i));
  const hasUsual = period.days > 0 && isKnownBy(dayIn(firstUsual, 31));

  const outByCategory = outBy(now, categoryOf);
  const outByDay = outBy(now, (t) => t.on);
  const lastUpcoming = addDays(today, UPCOMING_DAYS);

  return {
    month,
    currency: data.currency,
    in: compare(totalIn),
    out: compare(totalOut),
    left: compare(leftOver),
    ...(rate !== undefined && { rate: { now: rate, ...(rateBefore !== undefined && { before: rateBefore }) } }),
    months: Array.from({ length: MONTHS_SHOWN }, (_, i) => {
      const shown = addMonths(month, i + 1 - MONTHS_SHOWN);
      const moves = byMonth.get(shown) ?? [];
      return { month: shown, in: totalIn(moves), out: totalOut(moves) };
    }),
    pace: {
      now: runningOut(now, period),
      before: runningOut(byMonth.get(previous) ?? [], elapsed(previous, today)),
    },
    categories: ranked(outByCategory).map(([category, cents]) => ({ category, cents })),
    budgets: data.budgets.map(({ category, cents }) => ({
      category,
      limit: cents,
      spent: spentOn(outByCategory, category),
    })),
    upcoming: findBills(past, today).filter((bill) => bill.on <= lastUpcoming),
    days: Array.from({ length: period.days }, (_, i) => {
      const on = dayIn(month, i + 1);
      return { on, cents: spentOn(outByDay, on) };
    }),
    merchants: ranked(outBy(now, (t) => t.merchant))
      .slice(0, MERCHANTS_SHOWN)
      .map(([merchant, cents]) => ({ merchant, cents })),
    unusual: hasUsual
      ? unusualOf(
          now,
          usualMonths.map((earlier) => movesIn(sameDays(period, earlier))),
        )
      : [],
    ...worthOf(data, past, today),
    uncategorised: now.filter((t) => t.category === undefined).length,
    ...(data.investments && { investments: data.investments }),
  };
}
