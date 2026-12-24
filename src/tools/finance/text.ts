/** The words and numbers the finance tools' model text shares. Always en-US: it is read by the model, not localised. */

import { formatPrice } from '../../interaction/finance';

/**
 * The text's closing line when the result carries a card: the numbers are already on screen, so the answer should say
 * what they mean rather than read them out again.
 */
export const FINANCE_CARD_LINE =
  'The user sees these numbers on a card with a chart: answer in a sentence or two about what they mean, without repeating them.';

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

/** A percentage with two decimals and its sign: "+0.26%", "-1.40%"; "0.00%" when it rounds to nothing. */
export const signedPercent = (pct: number): string => `${Number(pct.toFixed(2)) > 0 ? '+' : ''}${formatPrice(pct, 2)}%`;

/**
 * When a price is from, in this machine's time zone: `Wed 23 Dec, 4:00 PM EST`. The year is there only when it is not
 * this year's: a delisted share's last price can be years old.
 */
export function priceTime(ms: number, now = Date.now()): string {
  const date = new Date(ms);
  const parts = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  const year = date.getFullYear() === new Date(now).getFullYear() ? '' : ` ${date.getFullYear()}`;
  const time = `${part('hour')}:${part('minute')} ${part('dayPeriod')} ${part('timeZoneName')}`;
  return `${part('weekday')} ${part('day')} ${part('month')}${year}, ${time}`;
}
