import { Popover } from '@astryxdesign/core/Popover';
import { Fragment, type ReactNode, type RefObject, useState } from 'react';
import { followOpen, MENU_HEIGHT, MENU_WIDTH, menuPlacement, menuRoom, NEVER_OPENED } from '../modelpicker';

/** Where the menu opens and how tall it may be, read from its button's place in the window as it opens. */
function placeMenu(anchor: HTMLElement | null, wanted: number): { placement: 'above' | 'below'; height: number } {
  const viewport = typeof innerHeight === 'number' ? innerHeight : 0;
  if (!anchor || viewport === 0) return { placement: 'below', height: wanted };
  const box = anchor.getBoundingClientRect();
  const placement = menuPlacement(box, viewport, wanted);
  return { placement, height: menuRoom(box, viewport, placement, wanted) };
}

/**
 * A large menu at the button that opens it: the model picker, and the context's breakdown. It opens below the button
 * when there is room, else above (the composer sits at the window's bottom), and is never taller than the room on
 * that side: its contents scroll. Astryx's Popover owns the toggle on the button, so one press opens it and the next
 * closes it; the page hears both through `onOpen` and `onClose`. Escape, a press outside and a pick close it, and the
 * focus goes back to the button. Its contents mount afresh at each opening, and stay while it shuts (followOpen).
 */
export function MenuPopover({
  open,
  onClose,
  onOpen,
  anchorRef,
  enabled = true,
  label,
  alignment = 'start',
  height = MENU_HEIGHT,
  hasAutoFocus,
  children,
}: {
  open: boolean;
  onClose: () => void;
  onOpen: () => void;
  /** The button the menu opens at, which toggles it and takes the focus back when it closes. */
  anchorRef: RefObject<HTMLElement | null>;
  /** False while the button must open nothing (a slash command's question is showing). */
  enabled?: boolean;
  /** What the menu is, for a screen reader. */
  label: string;
  /** Which edge of the button the menu lines up with. */
  alignment?: 'start' | 'end';
  /** How tall it is in pixels where there is room. */
  height?: number;
  /** Whether opening it moves the focus to its first control. */
  hasAutoFocus: boolean;
  /** Draws the contents; `onEscape` closes the menu and gives the focus back to the button. */
  children: (onEscape: () => void) => ReactNode;
}): ReactNode {
  const [shown, setShown] = useState(() => followOpen(NEVER_OPENED, open));
  // Set while rendering, not in an effect, so a new opening's contents are there when the menu opens.
  if (shown.open !== open) setShown(followOpen(shown, open));
  // Read at every render, not only once open: Popover's own toggle shows the layer in the press, before the page hears
  // of it, so the side it opens on must already be right. One box read per render is cheap.
  const { placement, height: room } = placeMenu(anchorRef.current, height);
  const onEscape = () => {
    onClose();
    anchorRef.current?.focus();
  };
  return (
    <Popover
      anchorRef={anchorRef as RefObject<HTMLElement>}
      isOpen={open}
      onOpenChange={(isOpen) => (isOpen ? onOpen() : onClose())}
      isEnabled={enabled}
      placement={placement}
      alignment={alignment}
      width={MENU_WIDTH}
      padding={0}
      role="dialog"
      isModal={false}
      label={label}
      hasAutoFocus={hasAutoFocus}
      content={
        // A set height, not a cap: contents that shrink (a filter that leaves three rows) must not shrink the menu,
        // which above its button would move what the pointer is on.
        <div className="model-menu-body" style={{ height: `${room}px` }}>
          {shown.opening > 0 && <Fragment key={shown.opening}>{children(onEscape)}</Fragment>}
        </div>
      }
    />
  );
}
