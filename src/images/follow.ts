import type { Picture } from './library';
import type { Job, Pictures, Wanted } from './pictures';
import { stopped } from './server';

/** A drawing for whoever waits for it: the tool the model calls, and /image in the terminal. */

/** How far a job is, for a line that says what quail does now. */
export function jobWords({ state, progress }: Job): string {
  if (state === 'waiting') return 'Waiting for the picture before it';
  switch (progress?.stage) {
    case 'starting':
      return 'Starting the image model';
    case 'reading':
      return 'Reading the description';
    case 'drawing':
      return progress.steps ? `Drawing, step ${progress.step ?? 0} of ${progress.steps}` : 'Drawing';
    default:
      return 'Finishing the picture';
  }
}

/**
 * Puts a picture in the line and waits for it. `signal` stops it, which rejects with an AbortError. So does a stop from
 * elsewhere (the Pictures page), and then `signal` is not aborted.
 */
export async function drawn(
  pictures: Pictures,
  wanted: Wanted,
  { signal, progress }: { signal: AbortSignal; progress?: (words: string) => void },
): Promise<Picture> {
  if (signal.aborted) throw stopped();
  const { job, done } = pictures.draw(wanted);
  let said: string | undefined;
  const tell = () => {
    const now = pictures.jobs().find(({ id }) => id === job.id);
    const isGoing = now?.state === 'waiting' || now?.state === 'drawing';
    const words = isGoing ? jobWords(now) : said;
    if (words === undefined || words === said) return;
    said = words;
    progress?.(words);
  };
  const stop = () => void pictures.stop(job.id);
  const unwatch = pictures.watch(tell);
  signal.addEventListener('abort', stop, { once: true });
  try {
    tell();
    return await done;
  } finally {
    unwatch();
    signal.removeEventListener('abort', stop);
  }
}
