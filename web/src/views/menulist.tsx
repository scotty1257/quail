import type { ReactNode } from 'react';
import { scrollToShow } from '../slashmenu';

/*
 * The rows of a menu that a text field drives, as the composer's menu and the action search both show them: a listbox
 * whose keys stay in the field, which names the highlighted row with aria-activedescendant.
 */

/**
 * What a row says: its name, what it does in dimmed type, and at its right the key or the command for the same, or
 * where and when a conversation was.
 */
export interface MenuRowWords {
  /** What tells the row from another with the same words, where there can be one; left out, its words do. */
  id?: string;
  name: string;
  hint?: string;
  key?: string;
}

/** The id of the menu's row `i`, which the field names as the highlighted one. */
export const optionId = (menuId: string, i: number): string => `${menuId}-${i}`;

/**
 * The listbox itself. A section with a heading is a group the heading names; the rows are counted straight through the
 * sections. The pointer moves the highlight as the arrows do. It uses no hooks and is called as a function, so whoever
 * shows it has the rows in its own tree.
 */
export function menuList<Row>({
  id,
  label,
  sections,
  selected,
  words,
  onHover,
  onPick,
}: {
  /** The listbox's id; a row's is this, a dash and its place in the whole list, and a heading's has an h. */
  id: string;
  label: string;
  sections: readonly { heading?: string; rows: readonly Row[] }[];
  /** The highlighted row's place in the whole list. */
  selected: number;
  words: (row: Row) => MenuRowWords;
  onHover: (i: number) => void;
  onPick: (row: Row) => void;
}): ReactNode {
  const starts = sections.map((_, s) => sections.slice(0, s).reduce((n, section) => n + section.rows.length, 0));
  const option = (row: Row, i: number) => {
    const { id: own, name, hint, key } = words(row);
    return (
      // biome-ignore lint/a11y/useKeyWithClickEvents: the keys are the field's, which names this row with aria-activedescendant.
      <div
        key={own ?? `${name} ${key ?? ''}`}
        id={optionId(id, i)}
        role="option"
        tabIndex={-1}
        aria-selected={i === selected}
        className={i === selected ? 'menu-option menu-selected' : 'menu-option'}
        onClick={() => onPick(row)}
        onMouseMove={() => i !== selected && onHover(i)}
      >
        <span className="menu-name">{name}</span>
        {hint && <span className="menu-hint">{hint}</span>}
        {key && <span className="menu-key">{key}</span>}
      </div>
    );
  };
  return (
    <div role="listbox" id={id} aria-label={label}>
      {sections.map((section, s) => {
        const rows = section.rows.map((row, r) => option(row, starts[s] + r));
        if (!section.heading) return rows;
        // The heading names its group, and is hidden so it is not read again as a row of the list.
        return (
          // biome-ignore lint/a11y/useSemanticElements: a group of a listbox's options, which a fieldset is not.
          <div key={section.heading} role="group" aria-labelledby={`${id}-h${s}`}>
            <div id={`${id}-h${s}`} className="menu-heading" aria-hidden="true">
              {section.heading}
            </div>
            {rows}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Scrolls `list`, the box a menu's rows scroll in, to its highlighted row, with its group's heading when it is the
 * group's first. The menu scrolls itself (scrollToShow): scrollIntoView would scroll the page under it as well.
 */
export function showSelected(list: HTMLElement | null): void {
  const row = list?.querySelector<HTMLElement>('.menu-selected');
  if (!list || !row) return;
  const group = row.closest<HTMLElement>('[role="group"]');
  const from = group?.querySelector('[role="option"]') === row ? group : row;
  const box = list.getBoundingClientRect();
  // A dialog grows to its size as it opens: what is measured on screen then is smaller than what is scrolled.
  const scale = box.height / list.offsetHeight || 1;
  const inList = (y: number) => (y - box.top) / scale + list.scrollTop;
  const span = {
    top: inList(from.getBoundingClientRect().top),
    bottom: inList(row.getBoundingClientRect().bottom),
  };
  const pad = Number.parseFloat(window.getComputedStyle(list).paddingTop) || 0;
  list.scrollTop = scrollToShow(span, { scrollTop: list.scrollTop, height: list.clientHeight }, pad);
}
