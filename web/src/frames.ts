/**
 * How far apart two draws of streaming text are, at the least. Each costs the browser style, layout and paint whatever
 * the page's own code does, so on a 120 Hz screen a draw per token kept it twice as busy as one per 33 ms; words fade
 * in over 200 ms, so nobody sees the difference.
 */
const APART_MS = 33;

/**
 * How long a change waits for a frame before it is drawn without one. A hidden or covered window draws no frames, and
 * it still has to keep up (showing it again must not find a backlog), but four times a second is plenty for a page
 * nobody sees.
 */
const NO_FRAME_MS = 250;

/** One piece of work that many changes ask for and one frame does. */
export interface OncePerFrame {
  /** Runs the work before a frame is drawn, once however often it is asked for until then. */
  soon(): void;
  /** Runs it now, in place of a run still waiting. */
  now(): void;
}

/**
 * Runs `work` at most once per frame drawn, and at most once every APART_MS. Where there are no frames at all (the
 * tests' Node) every ask runs it at once.
 */
export function oncePerFrame(work: () => void): OncePerFrame {
  let cancel: (() => void) | undefined;
  let ranAt = Number.NEGATIVE_INFINITY;
  const now = () => {
    cancel?.();
    cancel = undefined;
    ranAt = performance.now();
    work();
  };
  const soon = () => {
    if (cancel) return;
    if (typeof requestAnimationFrame !== 'function') return now();
    let frame: number | undefined;
    const ask = () => {
      frame = requestAnimationFrame(now);
    };
    const wait = APART_MS - (performance.now() - ranAt);
    const apart = wait > 0 ? setTimeout(ask, wait) : undefined;
    if (apart === undefined) ask();
    const noFrame = setTimeout(now, NO_FRAME_MS);
    cancel = () => {
      clearTimeout(apart);
      clearTimeout(noFrame);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  };
  return { soon, now };
}
