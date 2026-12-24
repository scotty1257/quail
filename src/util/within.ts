/** `work`'s result, or undefined when it has not settled within `ms`. The timer never keeps the process alive. */
export function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    timer.unref();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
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
export async function unlessStopped<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  const result = await untilStopped(signal, work);
  signal?.throwIfAborted();
  return result as T;
}
