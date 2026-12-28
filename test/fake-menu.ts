import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { createElement, Fragment, type ReactNode, useRef } from 'react';

/** What the stand-in reads of an item. */
interface Item {
  id?: string;
  label?: string;
  href?: string;
  isDisabled?: boolean;
  onClick?: () => void;
}

/**
 * A stand-in for Astryx's DropdownMenu, whose own layer needs a layout the fake document doesn't have. Its trigger
 * opens and shuts it; while it is open its items are buttons, or links, after the trigger. Choosing one shuts it and
 * puts the focus on the trigger before the item acts, as Astryx does. For a test file that presses menu items:
 * vi.mock('@astryxdesign/core/DropdownMenu', () => import('./fake-menu')).
 */
export function DropdownMenu({
  items,
  isMenuOpen,
  onOpenChange,
  renderTrigger,
}: {
  items: DropdownMenuOption[];
  isMenuOpen: boolean;
  onOpenChange: (open: boolean) => void;
  renderTrigger: (trigger: object) => ReactNode;
}): ReactNode {
  const trigger = useRef<HTMLElement>(null);
  const choose = (item: Item) => () => {
    onOpenChange(false);
    trigger.current?.focus();
    item.onClick?.();
  };
  const drawn = (item: Item, i: number) =>
    item.label &&
    createElement(
      item.href ? 'a' : 'button',
      { key: item.id ?? i, role: 'menuitem', href: item.href, disabled: item.isDisabled, onClick: choose(item) },
      item.label,
    );
  return createElement(
    Fragment,
    null,
    renderTrigger({ ref: trigger, id: undefined, onClick: () => onOpenChange(!isMenuOpen) }),
    isMenuOpen && (items as Item[]).map(drawn),
  );
}
