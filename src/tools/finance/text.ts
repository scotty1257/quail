/**
 * The words the finance tools' model text has to itself; what it shares with the cards is in
 * src/interaction/financewords.ts. Always en-US: it is read by the model, not localised.
 */

import { marketZone, type Quote } from '../../interaction/finance';
import { yearIn } from '../../interaction/financewords';

/**
 * The text's closing line when the result carries a card: the figures are already on screen, so the answer should be
 * short. Tried live: "say what they mean, without repeating them" made Ornith describe the card ("This card shows…")
 * and Qwen4 write tables, and a question that asks for one figure ("what's Tesla's P/E?") must still get it.
 */
export const FINANCE_CARD_LINE =
  'The user already sees these figures on a card with a chart. Answer in one or two sentences: give a figure only if the user asked for it, and do not list the others or describe the card.';

/** Yahoo's codes for prices in hundredths of a currency, which a model would read as whole dollars or pounds. */
const MINOR_UNITS: ReadonlyMap<string, { words: string; major: string }> = new Map([
  ['USX', { words: 'US cents', major: 'USD' }],
  ['GBp', { words: 'pence', major: 'GBP' }],
  ['ZAc', { words: 'South African cents', major: 'ZAR' }],
  ['ILA', { words: 'agorot', major: 'ILS' }],
]);

/** A currency code for the model, with words for one that is hundredths: `USX (US cents)`. */
export function currencyWords(currency: string): string {
  const unit = MINOR_UNITS.get(currency);
  return unit ? `${currency} (${unit.words})` : currency;
}

/** The currency a company's market value is in: pounds for a share priced in pence. */
export const majorCurrency = (currency: string): string => MINOR_UNITS.get(currency)?.major ?? currency;

/**
 * When a price is from, on its market's clock: `Wed 23 Dec, 4:00 PM EST`. Not this machine's, which for `quail web` is a
 * container's in UTC and would give the model another time than the card. The year is there only when it is not the year
 * of `now`: a delisted share's last price can be years old.
 */
export function priceTime(q: Pick<Quote, 'marketTime' | 'zone'>, now: number): string {
  const timeZone = marketZone(q);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).formatToParts(q.marketTime);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  const priced = yearIn(q.marketTime, timeZone);
  const year = priced === yearIn(now, timeZone) ? '' : ` ${priced}`;
  const time = `${part('hour')}:${part('minute')} ${part('dayPeriod')} ${part('timeZoneName')}`;
  return `${part('weekday')} ${part('day')} ${part('month')}${year}, ${time}`;
}
