import type { StreamEvent } from '../llm/client';
import { within } from '../util/within';

type ReadingEvent = Extract<StreamEvent, { type: 'reading' }>;

/** How long a read goes on before it is shown: most are over by then, and a bar that flashes by helps nobody. */
const SHOWS_AFTER_MS = 2000;

/** The least time a bar has to go when it first shows, by the pace so far: a read of just over two seconds has none. */
const LEFT_AT_LEAST_MS = 1000;

/** The least time between two reports shown: a server with small batches would flood the clients. */
const AGAIN_AFTER_MS = 200;

/** A read's first report, and when it came. What it counts may be from the cache, so it is no part of the pace. */
interface Start {
  at: number;
  processed: number;
}

/**
 * When a read that nothing shows yet may be shown, as its newest `report` says that came at `now`: once it has taken
 * two seconds. One that is about to end by its pace is left alone, until it is so late that the pace was wrong. With
 * nothing read since the start there is no pace to go by, and the two seconds decide.
 */
function showsFrom(start: Start, report: ReadingEvent, now: number): number {
  const due = Math.max(now, start.at + SHOWS_AFTER_MS);
  const read = report.processed - start.processed;
  if (read <= 0) return due;
  const end = now + ((report.total - report.processed) * (now - start.at)) / read;
  return end - due >= LEFT_AT_LEAST_MS ? due : end + LEFT_AT_LEAST_MS;
}

/**
 * A request's `stream`, with its reading reports kept back until the read has taken two seconds, counted from its first
 * report, and has another to go by its pace. This is the one place that decides so: whatever comes through is to be
 * shown. A server reports after each batch, which can take two seconds itself, so the newest report is let through on
 * time and not with the next one. Once one has been, the rest follow. A read never seems to go back, and one that ended
 * before it was shown is not shown at all.
 */
export async function* shownReading(stream: AsyncGenerator<StreamEvent>): AsyncGenerator<StreamEvent> {
  /** The newest report, until it is shown or no longer true. */
  let held: ReadingEvent | undefined;
  /** Undefined while nothing is being read. */
  let start: Start | undefined;
  /** When the newest report may be shown. */
  let due = 0;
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
      // Not below 0: Node prints a warning for a negative wait, into the terminal's screen.
      const result = await (held ? within(Math.max(0, due - performance.now()), next) : next);
      if (!result) {
        if (held) yield show(held);
        continue;
      }
      next = undefined;
      if (result.done) return;
      const ev = result.value;
      if (ev.type !== 'reading') {
        held = undefined;
        start = undefined;
        furthest = -1;
        isShown = false;
        yield ev;
        continue;
      }
      if (ev.processed <= furthest) continue;
      furthest = ev.processed;
      const now = performance.now();
      start ??= { at: now, processed: ev.processed };
      if (!isShown) due = showsFrom(start, ev, now);
      const isOver = ev.processed === ev.total;
      if (now >= due && (isShown || !isOver)) yield show(ev);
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
