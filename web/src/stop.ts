import { type Connection, connectionDropped, mayHaveArrived, untilAnswered } from './connection';
import { takeBack } from './stopped';
import type { ConversationState } from './store';

/** What a Stop is for: the turn that runs now, as the page knows it. */
export interface StopTarget {
  sessionId: string;
  /** Null while a command holds the conversation (/compact): it is no turn, and the Stop is for none. */
  turnId?: string | null;
  /** The engine that numbered the turn. One that starts again counts from t1 too, and that is another turn. */
  generation?: string;
}

/** The Stop for what a conversation is doing now. */
export function stopOf(
  sessionId: string,
  state: Pick<ConversationState, 'running' | 'generation'> | undefined,
): StopTarget {
  const { running, generation } = state ?? {};
  return { sessionId, turnId: running ?? null, ...(generation === undefined ? {} : { generation }) };
}

const STOP_LOST = 'Your Stop did not reach Quail. If it is still working, press Stop again.';
const STOP_UNTOLD = 'Quail can’t tell whether your Stop arrived. If it is still working, press Stop again.';

/** Whether two Stops are for the same turn of the same engine. */
const sameTarget = (a: StopTarget, b: StopTarget | undefined) =>
  a.sessionId === b?.sessionId && a.turnId === b.turnId && a.generation === b.generation;

/**
 * Sends a Stop. One that names its turn can only stop that turn, so it is sent again until the engine answers, however
 * long the page is offline. One for a command could stop a later command, so it is sent once. A command whose page has
 * gone comes back with the answer, to the message box. Rejects with a sentence for the owner when the Stop was refused
 * or lost.
 *
 * An engine from before 1.25 refuses a Stop that says what it is for, and stops whatever runs for one that doesn't. That
 * one is sent only if `now`, what a Stop pressed at that moment would be for, is still the same: after a wait offline
 * another turn may run.
 */
export async function sendStop(
  request: Connection['request'],
  target: StopTarget,
  now: () => StopTarget | undefined = () => undefined,
): Promise<void> {
  const ask = () => request('turn.interrupt', target);
  const asOlderEngineReads = async (e: unknown) => {
    if ((e as { code?: unknown } | null)?.code !== 'invalid') throw e;
    if (sameTarget(target, now())) return request('turn.interrupt', { sessionId: target.sessionId });
  };
  try {
    const reply = await (typeof target.turnId === 'string' ? untilAnswered(ask) : ask()).catch(asOlderEngineReads);
    takeBack(target.sessionId, reply);
  } catch (e) {
    if (!connectionDropped(e)) throw e;
    throw new Error(mayHaveArrived(e) ? STOP_UNTOLD : STOP_LOST);
  }
}
