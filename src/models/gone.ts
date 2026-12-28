/** How long something gets to go, unless told otherwise. */
export const GONE_MS = 15_000;

/** How long something gets to go, and how often it is looked for. `signal` ends the wait early. */
export interface GoneOptions {
  goneMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
}

/**
 * Waits until none of what was `asked` to leave the memory is `there` any more, for `goneMs` at most, and resolves to
 * what still is. A server says yes to an unload before the model is gone, and one that was told to stop has its model
 * until it ends. `there` gives undefined when it can't say: then nothing counts as gone.
 */
export async function untilGone<T>(
  asked: T[],
  there: () => Promise<T[] | undefined>,
  { goneMs = GONE_MS, pollMs = 100, signal }: GoneOptions = {},
): Promise<T[]> {
  const until = Date.now() + goneMs;
  let left = asked;
  while (left.length) {
    const now = await there();
    if (now) left = left.filter((it) => now.includes(it));
    if (!left.length || Date.now() >= until || signal?.aborted) break;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return left;
}
