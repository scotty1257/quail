import { DropdownMenu, type DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { type MouseEvent, type PointerEvent, type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { type MenuPoint, rowMenuPoint, selectionAt } from '../rowmenu';

/** What a row spreads on its own element to hear its right-clicks. */
interface RowHandlers {
  onPointerDownCapture: (e: PointerEvent) => void;
  onContextMenu: (e: MouseEvent) => void;
}

/**
 * A row's ⋯ menu for a right-click anywhere on the row, opened at the pointer: the handlers for the row, and the menu
 * to draw inside it. `label` names the menu as the ⋯ button does, and `items` makes the ⋯ menu's own list, asked for
 * only once the menu has been opened, since a page can hold hundreds of rows.
 */
export function useRowMenu(label: string, items: () => DropdownMenuOption[]): { row: RowHandlers; menu: ReactNode } {
  // Each opening is a menu of its own: one that is still open lets the press that asks for the next one close it.
  const [opening, setOpening] = useState<MenuPoint & { nth: number }>();
  /** Whether the press now under way began on text that was selected before it. */
  const onSelection = useRef(false);
  const row: RowHandlers = {
    onPointerDownCapture: (e) => {
      onSelection.current = selectionAt(getSelection(), e.clientX, e.clientY);
    },
    onContextMenu: (e) => {
      const { clientX, clientY, target, defaultPrevented, nativeEvent } = e;
      const { pointerType } = nativeEvent as Partial<globalThis.PointerEvent>;
      const at = rowMenuPoint({ clientX, clientY, target, defaultPrevented, pointerType }, onSelection.current);
      onSelection.current = false;
      if (!at) return;
      e.preventDefault();
      // Safari selects the word under a right-click before it tells the page, for a menu that now doesn't open.
      if (selectionAt(getSelection(), clientX, clientY)) getSelection()?.removeAllRanges();
      setOpening((last) => ({ ...at, nth: (last?.nth ?? 0) + 1 }));
    },
  };
  return { row, menu: opening && <PointMenu key={opening.nth} at={opening} label={label} items={items()} /> };
}

/**
 * A menu hung from a point in the window. It is drawn shut and opened at once after: Astryx takes the focus into a menu
 * that opens, and not into one that is there open from the start.
 */
function PointMenu({ at, label, items }: { at: MenuPoint; label: string; items: DropdownMenuOption[] }): ReactNode {
  const [isOpen, setOpen] = useState(false);
  useLayoutEffect(() => setOpen(true), []);
  return (
    <DropdownMenu
      isMenuOpen={isOpen}
      onOpenChange={setOpen}
      aria-label={label}
      placement="below"
      alignment="start"
      items={items}
      renderTrigger={(trigger) => (
        <span ref={trigger.ref} id={trigger.id} className="row-menu-point" style={{ left: at.x, top: at.y }} />
      )}
    />
  );
}
