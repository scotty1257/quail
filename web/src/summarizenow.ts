/**
 * The words beside the context menu's Summarize now, which runs `/compact`: why it is off, as the engine would refuse
 * the command, or else what a summary costs.
 */
import { NOTHING_TO_COMPACT } from '../../src/interaction/contextview';

/** Why the button is off; undefined when it can be pressed. */
export function summarizeWaits(o: {
  busy: boolean;
  /** What the owner has to do before Quail goes on (waitingReason). */
  waiting?: string;
  /** `/compact` would find nothing to take out. */
  nothing: boolean;
}): string | undefined {
  if (o.waiting) return o.waiting;
  if (o.busy) return 'Wait until Quail is done';
  return o.nothing ? NOTHING_TO_COMPACT : undefined;
}

/**
 * What a summary costs. On a local model that is time: the cache holds the long conversation, so the next reply starts
 * over with the short one. On a hosted one it is a request that carries the whole conversation, and more of them when
 * old tool output is digested; the replies after it carry less.
 */
export function summarizeCost(hosted: boolean): string {
  return hosted
    ? 'Summarizing sends the conversation again. Later replies send less.'
    : 'The next reply reads the shorter conversation from the start.';
}
