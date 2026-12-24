import { type Key, useInput } from 'ink';
import { useLayoutEffect, useState } from 'react';

/**
 * Ink's useInput for everything in quail that takes keys: a box has them from the moment its frame is on screen.
 *
 * On its own, useInput starts and stops listening in passive effects, which React runs a turn of the event loop after
 * the frame is written. A key that came in between went to the box the frame had just replaced, so Enter and the
 * arrows were lost and text was typed into the prompt behind a panel (#345). Setting state in a layout effect makes
 * React update once more before it lets go of the event loop, and it runs every waiting passive effect first: the new
 * box is listening, and the old one has stopped, before another key can be read.
 *
 * Ink's usePaste listens in the same way, and is covered as long as its box also takes keys through this hook.
 */
export function useKeyInput(handler: (input: string, key: Key) => void, o: { isActive?: boolean } = {}): void {
  const active = o.isActive ?? true;
  useInput(handler, { isActive: active });
  const [, setListening] = useState(false);
  useLayoutEffect(() => setListening(active), [active]);
}
