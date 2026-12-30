import { BackendError } from './backend';
import { surelyHere } from './providers';

/** What the owner reads when their message, in a conversation that holds their money records, would go to a hosted model. */
export const MONEY_STAYS_HERE =
  'This conversation has your money records in it, so it stays on this Mac. Pick a local model, or start a new conversation.';

/** What the model reads when a tool would hand something it wrote in such a conversation to a hosted model. */
export const MONEY_NOT_SENT =
  "Not sent: this conversation has the user's money records in it, so nothing from it goes to a hosted model. Go on without it.";

/**
 * Whether a request has to be refused: it comes from a conversation with money records, and `model` isn't known to run on
 * this Mac. A model quail can't place counts as hosted, and so does one at a local address until the server there has said
 * that it passes it on to nobody (surelyHere): ask it first (runsOnThisMac in client.ts).
 */
export const mustStayHere = (ollamaHost: string, model: string, holdsMoney: boolean): boolean =>
  holdsMoney && !surelyHere(ollamaHost, model);

/** What `fetch` does with a redirect: it refuses one that would carry money records to an address nobody judged. */
export const redirectFor = (holdsMoney: boolean | undefined): RequestRedirect => (holdsMoney ? 'error' : 'follow');

/**
 * What the owner reads when `server` tried to pass on a request that may not be; undefined for any other error. Node
 * says so in the cause of its "fetch failed". Money records are named only when the request holds them (`holdsMoney`).
 */
export function redirectRefused(e: unknown, server: string, holdsMoney = false): BackendError | undefined {
  const cause = (e as { cause?: { message?: unknown } } | undefined)?.cause?.message;
  if (typeof cause !== 'string' || !/unexpected redirect/i.test(cause)) return;
  const why = holdsMoney
    ? ': this conversation has your money records in it and stays on this Mac. Pick another local model, or start a new conversation.'
    : ". Set the provider's baseUrl to the address that answers.";
  return new BackendError(`${server} passed the request on to another address, so it was stopped${why}`, 'bad_request');
}
