/**
 * Runs jobs one at a time in the order they are given: each starts once the one before it has settled, and one that
 * fails holds nothing up. A job's result, or its failure, goes to whoever gave it.
 */
export function oneAtATime(): <T>(job: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (job) => {
    const result = last.then(job);
    last = result.catch(() => {});
    return result;
  };
}
