import { type RefObject, useLayoutEffect, useRef } from 'react';
import { coarsePointer } from './viewport';

/*
 * Where the keyboard's focus goes when the control that had it goes away: a form closes, a card is answered, a row is
 * removed. The browser drops such a focus on the page itself, so the next Tab starts from the top and typing goes
 * nowhere. The part that goes away hands the focus on, and only when it held it: whoever has moved on is left alone.
 */

/** What can take the focus next, looked up once the part has gone; nothing when there is no such control. */
export type Next = () => HTMLElement | null | undefined;

/** A part of the page as a ref holds it. */
type Part = RefObject<HTMLElement | null>;

/** The conversation's message box, where the owner's next words go: what takes over when there is nothing nearer. */
export const messageBox: Next = () => document.querySelector<HTMLElement>('.composer-text');

/**
 * Keeps an Enter that is held down to the control it was pressed on. The browser sends its repeats to whatever has the
 * focus, so when that control hands the focus on, the rest of the press would add lines to an editor, send a form
 * again, or press a button the owner has not read.
 */
export function keepHeldEnter(page: Pick<Window, 'addEventListener'>): void {
  let pressedOn: EventTarget | null = null;
  page.addEventListener(
    'keydown',
    (key) => {
      if (key.key !== 'Enter') return;
      if (!key.repeat) pressedOn = key.target;
      else if (key.target !== pressedOn) {
        key.preventDefault();
        // A handler that acts on Enter itself (a model picker's, the terminal's) would not look at that.
        key.stopImmediatePropagation();
      }
    },
    true,
  );
}

/** The first field of a form, for an error about what was typed in it. */
export const firstField =
  (form: Part): Next =>
  () =>
    form.current?.querySelector<HTMLElement>('input, textarea');

/**
 * Gives a dropped focus to `next`. Does nothing when something has the focus, unless that is `leaving`, a control that
 * is still drawn but on its way out. On a touch screen a text field is passed over: the on-screen keyboard would rise
 * after a tap that asked for no such thing.
 */
export function takeOver(next: Next, leaving?: Element): void {
  const now = document.activeElement;
  if (now && now !== document.body && now !== leaving) return;
  const to = next();
  if (!to?.isConnected || (coarsePointer() && to.matches('input, textarea'))) return;
  to.focus();
}

/**
 * Hands the focus from `part`, which is about to go, to `next`, once the page has been redrawn: a form that opens in
 * the part's place takes the focus itself, and keeps it.
 */
export function handOn(part: HTMLElement | null, next: Next): void {
  const held = document.activeElement;
  if (held && part?.contains(held)) queueMicrotask(() => takeOver(next, held));
}

/**
 * For the component that goes away: when it leaves the page holding the focus, `next` takes it. `gone` is for a part
 * that stays drawn but can no longer be used (an answered card, `inert` until its answer lands).
 */
export function useFocusAfter(part: Part, next: Next, gone = false): void {
  const latest = useRef(next);
  latest.current = next;
  // The cleanup runs as `gone` turns true and as the component goes, both before the browser drops the focus.
  useLayoutEffect(() => {
    if (gone) return;
    return () => handOn(part.current, () => latest.current());
  }, [part, gone]);
}

/**
 * Puts the caret after the text of the box in `part` as it opens, and scrolls a long text there. The browser opens a
 * box at the start of its text; the owner goes on from the end of it, as in the terminal.
 */
export function useCaretAtEnd(part: Part): void {
  useLayoutEffect(() => {
    const box = part.current?.querySelector('textarea');
    if (!box) return;
    box.setSelectionRange(box.value.length, box.value.length);
    box.scrollTop = box.scrollHeight;
  }, [part]);
}

/** The rows that can take over from `row`, nearest first: the ones after it, then back up from it. */
export function neighbours<T>(row: T, rows: readonly T[]): T[] {
  const at = rows.indexOf(row);
  return at < 0 ? [...rows] : [...rows.slice(at + 1), ...rows.slice(0, at).reverse()];
}

/**
 * The controls in `place` that can be seen, since a closed dialog or panel keeps its own in the page, hidden. Those
 * marked `data-aside` (a card's egg) are left out: the focus goes past them to what a card is for.
 */
const controlsIn = (place: ParentNode) =>
  [...place.querySelectorAll<HTMLElement>('a[href], button:not([data-aside]), input, textarea, summary')].filter(
    (control) => control.checkVisibility({ visibilityProperty: true }),
  );

/**
 * What takes the focus from the Retry of a failed load, which goes once the load works: the first control that came
 * with what was loaded, or the nearest one there was when nothing did. Looked for in the page itself, so a sidebar
 * that loads at the same time never takes it.
 */
export function useFirstLoaded(retry: Part): Next {
  const next = useRef<Next>(() => null);
  useLayoutEffect(
    () => () => {
      const gone = retry.current;
      if (!gone) return;
      const place = gone.closest('[role="main"]') ?? document;
      const before = controlsIn(place);
      next.current = () => {
        const now = controlsIn(place);
        return now.find((c) => !before.includes(c)) ?? neighbours(gone, before).find((c) => now.includes(c));
      };
    },
    [retry],
  );
  return () => next.current();
}

/**
 * For a row of a list: when it is removed holding the focus, the first button of its nearest neighbour takes it, so
 * the keyboard stays where the work is and the next Enter opens or edits something, and never removes a second row.
 * The page's rows of one kind, across its lists, carry the same `data-row`; `last`, when given, takes the focus once
 * none is left. A button marked `data-aside` (a card's egg) stands before the row's own and is passed over. `under` is what the row has open beneath it (a form), in an element of its own.
 */
export function useFocusAfterRow(row: Part, last: Next = () => null, under?: Part): void {
  const latest = useRef(last);
  latest.current = last;
  useLayoutEffect(
    () => () => {
      const gone = row.current;
      const held = [gone, under?.current].find((part) => part?.contains(document.activeElement));
      if (!gone || !held) return;
      const rows = document.querySelectorAll<HTMLElement>(`[data-row="${gone.dataset.row}"]`);
      const others = neighbours(gone, [...rows]);
      const button = (r: HTMLElement) =>
        r.isConnected ? r.querySelector<HTMLElement>('button:not([data-aside])') : null;
      handOn(held, () => others.map(button).find((b) => b) ?? latest.current());
    },
    [row, under],
  );
}
