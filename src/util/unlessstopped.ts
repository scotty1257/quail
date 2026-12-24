/**
 * What `work` gives, or undefined once `signal` is aborted: the work may go on, but nobody waits for it. After a stop
 * that came first the work is not started at all; an abort that has already happened sends no event to wait for.
 */
export async function unlessStopped<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  const stopped = new Promise<undefined>((resolve) => {
    signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  return Promise.race([work(), stopped]);
}
