import type { Config } from '../config';
import { BackendError, isBrokenOff, overflowOf, type ProviderStop } from '../llm/backend';
import { remoteModel } from '../llm/providers';
import { isRouterFull } from '../llm/routerbusy';
import { restartableServer } from './restart';
import type { TurnState } from './turnstate';

/**
 * How a failed model request in a turn is handled: which failures are worth one more try, and the wait before one.
 * Kept out of Session so the rules read on their own; Session carries out what they decide (notices, restarts, the
 * retry itself).
 */

/**
/**
 * What a failed step does next: redo it ('cut_off', 'bad_tool_call', 'hosted_busy', or 'too_long' once there is room),
 * give the turn back to the model it was handed over from ('hand_back') or restart the server (an Error).
 */
export type StepFailure = 'cut_off' | 'bad_tool_call' | 'hosted_busy' | 'too_long' | 'hand_back' | Error;

/**
 * How many times one step is asked again after a hosted provider fails it in a way that clears by itself. With the
 * 2 s first wait doubling each time, the last try goes out about 30 s after the first failure, unless the provider
 * says how long to wait.
 */
export const HOSTED_RETRIES = 4;

/**
 * The longest wait a provider may ask for (Retry-After) that a turn sits through. A one-minute rate limit clears within
 * it; a daily one doesn't, and the turn ends with how long it asked for instead.
 */
const LONGEST_WAIT_MS = 120_000;

/**
 * The wait before retry number `retry` (0 for the first): `firstMs`, doubled for each try before it, or what the
 * provider asked for (`askedMs`) when that is longer. One that keeps asking for a second is busy for longer than that.
 */
export function hostedRetryDelay(firstMs: number, retry: number, askedMs?: number): number {
  return Math.max(askedMs ?? 0, firstMs * 2 ** retry);
}

/**
 * The notice for retry number `retry` (1 for the first) of HOSTED_RETRIES, after `waitMs`, or undefined for none. A
 * busy provider says so every time. A dropped connection says "Can't reach …" only once HOSTED_RETRIES attempts have
 * failed: a provider shedding fast back-to-back requests drops one or two now and then, and a notice for each blip
 * was noise.
 */
export function hostedRetryNotice(e: unknown, waitMs: number, retry: number): string | undefined {
  const dropped = e instanceof BackendError && e.kind === 'unavailable';
  if (dropped && retry < HOSTED_RETRIES) return undefined;
  const what = dropped ? e.message.replace(/\.$/, '') : 'The provider is busy';
  return `${what} — trying again in ${Math.round(waitMs / 1000)}s (${retry} of ${HOSTED_RETRIES})`;
}

/**
 * Whether `e` is a hosted provider failing in a way a short wait often clears: a 429 (rate limit), a 5xx, or a
 * connection that dropped before it answered (a network blip, or a provider shedding fast back-to-back requests). A
 * local server quail runs is handled by restarting it instead, and a llama-server it doesn't run won't come back by
 * waiting, so its dropped connection ends the turn at once. Neither will a provider that asks for a long wait
 * (LONGEST_WAIT_MS), and a router with no room for the model has been waited for already (onceThereIsRoom).
 */
export function hostedBusy(e: unknown, config: Config, model: string): boolean {
  const remote = remoteModel(model);
  if (!(e instanceof BackendError) || !remote) return false;
  if (restartableServer(config, model) || isRouterFull(model, e)) return false;
  if ((e.retryAfterMs ?? 0) > LONGEST_WAIT_MS) return false;
  if (e.kind === 'unavailable') return remote.kind !== 'llama-server';
  return e.kind === 'rate_limit' || (e.kind === 'server' && (e.status ?? 0) >= 500);
}

/**
 * A request that failed without the watchdog tripping, worth one more try: 'cut_off' (a reply that broke off is redone
 * once, since each try may be paid for; what streamed of it is discarded), or the error from a local server that
 * stopped (crash, update, someone quit the app), which is started again. 'bad_tool_call' is the server's tool-call
 * parser rejecting what the model wrote (Ollama's "XML syntax error … unexpected EOF"): a fresh sample usually comes
 * out well-formed, so it is redone once, and a second rejection ends the turn with what to do. 'hosted_busy' is a
 * provider's 429, 5xx or dropped connection, asked again up to HOSTED_RETRIES times (hostedRetryDelay says when).
 * 'too_long' is a request refused as longer than the context window, redone after making room. When none of that helps
 * and the request went to a heavy model the turn was handed to, the model it came from takes it back ('hand_back').
 * Anything else is rethrown.
 */
export function stepFailure(
  e: unknown,
  state: TurnState,
  signal: AbortSignal,
  config: Config,
  model: string,
): StepFailure {
  if (isBrokenOff(e) && !signal.aborted && !state.cutOffRetried) return 'cut_off';
  const canHandBack = e instanceof BackendError && state.handedOverFrom !== undefined && !signal.aborted;
  if (e instanceof BackendError && e.kind === 'bad_tool_call' && !signal.aborted) {
    if (!state.badToolCallRetried) return 'bad_tool_call';
    if (canHandBack) return 'hand_back';
    throw new BackendError(
      `${model} wrote a tool call the server couldn't read, twice in a row (${e.message}). Try again, or switch to another model with /model.`,
      'bad_tool_call',
      e.status,
    );
  }
  if (overflowOf(e) && !signal.aborted) return 'too_long';
  if (hostedBusy(e, config, model) && !signal.aborted && state.hostedRetries < HOSTED_RETRIES) return 'hosted_busy';
  const restartable =
    !signal.aborted &&
    !state.serverRestarted &&
    e instanceof BackendError &&
    e.kind === 'unavailable' &&
    restartableServer(config, model) !== undefined;
  if (restartable) return e;
  if (canHandBack) return 'hand_back';
  throw e;
}

/** The notice for a reply that broke off and is asked for again: what the provider did, when it said so. */
export const brokenOffNotice = (e: unknown): string =>
  e instanceof BackendError && e.kind === 'stopped'
    ? `${e.message.replace(/\.$/, '')} — trying again`
    : 'The reply was cut off — trying again';

/**
 * The notice under an answer that the provider stopped before its end (`why`): whose doing it was, and what to do.
 * `inChat`: somebody is there who can type a command.
 */
export function stoppedAnswerNotice(model: string, why: ProviderStop, inChat: boolean): string {
  const provider = remoteModel(model)?.provider ?? 'The provider';
  const what =
    why === 'content_filter'
      ? `${provider}'s content filter stopped this answer`
      : `${provider} stopped this answer because of an error on its side`;
  return `${what}, so it may be cut off.${inChat ? ' /retry asks for it again.' : ''}`;
}

/**
 * The notice for a request given up after `sec` seconds in which the provider only signalled that it is alive. `inChat`
 * as for stoppedAnswerNotice.
 */
export const waitedNotice = (sec: number, inChat: boolean) =>
  `For ${sec}s the provider sent nothing but signals that it is still busy, so quail stopped waiting.${inChat ? ' /retry asks again.' : ''} Raise watchdog.requestSec in config.toml to wait longer, or switch to another model with /model.`;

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
