import { rejectOnStop } from '../util/within';
import { abortError } from './backend';

/**
 * Keeps requests to quail's own llama-server and /tune's reload of its model apart. The reload stops the model, which
 * would cut off a reply, so it starts only while no request is out; and what is sent meanwhile (a message, a memory
 * capture) waits for it to end instead of reaching a model about to stop. Only for this quail: another one's requests
 * aren't known here.
 */

/** The requests to a `local/…` model that have not ended. */
let out = 0;
let reload: Promise<unknown> | undefined;

/** Runs a request's `stream` once no reload is under way. Every request goes through here (chatStream). */
export async function* pastReload<T>(
  model: string,
  signal: AbortSignal | undefined,
  stream: () => AsyncGenerator<T>,
): AsyncGenerator<T> {
  if (!model.startsWith('local/')) return yield* stream();
  while (reload) {
    await rejectOnStop(signal, reload).catch(() => {});
    if (signal?.aborted) throw abortError();
  }
  out++;
  try {
    yield* stream();
  } finally {
    out--;
  }
}

/** Runs `work`, a reload, with no request out from its start to its end. Throws a sentence when one is, or it is on. */
export async function reloadAlone<T>(work: () => Promise<T>): Promise<T> {
  if (reload) throw new Error('The model is already loading again. Try again in a moment.');
  if (out) throw new Error('The model is still answering a request. Reload it in a moment.');
  const running = work();
  reload = running;
  try {
    return await running;
  } finally {
    reload = undefined;
  }
}
