/** The least time between two drawings of what the model is writing: Ink puts at most 30 frames a second on the screen. */
export const LIVE_DRAW_MS = 33;

/**
 * The most rows of an unfinished block that are on the screen while the model writes it: a few screens' worth. Ink
 * keeps thousands of the texts it laid out last, each whole: 240 KB written over half a minute took 200 MB more.
 */
export const LIVE_ROWS = 200;

/** The last `max` rows of rendered text. */
export function lastRows(rendered: string, max: number): string {
  let from = rendered.length;
  for (let rows = 0; rows < max && from >= 0; rows++) from = from ? rendered.lastIndexOf('\n', from - 1) : -1;
  return from < 0 ? rendered : rendered.slice(from + 1);
}

/** Draws the live end of a turn, at once or soon. */
export interface LiveDrawing {
  /** Draw within LIVE_DRAW_MS, once for every call until then. */
  soon(): void;
  /** Draw now, in place of what `soon` was going to. */
  now(): void;
  /** Draw nothing more of what `soon` asked for. */
  stop(): void;
}

/**
 * Calls `draw`, which shows the text so far, at most once per LIVE_DRAW_MS. Every word used to set React's state to its
 * own copy of the whole answer. When words come faster than the screen draws, those copies wait in line: 120 KB took
 * 1 GB of memory, and 480 KB ran out.
 */
export function drawSoon(draw: () => void): LiveDrawing {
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
      timer ??= setTimeout(now, LIVE_DRAW_MS);
    },
    now,
    stop,
  };
}
