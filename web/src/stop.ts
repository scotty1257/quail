import { type Connection, connectionDropped, mayHaveArrived, untilAnswered } from './connection';
import type { ConversationState } from './store';

/** What a Stop is for: the turn that runs now, as the page knows it. */
export interface StopTarget {
  sessionId: string;
  /** Missing while a command holds the conversation (/compact): it is no turn. */
  turnId?: string;
  /** The engine that numbered the turn. One that starts again counts from t1 too, and that is another turn. */
  generation?: string;
}

/** The Stop for what a conversation is doing now. */
export function stopOf(
  sessionId: string,
  state: Pick<ConversationState, 'running' | 'generation'> | undefined,
): StopTarget {
  const { running, generation } = state ?? {};
  if (running === undefined) return { sessionId };
  return { sessionId, turnId: running, ...(generation === undefined ? {} : { generation }) };
}

const STOP_LOST = 'Your Stop did not reach Quail. If it is still working, press Stop again.';
const STOP_UNTOLD = 'Quail can’t tell whether your Stop arrived. If it is still working, press Stop again.';

/**
 * Sends a Stop. One that names its turn can only stop that turn, so it is sent again until the engine answers, however
 * long the page is offline. One that names none would stop whatever runs when it arrives, so it is sent once. Rejects
 * with a sentence for the owner when it was refused or lost.
 */
export async function sendStop(request: Connection['request'], target: StopTarget): Promise<void> {
  const ask = () => request('turn.interrupt', target);
  try {
    await (target.turnId === undefined ? ask() : untilAnswered(ask));
  } catch (e) {
    if (!connectionDropped(e)) throw e;
    throw new Error(mayHaveArrived(e) ? STOP_UNTOLD : STOP_LOST);
  }
}
