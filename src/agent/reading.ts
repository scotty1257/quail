import type { StreamEvent } from '../llm/client';
import { within } from '../util/within';

type ReadingEvent = Extract<StreamEvent, { type: 'reading' }>;

/** How long a read goes on before it is shown: most are over by then, and a bar that flashes by helps nobody. */
const SHOWS_AFTER_MS = 2000;

/** The least time between two reports shown: a server with small batches would flood the clients. */
const AGAIN_AFTER_MS = 200;

/**
 * A request's `stream`, with its reading reports kept back until the read has taken two seconds, counted from its first
 * report. This is the one place that decides so: whatever comes through is to be shown. A server reports after each
 * batch, which can take two seconds itself, so the newest report is let through on time and not with the next one. A
 * read never seems to go back, and one that ended in time is not shown at all.
 */
export async function* shownReading(stream: AsyncGenerator<StreamEvent>): AsyncGenerator<StreamEvent> {
  /** The newest report, until it is shown or no longer true. */
  let held: ReadingEvent | undefined;
  /** When the next report may be shown; undefined while nothing is being read. */
  let due: number | undefined;
  let furthest = -1;
  let isShown = false;
  const show = (report: ReadingEvent): ReadingEvent => {
    held = undefined;
    isShown = true;
    due = performance.now() + AGAIN_AFTER_MS;
    return report;
  };

  let next: ReturnType<typeof stream.next> | undefined;
  try {
    for (;;) {
      next ??= stream.next();
      const result = await (held && due !== undefined ? within(due - performance.now(), next) : next);
      if (!result) {
        if (held) yield show(held);
        continue;
      }
      next = undefined;
      if (result.done) return;
      const ev = result.value;
      if (ev.type !== 'reading') {
        held = undefined;
        due = undefined;
        furthest = -1;
        isShown = false;
        yield ev;
        continue;
      }
      due ??= performance.now() + SHOWS_AFTER_MS;
      if (ev.processed <= furthest) continue;
      furthest = ev.processed;
      const isOver = ev.processed === ev.total;
      if (performance.now() >= due && (isShown || !isOver)) yield show(ev);
      else held = isOver && !isShown ? undefined : ev;
    }
  } finally {
    // A reader that leaves while the server is silent doesn't wait for it: its signal ends the request.
    next?.catch(() => {});
    const ended = stream.return(undefined);
    if (next) ended.catch(() => {});
    else await ended;
  }
}
