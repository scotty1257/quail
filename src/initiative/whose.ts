import { z } from 'zod';

/** What a model may read in the words after /tell-me-when. Code checks each of them before the owner sees the card. */
export const wish = z.strictObject({
  /** 'other': it isn't about a mail that comes. */
  about: z.enum(['mail', 'other']),
  /** An address, a domain or a name, copied from the words. Empty: from anybody. */
  who: z.string().max(100),
  when: z.enum(['at_once', 'soon', 'summary']),
  every: z.boolean(),
  /** YYYY-MM-DD: also tell them when it has not come by then. Empty: no. */
  by: z.string().max(10),
});

/** What code knows of a mail's sender. */
export interface Sender {
  /** The address in From, in lower case. */
  address: string;
  /** What they call themselves. Anyone can call themselves anything. */
  name?: string;
  /** The owner's own server says that the mail comes from this domain (isProven). */
  proven: boolean;
  /**
   * It proves this very address too, and not only its domain (sender.ts, isFromAddress). Without it anyone at the
   * domain could have written any From, so a wish that names the address is met by name alone.
   */
  byAddress?: boolean;
  /** The owner has written to this address, or said that quail may tell them sooner. */
  known: boolean;
}

/**
 * How a sender fits whom a wish names. `sure`: the proven address or domain itself. `name`: only what they call
 * themselves, or an address whose domain alone is proven.
 */
export type Fit = 'sure' | 'name' | 'no';

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .normalize('NFKC')
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/** Whether `who` ("ana@example.com", "vattenfall.se", "Vattenfall") is this sender. Names are compared by whole words. */
export function fitOf(who: string, s: Sender): Fit {
  const asked = who.trim().toLowerCase().replace(/^@/, '');
  const domain = s.address.slice(s.address.lastIndexOf('@') + 1);
  const isPlace = /^[^\s@]+(?:@[^\s@]+)?\.[a-z]{2,}$/.test(asked);
  if (isPlace) {
    const isAddress = asked.includes('@');
    const same = isAddress ? asked === s.address : domain === asked || domain.endsWith(`.${asked}`);
    const isProven = s.proven && (!isAddress || s.byAddress === true);
    return !same ? 'no' : isProven ? 'sure' : 'name';
  }
  const [want, have] = [wordsOf(asked), wordsOf(s.name ?? '')];
  if (!want.length) return 'no';
  const at = have.findIndex((_, i) => want.every((w, j) => have[i + j] === w));
  return at < 0 ? 'no' : 'name';
}

/** How the owner wants to hear that a wish is met: in the summary, between two things, or at once. */
export type WishChannel = 'digest' | 'break' | 'now';

/**
 * Whether a mail that fits a wish like this settles it: the sender is proven, and somebody the owner knows or the very
 * one the wish names. Anybody else's is told, but is no proof that what they wait for came.
 */
export const isTrusted = (fit: Fit, s: Sender): boolean => s.proven && (s.known || fit === 'sure');

/**
 * How loud a met wish may be, and whether it may wake the owner. `told`: a stranger met it already today. `woken`: how
 * many wishes already spoke in these quiet hours.
 */
export function wishMay(
  channel: WishChannel,
  fit: Fit,
  s: Sender,
  o: { told: boolean; woken: number },
): { most: WishChannel; pressing: boolean } {
  if (isTrusted(fit, s)) return { most: channel, pressing: channel === 'now' && o.woken < 3 };
  if (!s.proven || o.told || channel === 'digest') return { most: 'digest', pressing: false };
  return { most: 'break', pressing: false };
}
