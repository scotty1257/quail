import { type Key, useApp, useInput } from 'ink';
import { useLayoutEffect, useRef, useState } from 'react';
import { KeyPresses } from '../interaction/heldkey';

/** The keys over every box, as one held down outlives the box it closed. */
const presses = new KeyPresses();

/** Notes a key. Each box that listens notes the same one, which changes nothing. */
function noteKey(input: string, key: Key): void {
  // A busy moment joins repeats into one read ("yyy"), so a key is told by its last character.
  const name = input.at(-1) ?? Object.keys(key).find((flag) => key[flag as keyof Key]) ?? '';
  presses.note(name, performance.now());
}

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
  useInput(
    (input, key) => {
      noteKey(input, key);
      handler(input, key);
    },
    { isActive: active },
  );
  const [, setListening] = useState(false);
  useLayoutEffect(() => setListening(active), [active]);
}

/**
 * For a box that asks something: how long, in ms, `what` had been on screen when the last key went down, for
 * canAnswerApproval to tell an answer from a key typed ahead. -Infinity until Ink has written the frame that shows it.
 * Counting from the render or from the commit is too early: a frame waits its turn behind the last one (Ink writes at
 * most 30 a second), and one that took longer than the grace period to write had used it all up, so an Enter typed
 * before the box could be seen approved a command. A new `what` in the same box starts again. The layout effect runs
 * before any useKeyInput of the same frame starts to listen, whichever of them the box calls first.
 *
 * It counts to when the key went down, not to its latest repeat: the Enter that approved one command, held, went on to
 * approve the next ones as they appeared, unseen, and so did one pressed just too soon to answer. A key that came too
 * soon has to be let go and pressed again (LET_GO_MS).
 */
export function useShownFor(what: unknown): () => number {
  const { waitUntilRenderFlush } = useApp();
  const shown = useRef({ what, at: Number.POSITIVE_INFINITY });
  useLayoutEffect(() => {
    const frame = { what, at: Number.POSITIVE_INFINITY };
    shown.current = frame;
    waitUntilRenderFlush().then(
      () => {
        frame.at = performance.now();
      },
      () => {}, // the app is closing on an error: nothing is asked any more
    );
  }, [what, waitUntilRenderFlush]);
  return () => presses.down - shown.current.at;
}

/**
 * For a box that text is typed in: whether the last key has been down since before the box had the keys (`active`). The
 * Enter that opened the box or closed the one over it, held, must not go on to send what is in it: a command that was
 * to be edited first ran as it was, and a half-written message went out.
 */
export function useHeldSinceBefore(active: boolean): () => boolean {
  const since = useRef(Number.POSITIVE_INFINITY);
  useLayoutEffect(() => {
    since.current = active ? performance.now() : Number.POSITIVE_INFINITY;
  }, [active]);
  return () => presses.down < since.current;
}
