import { Button } from '@astryxdesign/core/Button';
import { type ReactNode, useMemo, useRef, useState } from 'react';
import type { TableCard } from '../../../src/interaction/card';
import { type ColumnView, nextSort, type TableSort, tableView } from '../cards';
import { ArrowUp } from '../icons';
import { useSidewaysRoom } from '../usemore';
import { CardFrame, CardHead, type CardSlot, LeftOut } from './CardFrame';

/** A column's name, which sorts by it: once, the other way, then back to the tool's own order. */
function SortHeader({ column, onSort }: { column: ColumnView; onSort: () => void }): ReactNode {
  return (
    <th scope="col" data-look={column.look} aria-sort={column.sort}>
      <button type="button" className="card-sort-button" onClick={onSort}>
        <span className="card-sort-name">
          {column.label}
          <ArrowUp aria-hidden="true" />
        </span>
      </button>
    </th>
  );
}

/** A gap in a table: a dash to the eye, words to a screen reader. */
const NO_VALUE = (
  <>
    <span className="tool-card-quiet" aria-hidden="true">
      –
    </span>
    <span className="sr-only">No value</span>
  </>
);

/**
 * A table: its first rows, sorted by a press of a column's name. One wider than the card scrolls sideways, on a phone
 * with its first column held in place, and a long one opened whole scrolls under its header.
 */
export function TableCardView({ card, slot }: { card: TableCard; slot: CardSlot }): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const { more } = useSidewaysRoom(box);
  const [sort, setSort] = useState<TableSort | undefined>();
  const [open, setOpen] = useState(false);
  const view = useMemo(() => tableView(card, sort, open), [card, sort, open]);
  const toggle = () => {
    // The first rows are what a table folded back shows, not wherever it was scrolled to.
    if (open && box.current) box.current.scrollTop = 0;
    setOpen(!open);
  };
  const foot = (view.toggle || view.left) && (
    <>
      {view.toggle && <Button size="sm" variant="ghost" label={view.toggle} aria-expanded={open} onClick={toggle} />}
      <LeftOut text={view.left} />
    </>
  );
  return (
    <CardFrame name={view.name} slot={slot} foot={foot}>
      {view.title && <CardHead title={view.title} count={view.count} />}
      <section
        className="card-table"
        ref={box}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, and only a focused box scrolls by the keyboard.
        tabIndex={0}
        aria-label={`${view.name}, rows`}
        data-more={more ? '' : undefined}
        data-scrolls={view.scrolls ? '' : undefined}
      >
        <table>
          <thead>
            <tr>
              {view.columns.map((column, i) => (
                <SortHeader key={i} column={column} onSort={() => setSort(nextSort(card, sort, i))} />
              ))}
            </tr>
          </thead>
          <tbody>
            {view.rows.map((row, r) => (
              <tr key={r}>
                {row.map((cell, i) => (
                  <td key={i} data-look={view.columns[i].look}>
                    {i === 0 ? <span className="card-table-first">{cell ?? NO_VALUE}</span> : (cell ?? NO_VALUE)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </CardFrame>
  );
}
