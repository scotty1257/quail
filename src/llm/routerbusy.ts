import { setTimeout as sleep } from 'node:timers/promises';
import { BackendError } from './backend';
import type { StreamEvent } from './client';

/**
 * What llama-server's router answers, at once, to a request for a model while it loads another: with `--models-max 1`
 * there is no room until that load has ended. It stands right after the server's name and the status: an error about
 * the model's own words can quote it further on.
 */
const NO_ROOM_YET = /^[^:]*: model limit reached\b/i;

/** How often a request is made again, how long it waits before it says so, and how long in all. */
interface Pace {
  againMs: number;
  noticeMs: number;
  limitMs: number;
}
/** Large models take less than three minutes to load; most waits end before the notice. */
const PACE: Pace = { againMs: 1000, noticeMs: 3000, limitMs: 180_000 };

const NOTICE =
  "llama-server is loading another conversation's model. This message waits for it, for up to 3 minutes, and then goes on.";

/** Whether `e` is the refusal of quail's own router to answer for `model` while it loads another. */
export const isRouterFull = (model: string, e: unknown): boolean =>
  model.startsWith('local/') && e instanceof BackendError && NO_ROOM_YET.test(e.message);

/**
 * Runs a request's `stream`, and again while the router is loading a model for another quail (a scheduled run, or a
 * conversation in another window), which passes by itself. A reply that has begun is never asked for again: its error
 * may quote the same words, and half of it is already on the screen.
 */
export async function* onceThereIsRoom(
  model: string,
  signal: AbortSignal | undefined,
  stream: () => AsyncGenerator<StreamEvent>,
  pace = PACE,
): AsyncGenerator<StreamEvent> {
  const began = performance.now(); // the Mac's clock can be set back, and the wait would then go on
  let hasSaidSo = false;
  for (;;) {
    let hasBegun = false;
    try {
      for await (const ev of stream()) {
        hasBegun ||= ev.type !== 'waiting' && ev.type !== 'reading';
        yield ev;
      }
      return;
    } catch (e) {
      const waitedMs = performance.now() - began;
      if (hasBegun || !isRouterFull(model, e) || signal?.aborted || waitedMs > pace.limitMs) throw e;
      const saysSo: boolean = !hasSaidSo && waitedMs >= pace.noticeMs;
      hasSaidSo ||= saysSo;
      yield { type: 'waiting', forRoom: true, ...(saysSo ? { notice: NOTICE } : {}) };
    }
    await sleep(pace.againMs, undefined, { signal });
  }
}
