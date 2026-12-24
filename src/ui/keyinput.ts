import { type Key, useApp, useInput } from 'ink';
import { useLayoutEffect, useRef, useState } from 'react';

/**
 * How long a key must have been quiet for its next press to be a new one. A terminal sends a held key as the same
 * bytes again and again, with nothing to say so: the first repeat comes about half a second after the press, unless
 * the Mac's keyboard settings say later, and the others many times a second.
 */
export const LET_GO_MS = 700;

/** The last key, when it went down and when it was last heard, over every box: a held key outlives the box it closed. */
let lastKey = { name: '', down: 0, heard: Number.NEGATIVE_INFINITY };

/** Notes a key. Each box that listens notes the same one, which changes nothing. */
function noteKey(input: string, key: Key): void {
  const now = Date.now();
  // A busy moment joins repeats into one read ("yyy"), so a key is told by its last character.
  const name = input.at(-1) ?? Object.keys(key).find((flag) => key[flag as keyof Key]) ?? '';
  const held = name === lastKey.name && now - lastKey.heard < LET_GO_MS;
  lastKey = { name, down: held ? lastKey.down : now, heard: now };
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
 * For a box that asks something: how long, in ms, `what` has been on screen, for canAnswerApproval to tell an answer
 * from a key typed ahead. -Infinity until Ink has written the frame that shows it. Counting from the render or from
 * the commit is too early: a frame waits its turn behind the last one (Ink writes at most 30 a second), and one that
 * took longer than the grace period to write had used it all up, so an Enter typed before the box could be seen
 * approved a command. A new `what` in the same box starts again. The layout effect runs before any useKeyInput of the
 * same frame starts to listen, whichever of them the box calls first.
 *
 * Also -Infinity for a key that has been held down since before that frame: the Enter that approved one command went
 * on to approve the next ones as they appeared, unseen. It has to be let go and pressed again (LET_GO_MS).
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
  return () => (lastKey.down < shown.current.at ? Number.NEGATIVE_INFINITY : Date.now() - shown.current.at);
}
