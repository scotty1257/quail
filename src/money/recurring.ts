import { addDays, addMonths, byDay, dayIn, dayNumber, dayOfMonth, daysIn, monthOf } from './dates';
import { largest } from './extremes';
import { groupBy } from './group';
import type { Transaction } from './types';

export interface Bill {
  merchant: string;
  /** The latest charge, as a positive number. */
  cents: number;
  /** When the next charge is expected; in the past when it is late. */
  on: string;
  every: 'week' | '2 weeks' | 'month' | 'quarter' | 'year';
  /** The usual charge, a median and so not always the last one, when the latest is more than 3% over it. */
  roseFrom?: number;
}

interface Period {
  every: Bill['every'];
  /** How many days apart two charges may be, from and to. */
  apart: readonly [number, number];
  step: { days: number } | { months: number };
}

const PERIODS: readonly Period[] = [
  { every: 'week', apart: [6, 8], step: { days: 7 } },
  { every: '2 weeks', apart: [13, 15], step: { days: 14 } },
  { every: 'month', apart: [28, 33], step: { months: 1 } },
  { every: 'quarter', apart: [88, 95], step: { months: 3 } },
  { every: 'year', apart: [360, 370], step: { months: 12 } },
];

/** Fewer charges than this don't show a pattern. */
const FEWEST_CHARGES = 3;

/** How many charges before the latest give the usual one. Few, so that a rise stops being news after some charges. */
const USUAL_CHARGES = 3;

const periodBetween = (earlier: Transaction, later: Transaction): Period | undefined => {
  const days = dayNumber(later.on) - dayNumber(earlier.on);
  return PERIODS.find(({ apart: [from, to] }) => days >= from && days <= to);
};

/** The latest charges that are evenly spaced, and their period. `charges` is one merchant's, oldest first. */
function evenRun(charges: Transaction[]): { run: Transaction[]; period: Period } | undefined {
  let start = charges.length - 1;
  let period: Period | undefined;
  while (start > 0) {
    const before = periodBetween(charges[start - 1], charges[start]);
    if (!before || (period && before !== period)) break;
    period = before;
    start--;
  }
  const run = charges.slice(start);
  return period && run.length >= FEWEST_CHARGES ? { run, period } : undefined;
}

/**
 * The day of the month a bill falls on. A charge on a month's last day may have been moved there from a later day, as
 * the 31st is in February, so the latest day in the run counts then.
 */
function billingDay(run: Transaction[], latest: string): number {
  const isMonthEnd = dayOfMonth(latest) === daysIn(monthOf(latest));
  return isMonthEnd ? largest(run.map((t) => dayOfMonth(t.on))) : dayOfMonth(latest);
}

/** The middle value, or the average of the middle two in whole cents. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/**
 * Whether none of the charges is more than a fifth from their median. A shop you go to every Saturday comes weekly too,
 * and its amounts tell that it is no bill.
 */
function areClose(charges: number[]): boolean {
  const middle = median(charges);
  return charges.every((cents) => Math.abs(cents - middle) * 5 <= middle);
}

function billOf(charges: Transaction[], today: string): Bill | undefined {
  const even = evenRun(charges);
  if (!even) return undefined;
  const { run, period } = even;
  const latest = run[run.length - 1];
  const { step } = period;
  const day = billingDay(run, latest.on);
  const expected = (periods: number) =>
    'days' in step
      ? addDays(latest.on, step.days * periods)
      : dayIn(addMonths(monthOf(latest.on), step.months * periods), day);
  // Two charges in a row didn't come: it was cancelled.
  if (today >= expected(2)) return undefined;
  const considered = run.slice(-1 - USUAL_CHARGES).map((t) => -t.cents);
  if (period.every === 'week' && !areClose(considered)) return undefined;
  const cents = -latest.cents;
  const usual = median(considered.slice(0, -1));
  return {
    merchant: latest.merchant,
    cents,
    on: expected(1),
    every: period.every,
    // In whole numbers, so that exactly 3% isn't more than 3%.
    ...(cents * 100 > usual * 103 && { roseFrom: usual }),
  };
}

/**
 * The bills that repeat, soonest first: merchants paid three times or more at an even spacing, and close to the same
 * amount when it is every week.
 */
export function findBills(transactions: Transaction[], today: string): Bill[] {
  const charges = transactions.filter(
    (t) => t.cents < 0 && t.transferId === undefined && t.category !== 'Income' && t.on <= today,
  );
  const byMerchant = groupBy(charges, (t) => t.merchant);
  return [...byMerchant.values()]
    .map((paid) => billOf(paid.sort(byDay), today))
    .filter((bill) => bill !== undefined)
    .sort((a, b) => byDay(a, b) || (a.merchant < b.merchant ? -1 : 1));
}
