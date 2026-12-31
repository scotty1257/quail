import type { Writer } from '../autonomy/label';
import type { InboxItem } from '../keeper/types';
import { type MailIn, mailIn } from '../mail/data';
import { correspondent } from '../store/nudges';
import type { Tone } from './weigh';
import type { Sender } from './whose';

/**
 * Who wrote a mail, as far as code can stand behind it: for sorting (initiative.ts) and for weighing a line (deliver.ts)
 * alike. Security-sensitive: the mail source sets `who` when the owner's server proves only the domain, and then anyone
 * there can write any From. Only a label that names the address itself proves the person.
 */

/** The sender as the owner's server proved them: this very address, only its domain, or nothing. */
export function personOf(item: InboxItem, data: MailIn): Writer | undefined {
  const from = data.from.toLowerCase();
  if (!data.proven || !from || item.who !== `mail:${from}`) return undefined;
  return item.label.writers.includes(`mail:${from}`)
    ? `mail:${from}`
    : `domain:${from.slice(from.lastIndexOf('@') + 1)}`;
}

/** Whether the mail is proven to come from the address in its From, and not only from that domain. */
export const isFromAddress = (item: InboxItem, data: MailIn): boolean =>
  personOf(item, data) === `mail:${data.from.toLowerCase()}`;

/**
 * What code knows of who wrote a mail; none when its data can't be read or it has no From. Known only for an address
 * proven as itself that the owner has written to, or said quail may tell them sooner of.
 */
export function senderOf(item: InboxItem, tones: readonly Tone[]): Sender | undefined {
  const data = mailIn.safeParse(item.data).data;
  if (!data?.from) return undefined;
  const address = data.from.toLowerCase();
  const sooner = tones.some((t) => t.say === 'sooner' && t.person === `mail:${address}`);
  const byAddress = isFromAddress(item, data);
  return {
    ...{ address, ...(data.name && { name: data.name }), proven: data.proven, ...(byAddress && { byAddress }) },
    known: byAddress && (sooner || correspondent(address) !== undefined),
  };
}
