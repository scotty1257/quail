import { runsHere } from './providers';

/** What the owner reads when their message, in a conversation that holds their money records, would go to a hosted model. */
export const MONEY_STAYS_HERE =
  'This conversation has your money records in it, so it stays on this Mac. Pick a local model, or start a new conversation.';

/** What the model reads when a tool would hand something it wrote in such a conversation to a hosted model. */
export const MONEY_NOT_SENT =
  "Not sent: this conversation has the user's money records in it, so nothing from it goes to a hosted model. Go on without it.";

/**
 * Whether a request has to be refused: it comes from a conversation with money records, and `model` isn't known to run on
 * this Mac. A model quail can't place counts as hosted.
 */
export const mustStayHere = (ollamaHost: string, model: string, holdsMoney: boolean): boolean =>
  holdsMoney && !runsHere(ollamaHost, model);
