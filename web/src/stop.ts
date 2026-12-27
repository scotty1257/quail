import { type Connection, connectionDropped, mayHaveArrived, untilAnswered } from './connection';
import { takeBack } from './stopped';
import type { ConversationState } from './store';

/** What a Stop is for: the turn that runs now, as the page knows it. */
export interface StopTarget {
  sessionId: string;
  /** Null while something else holds the conversation (/compact, a retry): it is no turn, and the Stop is for none. */
  turnId?: string | null;
  /** The engine that numbered the turn. One that starts again counts from t1 too, and that is another turn. */
  generation?: string;
  /**
   * What holds the conversation without a turn (a command, a message got ready to be sent again), or what the turn
   * began as: the page's own name for it (`holding` in store.ts), which the engine is not sent.
   */
  hold?: string;
}

/** The Stop for what a conversation is doing now. */
export function stopOf(
  sessionId: string,
  state: Pick<ConversationState, 'running' | 'generation' | 'holding' | 'prepared'> | undefined,
): StopTarget {
  const { running, generation, holding, prepared } = state ?? {};
  const hold = running === undefined ? holding : prepared;
  return {
    sessionId,
    turnId: running ?? null,
    ...(generation === undefined ? {} : { generation }),
    ...(hold === undefined ? {} : { hold }),
  };
}

const STOP_LOST = 'Your Stop did not reach Quail. If it is still working, press Stop again.';
const STOP_UNTOLD = 'Quail can’t tell whether your Stop arrived. If it is still working, press Stop again.';

/** Whether two Stops are for the same turn of the same engine. */
const sameTarget = (a: StopTarget, b: StopTarget | undefined) =>
  a.sessionId === b?.sessionId && a.turnId === b.turnId && a.generation === b.generation;

/** Whether the message of the command or retry that a Stop was pressed for is what runs now. */
const hasBegun = (pressed: StopTarget, now: StopTarget | undefined): now is StopTarget =>
  pressed.hold !== undefined &&
  pressed.hold === now?.hold &&
  pressed.sessionId === now.sessionId &&
  pressed.generation === now.generation &&
  typeof pressed.turnId !== 'string' &&
  typeof now.turnId === 'string';

/**
 * Sends a Stop. One that names its turn can only stop that turn, or in its first 5 seconds the one that carries its work
 * on after a message was sent in, so it is sent again until the engine answers, however long the page is offline: after
 * that it stops nothing the owner started later. One for a command could stop a later command, so it is sent once. A command whose page has
 * gone comes back with the answer, to the message box. When its message has begun to run before the Stop arrived, the
 * engine stopped nothing, and the turn that `now` says began as that command is stopped instead. Rejects with a
 * sentence for the owner when the Stop was refused or lost.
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
  const { hold: _ours, ...asked } = target;
  const ask = () => request('turn.interrupt', asked);
  const asOlderEngineReads = async (e: unknown) => {
    if ((e as { code?: unknown } | null)?.code !== 'invalid') throw e;
    if (sameTarget(target, now())) return request('turn.interrupt', { sessionId: target.sessionId });
  };
  try {
    const reply = await (typeof target.turnId === 'string' ? untilAnswered(ask) : ask()).catch(asOlderEngineReads);
    const current = reply?.interrupted === false ? now() : undefined;
    if (hasBegun(target, current)) return await sendStop(request, current);
    takeBack(target.sessionId, reply);
  } catch (e) {
    if (!connectionDropped(e)) throw e;
    throw new Error(mayHaveArrived(e) ? STOP_UNTOLD : STOP_LOST);
  }
}
