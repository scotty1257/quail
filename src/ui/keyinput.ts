import { type Key, useApp, useInput } from 'ink';
import { useLayoutEffect, useRef, useState } from 'react';
import { type KeyPace, KeyPresses, type Told, UNKNOWN_PACE } from '../interaction/heldkey';
import { stoodStill, watchStill } from './awake';

/** The keys over every box, as one held down outlives the box it closed. */
const presses = new KeyPresses();

/** Sets how the keyboard repeats a held key, once it is known (readKeyPace). Undefined: it isn't. */
export function setKeyPace(pace: KeyPace | undefined): void {
  presses.pace = pace ?? UNKNOWN_PACE;
}

/** Since when the screen has been quail's: Infinity while another program has the terminal (see whileAway). */
let screenSince = Number.NEGATIVE_INFINITY;

/**
 * Runs `away`, which hands the terminal to another program and takes it back. What is typed before quail has drawn its
 * boxes again can't answer them, nor send what is in them: `fg` and a second Enter approved a call that was waiting,
 * unseen, or sent a half-written message.
 */
export async function whileAway(away: () => Promise<void>): Promise<void> {
  screenSince = Number.POSITIVE_INFINITY;
  try {
    await away();
  } finally {
    screenSince = clock();
  }
}

/**
 * The key a read of the terminal ends in. A busy moment joins the keys of a while into one read, and then the time says
 * nothing: only one key, again and again ("yyy"), is that key held down, and a key after others ("gam\r") was pressed.
 */
function lastKey(input: string, key: Key): { name: string; told?: Told } {
  // Two Escapes in one read come from Ink as an Escape with Option, which sends the same.
  if (key.escape) return { name: 'escape', told: key.meta ? 'repeat' : undefined };
  const keys = [...input];
  const name = keys.at(-1) ?? Object.keys(key).find((flag) => key[flag as keyof Key]) ?? '';
  if (keys.length < 2) return { name };
  return { name, told: keys.every((k) => k === name) ? 'repeat' : 'new' };
}

/**
 * The time by which keys and boxes are told apart: performance.now() less what quail stood still. A single repeat read
 * after a stop of 0.3 s came too late for a repeat, counted as a new press and allowed the next command.
 *
 * It never goes back. While quail stands still it is the difference of two clocks, which varies by microseconds, and a
 * key read right after its box opened looked older than the box: what was typed there was lost.
 */
function clock(): number {
  latest = Math.max(latest, performance.now() - stoodStill());
  return latest;
}
let latest = 0;

/** The key noted in this turn of the event loop. */
let noted: string | undefined;

/** Notes a key once, though each box that listens hears of it: Ink tells them all before anything else runs. */
function noteKey(name: string, told?: Told): void {
  if (name === noted) return;
  noted = name;
  queueMicrotask(() => {
    noted = undefined;
  });
  presses.note(name, clock(), told);
  watchStill();
}

/** Notes a paste, for a box that takes one: whatever key comes after it was pressed after it. */
export const notePaste = (): void => noteKey('paste', 'new');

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
      const { name, told } = lastKey(input, key);
      noteKey(name, told);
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
 * soon has to be let go and pressed again.
 */
export function useShownFor(what: unknown): () => number {
  const { waitUntilRenderFlush } = useApp();
  const shown = useRef({ what, at: Number.POSITIVE_INFINITY });
  useLayoutEffect(() => {
    const frame = { what, at: Number.POSITIVE_INFINITY };
    shown.current = frame;
    waitUntilRenderFlush().then(
      () => {
        frame.at = clock();
      },
      () => {}, // the app is closing on an error: nothing is asked any more
    );
  }, [what, waitUntilRenderFlush]);
  return () => presses.down - Math.max(shown.current.at, screenSince);
}

/**
 * For a box that text is typed in: whether the last key has been down since before the box had the keys (`active`). The
 * key that opened the box or closed the one over it, held, must not go on in it. Enter sent what was there: a command
 * that was to be edited first ran as it was, and a half-written message went out. An `e` or a digit was typed into the
 * command (`rm -rf build1eee`).
 *
 * With `typing` the key only adds to the text. One typed right after `fg`, before quail has drawn the box again, may do
 * that: the box shows it. An Enter may not send what nobody could see (whileAway).
 */
export function useHeldSinceBefore(active: boolean): (key?: { typing?: boolean }) => boolean {
  const since = useRef(Number.POSITIVE_INFINITY);
  useLayoutEffect(() => {
    since.current = active ? clock() : Number.POSITIVE_INFINITY;
  }, [active]);
  return ({ typing = false } = {}) => presses.down < (typing ? since.current : Math.max(since.current, screenSince));
}
