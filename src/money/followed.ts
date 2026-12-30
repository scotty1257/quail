import { isTooLarge } from './cells';
import { dayNumber, isDay, localDay } from './dates';
import { MoneyRefusal } from './refusal';
import type { FollowedFund } from './types';

/** Funds without a ticker, which are worth what a public fund makes of their last known balance. */

const NAME_CHARS = 100;
/** The furthest back a return is read: Yahoo is asked for ten years at most. */
const MAX_YEARS = 9;

/**
 * What the fund is worth in cents, as an estimate: its balance moved by the followed fund's return with dividends, less
 * the difference between the two fees for the days passed. The followed fund's own fee is in its price already, so only
 * the difference counts, and a cheaper fund gains it.
 */
export function followedValue(fund: FollowedFund, { growth, until }: { growth: number; until: string }): number {
  const years = Math.max(0, dayNumber(until) - dayNumber(fund.on)) / 365;
  const kept = 1 - (Number(fund.fee) - Number(fund.followedFee)) / 100;
  return Math.max(0, Math.round(fund.balanceCents * growth * kept ** years));
}

function checkBalance({ balanceCents, on }: FollowedFund): void {
  if (!(balanceCents > 0)) throw new MoneyRefusal('The balance has to be above zero.');
  if (isTooLarge(balanceCents)) throw new MoneyRefusal('The balance can be at most 10 billion. Check it.');
  if (!isDay(on))
    throw new MoneyRefusal('The day of the balance has to be one of the calendar, written like 2026-03-14.');
  const today = localDay(Date.now());
  if (on > today) throw new MoneyRefusal("The balance can't be from a day that is still to come. Check its day.");
  const earliest = `${Number(today.slice(0, 4)) - MAX_YEARS}${today.slice(4)}`;
  if (on < earliest) throw new MoneyRefusal(`The balance can be ${MAX_YEARS} years old at most. Type a newer one.`);
}

function checkFee(what: string, fee: string): void {
  if (!/^(?:\d{1,2}|\d{0,2}\.\d{1,4})$/.test(fee) || Number(fee) > 10)
    throw new MoneyRefusal(`${what} has to be a number from 0 to 10 with at most 4 decimals, like 0.015.`);
}

/** The fund as it is stored. Throws a sentence that says what to change when something typed can't be right. */
export function checkedFund(typed: FollowedFund): FollowedFund {
  const fund = { ...typed, name: typed.name.trim() };
  if (fund.name === '') throw new MoneyRefusal('Give the fund a name.');
  if (fund.name.length > NAME_CHARS) throw new MoneyRefusal(`Use a name of ${NAME_CHARS} characters or fewer.`);
  checkBalance(fund);
  checkFee('Its fee', fund.fee);
  checkFee('The fee of the fund it follows', fund.followedFee);
  return fund;
}
