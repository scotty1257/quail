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
