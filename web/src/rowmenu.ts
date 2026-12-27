/**
 * A right-click on a conversation's row, which opens the row's own ⋯ menu where the pointer is (views/RowMenu.tsx).
 * Which clicks are the row's is decided here, so a test can ask without a page.
 */

/** A place in the window, in CSS pixels. */
export interface MenuPoint {
  x: number;
  y: number;
}

/** What is read of a `contextmenu` event. Safari's names no pointer. */
type RightClick = Pick<MouseEvent, 'clientX' | 'clientY' | 'defaultPrevented'> & {
  target: unknown;
  pointerType?: string;
};

/** Where a right-click in a row is not the row's: its rename form, and the menu itself, which is drawn inside it. */
const NOT_THE_ROWS = 'form, [role="menu"]';

/**
 * Where the row's menu opens for a right-click, or undefined to leave the click to the browser's menu, or the app's
 * (electron/contextmenu.ts): text the owner had selected (`onSelection`) is there to be copied, and a field to be
 * pasted into. So is a long press on a touch screen, which starts a scroll or the browser's own link menu, and there
 * the row's ⋯ always shows. The keyboard's menu key has no place, so its menu hangs from what has the focus.
 */
export function rowMenuPoint(e: RightClick, onSelection: boolean): MenuPoint | undefined {
  if (e.defaultPrevented || onSelection || e.pointerType === 'touch') return undefined;
  const target = e.target as Pick<Element, 'closest' | 'getBoundingClientRect'> | null;
  if (!target || target.closest(NOT_THE_ROWS)) return undefined;
  if (e.clientX !== 0 || e.clientY !== 0) return { x: e.clientX, y: e.clientY };
  const { left, bottom } = target.getBoundingClientRect();
  return { x: left, y: bottom };
}

/** Whether selected text is drawn at this place in the window. */
export function selectionAt(selection: Selection | null, x: number, y: number): boolean {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  return [...selection.getRangeAt(0).getClientRects()].some(
    (box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom,
  );
}
