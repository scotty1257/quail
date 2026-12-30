import { addDays, addMonths, byDay, dayIn, dayNumber, dayOf, dayOfMonth, daysIn, monthOf } from './dates';
import { largest, smallest } from './extremes';
import { groupBy } from './group';
import { type Bill, findBills } from './recurring';
import { type Account, type Budget, isOwed, type Portfolio, type Transaction } from './types';

/** `before` is the month before, up to the same day; absent when nothing was known by then. */
export interface Compared {
  now: number;
  before?: number;
}

/** What the Overview tab shows. Amounts are cents; a figure that can't be worked out is absent. */
export interface Overview {
  month: string;
  currency: string;
  /**
   * The day of the oldest transaction up to today: before it a zero only means that nothing is known. Absent without
   * one.
   */
  knownFrom?: string;
  /**
   * A point for each day up to today on which every account is known; the days between two points may be missing. What
   * is older than ten years has one a month. An account that began with holdings isn't in the points before `joined`.
   */
  netWorth: { on: string; cents: number }[];
  /** When accounts began to count by their holdings, oldest first. */
  joined: Joined[];
  in: Compared;
  /** Net of refunds, so a large one can take it below zero. */
  out: Compared;
  left: Compared;
  /** The share of money in that was left over; absent without income. */
  rate?: Compared;
  /** 12, oldest first. */
  months: { month: string; in: number; out: number }[];
  /** Running totals of `out` by day, up to today. `before` is empty when `out.before` is absent. */
  pace: { now: number[]; before: number[] };
  /** Largest first, net of refunds; none that comes to zero or less. */
  categories: { category: string; cents: number }[];
  budgets: { category: string; limit: number; spent: number }[];
  upcoming: Bill[];
  days: { on: string; cents: number }[];
  /** The ten paid most. */
  merchants: { merchant: string; cents: number }[];
  unusual: { category: string; cents: number; usual: number }[];
  /**
   * `balance` is today's, worked out; `on` is still the day it was last known. `moves` is how many moves to or from it
   * would count as money in or out of your other accounts if it were removed; absent when none would.
   */
  accounts: (Account & { moves?: number })[];
  uncategorised: number;
  investments?: Portfolio;
}

/**
 * The first day an account's holdings have a value. It is a part of the change in net worth like any other, since quail
 * can't tell a holding that is new to it from one paid for with money it knows of. It is told beside the change.
 */
export interface Joined {
  accountId: number;
  on: string;
  /** By how much that alone changed net worth. */
  cents: number;
  /** The account counted by its balance until then, and `cents` is the step from that to its holdings. */
  hadBalance?: true;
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
  /**
   * What each account's holdings were worth on the days it was stored, and null on a day they were gone. They count
   * when the holdings are gone too.
   */
  investmentValues?: { accountId: number; on: string; cents: number | null }[];
}

type DayValue = { on: string; cents: number };

/** What transactions without a category are counted under. */
export const UNCATEGORISED = 'Uncategorised';
const MONTHS_SHOWN = 12;
const MERCHANTS_SHOWN = 10;
const UNUSUAL_SHOWN = 6;
const USUAL_MONTHS = 3;
/** How many days ahead `upcoming` looks. */
export const UPCOMING_DAYS = 30;

export const sumOf = (values: number[]): number => values.reduce((sum, value) => sum + value, 0);

// --- Money in and out ---

/** What a transaction counts as: money in, money out (a refund lowers that), or neither. */
export type CountsAs = 'in' | 'out' | 'neither';

/**
 * Says what any transaction counts as. All that adds transactions up asks here. A move between your own accounts is
 * neither. Money in without a category is income on an account you own. On one you owe on it is neither, since it can
 * be a payment from an account quail doesn't know, or a refund, which lowers spending once it has its shop's category.
 */
export function countingIn(
  accounts: readonly Pick<Account, 'id' | 'kind'>[],
): (t: Omit<Transaction, 'transferId'> & { transferId?: number }) => CountsAs {
  const owedIds = new Set(accounts.filter(({ kind }) => isOwed(kind)).map(({ id }) => id));
  return ({ transferId, category, cents, accountId }) => {
    if (transferId !== undefined) return 'neither';
    if (category !== undefined) return category === 'Income' ? 'in' : 'out';
    if (cents <= 0) return 'out';
    return owedIds.has(accountId) ? 'neither' : 'in';
  };
}

/** A transaction that counts. */
type Move = Transaction & { countsAs: 'in' | 'out' };

function movesOf(transactions: Transaction[], accounts: readonly Account[]): Move[] {
  const countsAs = countingIn(accounts);
  return transactions.flatMap((t) => {
    const way = countsAs(t);
    return way === 'neither' ? [] : [{ ...t, countsAs: way }];
  });
}

const isMoneyIn = (t: Move): boolean => t.countsAs === 'in';

const totalIn = (moves: Move[]): number => sumOf(moves.filter(isMoneyIn).map((t) => t.cents));
/** Refunds lower it. Subtracted from 0 rather than negated: that never gives -0. */
const totalOut = (moves: Move[]): number => 0 - sumOf(moves.filter((t) => !isMoneyIn(t)).map((t) => t.cents));

/** What went out for each category, merchant or day, net of refunds and so below zero after a large one. */
function outBy(moves: Move[], keyOf: (t: Transaction) => string): Map<string, number> {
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
function runningOut(moves: Move[], { month, days }: Period): number[] {
  const out = outBy(moves, (t) => t.on);
  let total = 0;
  return Array.from({ length: days }, (_, i) => {
    total += out.get(dayIn(month, i + 1)) ?? 0;
    return total;
  });
}

/** What a category took on average in the months whose outBy is `usual`. */
const averageOn = (usual: Map<string, number>[], category: string): number =>
  Math.round(sumOf(usual.map((out) => spentOn(out, category))) / usual.length);

function unusualOf(now: Move[], usual: Move[][]): Overview['unusual'] {
  const outNow = outBy(now, categoryOf);
  const outUsual = usual.map((moves) => outBy(moves, categoryOf));
  const categories = new Set([outNow, ...outUsual].flatMap((out) => [...out.keys()]));
  const distance = (u: { cents: number; usual: number }) => Math.abs(u.cents - u.usual);
  return [...categories]
    .map((category) => ({
      category,
      cents: spentOn(outNow, category),
      usual: averageOn(outUsual, category),
    }))
    .filter((u) => distance(u) > 0)
    .sort((a, b) => distance(b) - distance(a) || (a.category < b.category ? -1 : 1))
    .slice(0, UNUSUAL_SHOWN);
}

// --- Balances ---

/**
 * What the account held at the end of a day, from its nearest known balance and the transactions between; undefined
 * when that day comes before all that is known of it. It knows typed balances and transactions, not holdings, so for an
 * account with investments it can differ from the Overview. It goes through every transaction: for a run of days, use
 * dailyBalances.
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

/** An account's value for each day from the `start`th on, as dayNumber counts them; undefined where it isn't known. */
interface Daily {
  start: number;
  cents: (number | undefined)[];
}

/** Also undefined before the first day, whose index is below 0. */
const valueOn = (daily: Daily | undefined, day: number): number | undefined => daily?.cents[day - daily.start];

/**
 * What balanceOn gives for each day up to `today`, in one pass; undefined without a balance. It runs back no further
 * than the `earliest` day.
 */
function dailyBalances(
  balances: DayValue[],
  moves: DayValue[],
  today: number,
  earliest = Number.NEGATIVE_INFINITY,
): Daily | undefined {
  if (balances.length === 0) return undefined;
  const movedOn = new Map<number, number>();
  for (const t of moves) {
    const day = dayNumber(t.on);
    movedOn.set(day, (movedOn.get(day) ?? 0) + t.cents);
  }
  const knownOn = new Map(balances.map((b) => [dayNumber(b.on), b.cents]));
  const firstKnown = smallest(knownOn.keys());
  let start = firstKnown;
  for (const day of movedOn.keys()) start = Math.min(start, day);
  start = Math.max(start, earliest);

  // Run back from the first known balance to the first day, then forward from there.
  let balance = knownOn.get(firstKnown) ?? 0;
  for (const [day, cents] of movedOn) if (day > start && day <= firstKnown) balance -= cents;
  const cents = [balance];
  for (let day = start + 1; day <= today; day++) {
    balance = knownOn.get(day) ?? balance + (movedOn.get(day) ?? 0);
    cents.push(balance);
  }
  return { start, cents };
}

/** What is known of one account up to today. */
interface AccountFacts {
  /** Typed or from a statement. */
  balances: DayValue[];
  moves: DayValue[];
  /** What its holdings were worth on the days it was stored, oldest first; null: they were gone. */
  stored: { on: string; cents: number | null }[];
  /** Today's holdings, when it has any; `cents` is absent when one of them has no price. */
  held?: { cents?: number };
}

/** The days an account had holdings, from the first stored value to the day they were gone, if that was noted. */
interface Run {
  first: number;
  last: number;
  end?: number;
}

function runsOf(stored: AccountFacts['stored']): Run[] {
  const runs: Run[] = [];
  for (const { on, cents } of stored) {
    const day = dayNumber(on);
    const run = runs.at(-1);
    const isOpen = run !== undefined && run.end === undefined;
    if (cents === null) {
      if (isOpen) run.end = day;
    } else if (isOpen) run.last = day;
    else runs.push({ first: day, last: day });
  }
  return runs;
}

/** When an account counts by its balances, as one without holdings does: from a day up to, not including, another. */
interface Stretch {
  from: number;
  until: number;
}

/** The stretches before, between and after the runs. Today's holdings are the last run's, or begin one today. */
function stretchesOf(runs: Run[], isHeld: boolean, today: number): Stretch[] {
  const starts = runs.map((run) => run.first);
  if (isHeld && (runs.length === 0 || runs.at(-1)?.end !== undefined)) starts.push(today);
  const until = (i: number) => starts[i] ?? Number.POSITIVE_INFINITY;
  const after = runs.flatMap((run, i) => {
    // Without an end mark, holdings that are gone went at some time after the last stored value.
    const from = run.end ?? (isHeld ? undefined : run.last + 1);
    return from === undefined ? [] : [{ from, until: until(i + 1) }];
  });
  return [{ from: Number.NEGATIVE_INFINITY, until: until(0) }, ...after];
}

/**
 * One account's value by day: the latest stored value while it has holdings, and its balances before, between and after
 * that. A balance isn't run back across the time with holdings: buying shares needn't be a transaction.
 */
function dailyValues({ balances, moves, stored, held }: AccountFacts, today: number): Daily | undefined {
  const runs = runsOf(stored);
  if (runs.length === 0 && !held) return dailyBalances(balances, moves, today);

  const ordinary = stretchesOf(runs, held !== undefined, today).map(({ from, until }) => {
    // One of the day the holdings came still tells what the account had before them.
    const own = balances.filter((b) => dayNumber(b.on) >= from && dayNumber(b.on) <= until);
    return { from, until, daily: dailyBalances(own, moves, today, from) };
  });
  const firstHeld = runs[0]?.first ?? today;
  const start = Math.min(ordinary[0]?.daily?.start ?? firstHeld, firstHeld);
  const cents: Daily['cents'] = Array.from({ length: today - start + 1 });

  const storedOn = new Map(stored.map((v) => [dayNumber(v.on), v.cents ?? undefined]));
  // With a holding that has no price, nothing is known after the last stored day. An end mark stops the value itself.
  const lastRun = runs.at(-1);
  const isUnpriced = held !== undefined && held.cents === undefined;
  const lastHeld = isUnpriced && lastRun && lastRun.end === undefined ? lastRun.last : today;
  let latest: number | undefined;
  for (let day = firstHeld; day <= lastHeld; day++) {
    if (storedOn.has(day)) latest = storedOn.get(day);
    cents[day - start] = latest;
  }
  for (const { from, until, daily } of ordinary)
    for (let day = Math.max(from, start); day < until && day <= today; day++) cents[day - start] = valueOn(daily, day);
  if (held?.cents !== undefined) cents[today - start] = held.cents;
  return { start, cents };
}

/** Today's holdings of each account that has any. */
function holdingsByAccount(investments: Portfolio | undefined): Map<number, { cents?: number }> {
  const byAccount = groupBy(investments?.holdings ?? [], (h) => h.accountId);
  return new Map(
    [...byAccount].map(([accountId, holdings]) => {
      const values = holdings.map((h) => h.cents);
      return [accountId, values.every((cents) => cents !== undefined) ? { cents: sumOf(values) } : {}];
    }),
  );
}

/** How far back a line by day has every day. */
const DAILY_MONTHS = 120;

/**
 * Points by day, oldest first, with only the last one of each month that began more than ten years ago, and the very
 * first: one for each day since 1970 would not fit a reply. A chart as wide as that shows no single days.
 */
function thinned<T extends { on: string }>(points: T[], today: string): T[] {
  const firstDaily = addMonths(monthOf(today), -DAILY_MONTHS);
  return points.filter(({ on }, i) => {
    const next = points[i + 1];
    return i === 0 || !next || monthOf(on) >= firstDaily || monthOf(next.on) !== monthOf(on);
  });
}

/** How many moves of each account would count on the other side without it: removing it leaves that side alone. */
function movesLeftBy(accounts: Account[], transactions: Transaction[]): Map<number, number> {
  const countsAs = countingIn(accounts);
  const accountOf = new Map(transactions.map((t) => [t.id, t.accountId]));
  const left = new Map<number, number>();
  for (const { transferId, ...t } of transactions) {
    const other = transferId === undefined ? undefined : accountOf.get(transferId);
    if (other !== undefined && countsAs(t) !== 'neither') left.set(other, (left.get(other) ?? 0) + 1);
  }
  return left;
}

/**
 * From which day an account counts in net worth, and what its first holdings changed there. One without holdings has to
 * be known on every day, and so has one that counted by its balance before it had them. Any other begins with them.
 */
function startOf(
  accountId: number,
  { stored, held }: Pick<AccountFacts, 'stored' | 'held'>,
  daily: Daily | undefined,
  today: number,
): { countsFrom?: number; joined?: Joined } {
  const first = stored.find((v) => v.cents !== null);
  if (!first && !held) return {};
  const day = first ? dayNumber(first.on) : today;
  const [before, cents] = [valueOn(daily, day - 1), valueOn(daily, day)];
  const on = dayOf(day);
  if (before === undefined)
    return { countsFrom: day, ...(cents !== undefined && { joined: { accountId, on, cents } }) };
  if (cents === undefined || cents === before) return {};
  return { joined: { accountId, on, cents: cents - before, hadBalance: true } };
}

/** Net worth by day, and each account with its balance today. `transactions` are those up to today. */
function worthOf(
  data: MoneyData,
  transactions: Transaction[],
  today: string,
): Pick<Overview, 'netWorth' | 'joined' | 'accounts'> {
  const todayNumber = dayNumber(today);
  const heldBy = holdingsByAccount(data.investments);
  const balancesOf = groupBy(data.balances.filter((b) => b.on <= today).sort(byDay), (b) => b.accountId);
  const storedOf = groupBy((data.investmentValues ?? []).filter((v) => v.on <= today).sort(byDay), (v) => v.accountId);
  const byAccount = groupBy(transactions, (t) => t.accountId);
  const movesLeft = movesLeftBy(data.accounts, data.transactions);

  const worked = data.accounts.map(({ balance: _, ...account }) => {
    const held = heldBy.get(account.id);
    const balances = balancesOf.get(account.id) ?? [];
    const stored = storedOf.get(account.id) ?? [];
    const daily = dailyValues({ balances, moves: byAccount.get(account.id) ?? [], stored, held }, todayNumber);
    // A value stored earlier today doesn't stand in for a price that is missing now.
    const cents = held ? held.cents : valueOn(daily, todayNumber);
    const isFromHoldings = held !== undefined || stored.some((v) => v.on === today && v.cents !== null);
    const on = isFromHoldings ? today : balances.at(-1)?.on;
    const moves = movesLeft.get(account.id);
    return {
      daily,
      ...startOf(account.id, { stored, held }, daily, todayNumber),
      account: { ...account, ...(cents !== undefined && on && { balance: { cents, on } }), ...(moves && { moves }) },
    };
  });

  const netWorth: Overview['netWorth'] = [];
  const always = worked.filter(({ countsFrom }) => countsFrom === undefined);
  const start = always.length
    ? largest(always.map(({ daily }) => daily?.start ?? Number.POSITIVE_INFINITY))
    : smallest(worked.map(({ countsFrom }) => countsFrom ?? todayNumber));
  for (let day = start; worked.length > 0 && day <= todayNumber; day++) {
    const values = worked
      .filter(({ countsFrom }) => countsFrom === undefined || day >= countsFrom)
      .map(({ daily }) => valueOn(daily, day));
    // A sum without one of the accounts would be wrong, so that day has none.
    if (values.every((cents) => cents !== undefined)) netWorth.push({ on: dayOf(day), cents: sumOf(values) });
  }
  return {
    netWorth: thinned(netWorth, today),
    joined: worked.flatMap(({ joined }) => joined ?? []).sort(byDay),
    accounts: worked.map(({ account }) => account),
  };
}

// --- Beside the overview ---

/** What some transactions come to. */
export interface Moved {
  in: { cents: number; count: number };
  /** Net of refunds, which count as transactions too. */
  out: { cents: number; count: number };
  /** Money in on an account you owe on that has no category, and so is in neither. */
  unsorted: { cents: number; count: number };
  /** All of `out` by category, largest first. One with more refunds than spending is below zero. */
  categories: { category: string; cents: number }[];
  /** Largest first, net of refunds; none that comes to zero or less. */
  merchants: { merchant: string; cents: number }[];
}

/**
 * What these transactions come to, counted as the overview counts a month. Moves between own accounts are in neither.
 */
export function movedBy(transactions: Transaction[], accounts: readonly Account[]): Moved {
  const moves = movesOf(transactions, accounts);
  const countsAs = countingIn(accounts);
  const unsorted = transactions.filter((t) => t.transferId === undefined && countsAs(t) === 'neither');
  const count = moves.filter(isMoneyIn).length;
  return {
    in: { cents: totalIn(moves), count },
    out: { cents: totalOut(moves), count: moves.length - count },
    unsorted: { cents: sumOf(unsorted.map((t) => t.cents)), count: unsorted.length },
    categories: [...outBy(moves, categoryOf)]
      .map(([category, cents]) => ({ category, cents }))
      .sort((a, b) => b.cents - a.cents || (a.category < b.category ? -1 : 1)),
    merchants: ranked(outBy(moves, (t) => t.merchant)).map(([merchant, cents]) => ({ merchant, cents })),
  };
}

/** The months that the usual spending of `month` is taken from, oldest first. */
const monthsBefore = (month: string): string[] =>
  Array.from({ length: USUAL_MONTHS }, (_, i) => addMonths(month, i - USUAL_MONTHS));

/**
 * What each category took a month on average over the three whole months before `month`, largest first, net of refunds.
 * Empty when one of them isn't over by `today`, or came before anything was known.
 */
export function usualSpending(
  { transactions, accounts }: Pick<MoneyData, 'transactions' | 'accounts'>,
  month: string,
  today: string,
): { category: string; cents: number }[] {
  const months = monthsBefore(month);
  const isOver = months.every((earlier) => earlier < monthOf(today));
  if (!isOver || !transactions.some((t) => t.on <= dayIn(months[0]!, 31))) return [];
  const moves = movesOf(transactions, accounts);
  const spent = months.map((earlier) =>
    outBy(
      moves.filter((t) => monthOf(t.on) === earlier),
      categoryOf,
    ),
  );
  const categories = new Set(spent.flatMap((out) => [...out.keys()]));
  return ranked(new Map([...categories].map((category) => [category, averageOn(spent, category)]))).map(
    ([category, cents]) => ({ category, cents }),
  );
}

/**
 * What all holdings together were worth by day, oldest first. Only a day on which every account that held something has
 * a value of its own is there: a sum without one of them would be wrong, so days between two points can be missing.
 * What is older than ten years has one point a month, as net worth has.
 */
export function investedByDay(
  { investments, investmentValues }: Pick<MoneyData, 'investments' | 'investmentValues'>,
  today: string,
): { on: string; cents: number }[] {
  const heldBy = holdingsByAccount(investments);
  const storedOf = groupBy((investmentValues ?? []).filter((v) => v.on <= today).sort(byDay), (v) => v.accountId);
  const accounts = [...new Set([...heldBy.keys(), ...storedOf.keys()])].map((id) => {
    const held = heldBy.get(id);
    const stored = storedOf.get(id) ?? [];
    const valueBy = new Map(stored.map((v) => [v.on, v.cents ?? undefined]));
    if (held) valueBy.set(today, held.cents);
    const runs = runsOf(stored);
    const isHolding = (on: string) =>
      (held && on === today) ||
      runs.some(({ first, last, end }, i) => {
        // Without an end mark they are held still, or went at some time after the last stored value.
        const until = end ?? (held && i === runs.length - 1 ? Number.POSITIVE_INFINITY : last + 1);
        return dayNumber(on) >= first && dayNumber(on) < until;
      });
    return { valueBy, isHolding };
  });

  const days = [...new Set(accounts.flatMap(({ valueBy }) => [...valueBy.keys()]))].sort();
  const points = days.flatMap((on) => {
    const values = accounts.filter(({ isHolding }) => isHolding(on)).map(({ valueBy }) => valueBy.get(on));
    return values.length && values.every((cents) => cents !== undefined) ? { on, cents: sumOf(values) } : [];
  });
  return thinned(points, today);
}

// --- The overview ---

/** The day of the oldest of these transactions, moves between your own accounts included. */
const firstDay = (transactions: Transaction[]): string | undefined =>
  transactions.reduce<string | undefined>(
    (first, { on }) => (first === undefined || on < first ? on : first),
    undefined,
  );

/** Every figure of the Overview tab for `month`. Nothing dated after `today` counts. */
export function overviewOf(data: MoneyData, month: string, today: string): Overview {
  const past = data.transactions.filter((t) => t.on <= today);
  const byMonth = groupBy(movesOf(past, data.accounts), (t) => monthOf(t.on));
  const movesIn = ({ month, days }: Period): Move[] =>
    (byMonth.get(month) ?? []).filter((t) => dayOfMonth(t.on) <= days);
  const knownFrom = firstDay(past);
  const isKnownBy = (on: string) => knownFrom !== undefined && knownFrom <= on;

  const period = elapsed(month, today);
  const previous = addMonths(month, -1);
  const comparedTo = sameDays(period, previous);
  const now = movesIn(period);
  const before = period.days > 0 && isKnownBy(dayIn(previous, comparedTo.days)) ? movesIn(comparedTo) : undefined;
  const compare = (figure: (moves: Move[]) => number): Compared => ({
    now: figure(now),
    ...(before && { before: figure(before) }),
  });
  const leftOver = (moves: Move[]) => totalIn(moves) - totalOut(moves);
  const rateOf = (moves: Move[]) => (totalIn(moves) > 0 ? leftOver(moves) / totalIn(moves) : undefined);
  const rate = rateOf(now);
  const rateBefore = before && rateOf(before);

  const usualMonths = monthsBefore(month);
  const hasUsual = period.days > 0 && isKnownBy(dayIn(usualMonths[0]!, 31));

  const outByCategory = outBy(now, categoryOf);
  const outByDay = outBy(now, (t) => t.on);
  const lastUpcoming = addDays(today, UPCOMING_DAYS);

  return {
    month,
    currency: data.currency,
    ...(knownFrom !== undefined && { knownFrom }),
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
      before: before ? runningOut(byMonth.get(previous) ?? [], elapsed(previous, today)) : [],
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
    uncategorised: past.filter((t) => t.category === undefined && t.transferId === undefined && monthOf(t.on) === month)
      .length,
    ...(data.investments && { investments: data.investments }),
  };
}
