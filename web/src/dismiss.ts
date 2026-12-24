import { isImeKeyEvent } from '@astryxdesign/core/utils';

/**
 * The two ways out of a card that waits in the page without being a modal dialog (a slash command's question in the
 * dock): Escape wherever the focus is, and a press outside the card. Kept out of React so a test can drive it.
 */

/** Where the listeners go: the window, or a stand-in in a test. */
export type DismissTarget = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

/**
 * Calls `onDismiss` for an Escape, and when `presses` is set for a press that both starts and ends outside the card.
 * `inside` says whether a node is the card or in it. Returns what stops the watching.
 *
 * A press is the primary button going down and coming up, so a drag out of the card (selecting its text) is not one,
 * a touch the page takes as a scroll ends in pointercancel and is not one, and neither is a release whose press came
 * before the card was there. Escape stands down when something nearer the key has claimed it with preventDefault:
 * Astryx's layer stack closing a menu or a dialog, or the composer closing its own menu. An Escape that ends an input
 * method's composition belongs to the input method, and one that only repeats while the key is held to what the press
 * was for: a menu, or the question before this one.
 */
export function watchDismiss(o: {
  target: DismissTarget;
  inside: (node: EventTarget | null) => boolean;
  presses: boolean;
  onDismiss: () => void;
}): () => void {
  let startedOutside = false;
  const isPrimary = (e: Event) => (e as PointerEvent).button === 0;

  const onDown = (e: Event) => {
    startedOutside = isPrimary(e) && !o.inside(e.target);
  };
  const onUp = (e: Event) => {
    const pressedOutside = startedOutside && isPrimary(e) && !o.inside(e.target);
    startedOutside = false;
    if (pressedOutside) o.onDismiss();
  };
  const onCancel = () => {
    startedOutside = false;
  };
  const onKey = (e: Event) => {
    const key = e as KeyboardEvent;
    if (key.key !== 'Escape' || key.defaultPrevented || isImeKeyEvent(key) || key.repeat) return;
    o.onDismiss();
  };

  // The presses are read on the way down, so a control that stops them from bubbling is still a press on the page.
  const pointer: [string, (e: Event) => void][] = o.presses
    ? [
        ['pointerdown', onDown],
        ['pointerup', onUp],
        ['pointercancel', onCancel],
      ]
    : [];
  // The option is spelled as an object: Node 22's EventTarget ignores a bare `true` in removeEventListener, so the
  // listener stayed on under test there (CI), though every browser takes either spelling.
  const capture = { capture: true };
  for (const [type, listener] of pointer) o.target.addEventListener(type, listener, capture);
  // The key is read last, on its way up, after everything that may claim it.
  o.target.addEventListener('keydown', onKey);
  return () => {
    for (const [type, listener] of pointer) o.target.removeEventListener(type, listener, capture);
    o.target.removeEventListener('keydown', onKey);
  };
}
