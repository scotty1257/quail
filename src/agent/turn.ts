import type { Config } from '../config';
import { BackendError } from '../llm/backend';
import { remoteModel } from '../llm/providers';
import { restartableServer } from './restart';
import type { TurnState } from './turnstate';

/**
 * How a failed model request in a turn is handled: which failures are worth one more try, and the wait before one.
 * Kept out of Session so the rules read on their own; Session carries out what they decide (notices, restarts, the
 * retry itself).
 */

/** What a failed step does next: redo it ('cut_off', 'bad_tool_call', 'hosted_busy') or restart the server (an Error). */
export type StepFailure = 'cut_off' | 'bad_tool_call' | 'hosted_busy' | Error;

/**
 * Whether `e` is a hosted provider saying it is busy: a 429 (rate limit) or a 5xx from a provider model, which a
 * short wait often clears. A local server quail runs is handled by restarting it instead.
 */
export function hostedBusy(e: unknown, config: Config, model: string): boolean {
  if (!(e instanceof BackendError) || !remoteModel(model)) return false;
  if (restartableServer(config, model)) return false;
  return e.kind === 'rate_limit' || (e.kind === 'server' && (e.status ?? 0) >= 500);
}

/**
 * A request that failed without the watchdog tripping, worth one more try: 'cut_off' (a reply cut off mid-stream is
 * redone once; what streamed of it is discarded), or the error from a local server that stopped (crash, update,
 * someone quit the app), which is started again. 'bad_tool_call' is the server's tool-call parser rejecting what the
 * model wrote (Ollama's "XML syntax error … unexpected EOF"): a fresh sample usually comes out well-formed, so it is
 * redone once, and a second rejection ends the turn with what to do. 'hosted_busy' is a provider's 429 or 5xx,
 * asked once more after Session.hostedRetryMs. Anything else is rethrown.
 */
export function stepFailure(
  e: unknown,
  state: TurnState,
  signal: AbortSignal,
  config: Config,
  model: string,
): StepFailure {
  if (e instanceof BackendError && e.kind === 'truncated' && !signal.aborted && !state.cutOffRetried) return 'cut_off';
  if (e instanceof BackendError && e.kind === 'bad_tool_call' && !signal.aborted) {
    if (!state.badToolCallRetried) return 'bad_tool_call';
    throw new BackendError(
      `${model} wrote a tool call the server couldn't read, twice in a row (${e.message}). Try again, or switch to another model with /model.`,
      'bad_tool_call',
      e.status,
    );
  }
  if (hostedBusy(e, config, model) && !signal.aborted && !state.hostedRetried) return 'hosted_busy';
  const restartable =
    !signal.aborted &&
    !state.serverRestarted &&
    e instanceof BackendError &&
    e.kind === 'unavailable' &&
    restartableServer(config, model) !== undefined;
  if (!restartable) throw e;
  return e;
}

/** Waits `ms`, or less when `signal` aborts (the step then sees the abort as usual). */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
