import { DropdownMenu, type DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import {
  createContext,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { MoreHoriz } from '../icons';
import { type MenuPoint, rowMenuPoint, selectionAt } from '../rowmenu';

/** Holds the rows a menu is in as they are; what it returns lets them go. */
type HoldRows = () => () => void;

const RowsHold = createContext<HoldRows | undefined>(undefined);

/**
 * Draws a list of conversations from `rows`, and keeps it as it is while the menu of one of them is open. The engine's
 * news reorders these lists at any time, and a menu goes with its row: React moves a row by taking it out of the page
 * for a moment, which shuts the menu, and one that goes under another heading is drawn anew. The keyboard would be
 * nowhere then, and the Escape meant for the menu would decline an approval that waits.
 */
export function SteadyRows<T>({ rows, children }: { rows: T; children: (rows: T) => ReactNode }): ReactNode {
  const [held, setHeld] = useState<{ rows: T }>();
  const shown = held ? held.rows : rows;
  const drawn = useRef(shown);
  useLayoutEffect(() => {
    drawn.current = shown;
  }, [shown]);
  /** How many menus are open: a right-click opens the next one before the last has gone. */
  const menus = useRef(0);
  const hold = useCallback(() => {
    menus.current++;
    setHeld((last) => last ?? { rows: drawn.current });
    return () => {
      menus.current--;
      if (menus.current === 0) setHeld(undefined);
    };
  }, []);
  return <RowsHold.Provider value={hold}>{children(shown)}</RowsHold.Provider>;
}

/** Keeps the list this row is in as it is while the row's menu is open. */
function useRowsHeld(isOpen: boolean): void {
  const hold = useContext(RowsHold);
  useEffect(() => (isOpen ? hold?.() : undefined), [isOpen, hold]);
}

/**
 * A row's ⋯: a quiet icon button that opens its menu. `className` shows it only while the row is pointed at or has the
 * keyboard (app.css).
 */
export function RowMore({
  label,
  className,
  items,
}: {
  label: string;
  className: string;
  items: DropdownMenuOption[];
}): ReactNode {
  const [isOpen, setOpen] = useState(false);
  useRowsHeld(isOpen);
  return (
    <DropdownMenu
      isMenuOpen={isOpen}
      onOpenChange={setOpen}
      placement="below"
      alignment="end"
      items={items}
      renderTrigger={(trigger) => (
        <IconButton
          className={className}
          variant="ghost"
          size="sm"
          label={label}
          icon={<Icon icon={MoreHoriz} />}
          {...trigger}
        />
      )}
    />
  );
}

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
  useRowsHeld(isOpen);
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
