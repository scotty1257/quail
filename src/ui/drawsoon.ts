/** The least time between two drawings of what the model is writing: Ink puts at most 30 frames a second on the screen. */
export const LIVE_DRAW_MS = 33;

/** Draws the live end of a turn, at once or soon. */
export interface LiveDrawing {
  /** Draw within the pause, once for every call until then. */
  soon(): void;
  /** Draw now, in place of what `soon` was going to. */
  now(): void;
  /** Draw nothing more of what `soon` asked for. */
  stop(): void;
}

/**
 * Calls `draw`, which shows the text so far, at most once per `pause()` ms, asked each time. Every word used to set
 * React's state to its own copy of the whole answer. When words come faster than the screen draws, those copies wait in
 * line: 120 KB took 1 GB of memory, and 480 KB ran out.
 */
export function drawSoon(draw: () => void, pause: () => number = () => LIVE_DRAW_MS): LiveDrawing {
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const now = () => {
    stop();
    draw();
  };
  return {
    soon() {
      timer ??= setTimeout(now, pause());
    },
    now,
    stop,
  };
}
