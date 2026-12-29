/**
 * `work`'s result, or undefined when it has not settled within `ms` or before `signal` stops the wait. The timer never
 * keeps the process alive.
 */
export function within<T>(ms: number, work: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) {
    work.catch(() => {}); // nobody waits for it any more
    return Promise.resolve(undefined);
  }
  let timer: NodeJS.Timeout | undefined;
  let stop = () => {};
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    timer.unref();
    stop = () => resolve(undefined);
    signal?.addEventListener('abort', stop, { once: true });
  });
  return Promise.race([work, late]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  });
}

/**
 * `work`'s result, or undefined as soon as `signal` aborts. The work itself goes on; only the wait for it ends. Without
 * a signal it waits for the work.
 */
export function untilStopped<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T | undefined> {
  if (!signal) return work;
  let stop = () => {};
  const stopped = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  return Promise.race([work, stopped]).finally(() => signal.removeEventListener('abort', stop));
}

/** untilStopped for a step of the turn: it rejects as a stopped request does, so the step ends as interrupted. */
export async function rejectOnStop<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  const result = await untilStopped(signal, work);
  signal?.throwIfAborted();
  return result as T;
}

/** `work`'s result, however long it takes. `tell` is called once when that is longer than `ms`. */
export async function tellIfLong<T>(ms: number, work: Promise<T>, tell: () => void): Promise<T> {
  const timer = setTimeout(tell, ms);
  try {
    return await work;
  } finally {
    clearTimeout(timer);
  }
}
