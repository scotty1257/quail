import { type Key, useApp, useInput } from 'ink';
import { useLayoutEffect, useRef, useState } from 'react';

/**
 * Ink's useInput for everything in quail that takes keys: a box has them from the moment its frame is on screen.
 *
 * On its own, useInput starts and stops listening in passive effects, which React runs a turn of the event loop after
 * the frame is written. A key that came in between went to the box the frame had just replaced, so Enter and the
 * arrows were lost and text was typed into the prompt behind a panel (#345). Setting state in a layout effect makes
 * React update once more before it lets go of the event loop, and it runs every waiting passive effect first: the new
 * box is listening, and the old one has stopped, before another key can be read. A box that closes with nothing else
 * starting to listen sets no such state, so it can still get a key in that turn.
 *
 * Listening is not the same as being seen: Ink may write the frame a moment later, and a slow terminal later still. A
 * box that a key typed ahead must not answer asks useShownFor.
 *
 * Ink's usePaste listens in the same way, and is covered as long as its box also takes keys through this hook.
 */
export function useKeyInput(handler: (input: string, key: Key) => void, o: { isActive?: boolean } = {}): void {
  const active = o.isActive ?? true;
  useInput(handler, { isActive: active });
  const [, setListening] = useState(false);
  useLayoutEffect(() => setListening(active), [active]);
}

/**
 * For a box that asks something: how long, in ms, `what` has been on screen, for canAnswerApproval to tell an answer
 * from a key typed ahead. -Infinity until Ink has written the frame that shows it. Counting from the render or from
 * the commit is too early: a frame waits its turn behind the last one (Ink writes at most 30 a second), and one that
 * took longer than the grace period to write had used it all up, so an Enter typed before the box could be seen
 * approved a command. A new `what` in the same box starts again. The layout effect runs before any useKeyInput of the
 * same frame starts to listen, whichever of them the box calls first.
 */
export function useShownFor(what: unknown): () => number {
  const { waitUntilRenderFlush } = useApp();
  const shown = useRef({ what, at: Number.POSITIVE_INFINITY });
  useLayoutEffect(() => {
    const frame = { what, at: Number.POSITIVE_INFINITY };
    shown.current = frame;
    waitUntilRenderFlush().then(
      () => {
        frame.at = Date.now();
      },
      () => {}, // the app is closing on an error: nothing is asked any more
    );
  }, [what, waitUntilRenderFlush]);
  return () => Date.now() - shown.current.at;
}
