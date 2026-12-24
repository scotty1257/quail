import { type ReactNode, useMemo, useState } from 'react';
import type { ListCard } from '../../../src/interaction/card';
import { type ListItemView, listView, TODO_GONE } from '../cards';
import { Check, WarningTriangle } from '../icons';
import type { CardClock } from '../weather';
import { CardFrame, CardHead, type CardSlot, LeftOut } from './CardFrame';

/** Ticks or unticks a todo in the owner's list; 'gone' when it was deleted since the card was drawn. */
export type TickTodo = (id: number, done: boolean) => Promise<'ok' | 'gone'>;

/** What was ticked on this card since it was drawn, by todo; 'gone' for one no longer on the list. */
type Ticks = ReadonlyMap<number, boolean | 'gone'>;

/** The card with the reader's own ticks on it. A todo he ticked is not the one quail just touched any more. */
function withTicks(card: ListCard, ticks: Ticks): ListCard {
  if (ticks.size === 0) return card;
  return {
    ...card,
    changed: card.changed !== undefined && ticks.has(card.changed) ? undefined : card.changed,
    items: card.items
      .filter((item) => ticks.get(item.id) !== 'gone')
      .map(({ done, ...item }) => ((ticks.get(item.id) ?? done) ? { ...item, done: true as const } : item)),
  };
}

/**
 * A todo's box: a tick box that can be pressed, or only its drawing with its state in words. One whose todo has `gone`
 * stays a box that does nothing, so the focus on it is not lost.
 */
function TodoBox({ item, gone, onTick }: { item: ListItemView; gone: boolean; onTick?: () => void }): ReactNode {
  const box = (
    <span className="card-tick" data-done={item.done ? '' : undefined} aria-hidden="true">
      {item.done && <Check />}
    </span>
  );
  if (onTick) {
    return (
      // biome-ignore lint/a11y/useSemanticElements: an input cannot hold the drawn box.
      <button
        type="button"
        className="card-tick-button"
        role="checkbox"
        aria-checked={item.done}
        aria-disabled={gone || undefined}
        aria-label={item.text}
        onClick={gone ? undefined : onTick}
      >
        {box}
      </button>
    );
  }
  return (
    <span className="card-tick-slot">
      {box}
      <span className="sr-only">{item.done ? 'Done: ' : 'To do: '}</span>
    </span>
  );
}

function TodoRow({ item, gone, onTick }: { item: ListItemView; gone: boolean; onTick?: () => void }): ReactNode {
  return (
    <li
      className="card-todo"
      data-done={item.done && !gone ? '' : undefined}
      data-changed={item.changed ? '' : undefined}
      data-gone={gone ? '' : undefined}
    >
      <TodoBox item={item} gone={gone} onTick={onTick} />
      <span className="card-todo-text">{item.text}</span>
      {gone ? (
        <span className="card-todo-gone" role="status">
          {TODO_GONE}
        </span>
      ) : (
        item.note && (
          <span className="card-todo-due" data-late={item.late ? '' : undefined}>
            {item.late && <WarningTriangle aria-hidden="true" />}
            {item.note}
          </span>
        )
      )}
    </li>
  );
}

/** A note or a memory: its words and the day it was saved. */
function SavedRow({ item }: { item: ListItemView }): ReactNode {
  return (
    <li className="card-saved" data-changed={item.changed ? '' : undefined}>
      <p className="card-saved-text">{item.text}</p>
      {item.note && <span className="tool-card-quiet">{item.note}</span>}
    </li>
  );
}

/**
 * The owner's todos, notes or memories. `onTick` makes a todo's box one he can press; without it the boxes are drawn
 * and do nothing. A tick shows at once and goes back if the engine refuses it; the box takes no second press while
 * the first is on its way.
 */
export function ListCardView({
  card,
  slot,
  clock,
  onTick,
}: {
  card: ListCard;
  slot: CardSlot;
  clock: CardClock;
  onTick?: TickTodo;
}): ReactNode {
  const [ticks, setTicks] = useState<Ticks>(new Map());
  const [asking, setAsking] = useState<ReadonlySet<number>>(new Set());
  const view = useMemo(() => listView(card, clock), [card, clock]);
  const now = useMemo(() => listView(withTicks(card, ticks), clock), [card, ticks, clock]);
  const drawn = new Map(now.items.map((item) => [item.id, item]));

  const tick = (item: ListItemView) => {
    if (!onTick || asking.has(item.id)) return;
    const put = (to: boolean | 'gone') => setTicks((was) => new Map(was).set(item.id, to));
    setAsking((was) => new Set(was).add(item.id));
    put(!item.done);
    void onTick(item.id, !item.done)
      .then(
        (said) => said === 'gone' && put('gone'),
        () => put(item.done),
      )
      .finally(() => setAsking((was) => new Set([...was].filter((id) => id !== item.id))));
  };

  return (
    <CardFrame name={view.title} slot={slot} foot={view.left && <LeftOut text={view.left} />}>
      <CardHead title={view.title} count={now.count} />
      {view.none && <p className="card-list-none">{view.none}</p>}
      <ul className="card-list">
        {view.items.map((given) => {
          const item = drawn.get(given.id) ?? given;
          if (card.of !== 'todos') return <SavedRow key={given.id} item={item} />;
          const gone = !drawn.has(given.id);
          return <TodoRow key={given.id} item={item} gone={gone} onTick={onTick ? () => tick(item) : undefined} />;
        })}
      </ul>
    </CardFrame>
  );
}
