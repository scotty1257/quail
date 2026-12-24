import { type ReactNode, useMemo, useSyncExternalStore } from 'react';
import type { ListCard } from '../../../src/interaction/card';
import { type ListItemView, listView, TODO_GONE } from '../cards';
import { Check, WarningTriangle } from '../icons';
import { type Ticks, type TickTodo, type TodoTick, TodoTicks, ticksOf } from '../ticks';
import type { CardClock } from '../weather';
import { CardFrame, CardHead, type CardSlot, LeftOut, LIST_ROLE } from './CardFrame';

/** The card with what became of its todos since. One the reader ticked last is not the one quail just touched any more. */
function withTicks(card: ListCard, ticks: Ticks): ListCard {
  if (ticks.size === 0) return card;
  const touched = card.changed === undefined ? undefined : ticks.get(card.changed);
  return {
    ...card,
    changed: touched?.done !== undefined && !touched.told ? undefined : card.changed,
    items: card.items
      .filter((item) => ticks.get(item.id)?.done !== 'gone')
      .map(({ done, ...item }) => ((ticks.get(item.id)?.done ?? done) ? { ...item, done: true as const } : item)),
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

/**
 * A todo's row. One whose box can be pressed always has its status, empty until a tick went wrong or the todo turned
 * out to be gone: a screen reader announces a change to an element it already knows, and may miss one that arrives
 * with its text. A todo found to be gone is announced on the card that was `pressed`; every other card that has it
 * shows the same words without a status, or they would be read out once for each. "Saving…" is there from the start
 * too, unseen, so its row keeps its shape when it shows.
 */
function TodoRow({
  item,
  gone,
  tick,
  pressed,
  onTick,
}: {
  item: ListItemView;
  gone: boolean;
  tick?: TodoTick;
  pressed: boolean;
  onTick?: () => void;
}): ReactNode {
  return (
    <li
      className="card-todo"
      data-done={item.done && !gone ? '' : undefined}
      data-changed={item.changed ? '' : undefined}
      data-gone={gone ? '' : undefined}
      data-saving={tick?.slow ? '' : undefined}
      aria-busy={tick?.waiting}
    >
      <TodoBox item={item} gone={gone} onTick={onTick} />
      <span className="card-todo-text">{item.text}</span>
      {!gone && item.note && (
        <span className="card-todo-due" data-late={item.late ? '' : undefined}>
          {item.late && <WarningTriangle aria-hidden="true" />}
          {item.note}
        </span>
      )}
      {onTick && (
        <>
          <span className="card-todo-saving">Saving…</span>
          <span className="card-todo-gone" role="status">
            {pressed && (gone ? TODO_GONE : tick?.problem)}
          </span>
          {gone && !pressed && <span className="card-todo-gone">{TODO_GONE}</span>}
        </>
      )}
    </li>
  );
}

/** For a card whose boxes can't be pressed, and for notes and memories, whose ids are not a todo's. */
const NO_TICKS = new TodoTicks(async () => 'gone');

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
 * and do nothing. A tick shows at once, then as the engine answers (TodoTicks).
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
  const kept = card.of === 'todos' && onTick ? ticksOf(onTick) : NO_TICKS;
  const ticks = useSyncExternalStore(kept.subscribe, kept.read, kept.read);
  const view = useMemo(() => listView(card, clock), [card, clock]);
  const now = useMemo(() => listView(withTicks(card, ticks), clock), [card, ticks, clock]);
  const drawn = new Map(now.items.map((item) => [item.id, item]));

  return (
    <CardFrame name={view.title} slot={slot} foot={view.left && <LeftOut text={view.left} />}>
      <CardHead title={view.title} count={now.count} />
      {view.none && <p className="card-list-none">{view.none}</p>}
      <ul className="card-list" role={LIST_ROLE}>
        {view.items.map((given) => {
          const item = drawn.get(given.id) ?? given;
          if (card.of !== 'todos') return <SavedRow key={given.id} item={item} />;
          const gone = !drawn.has(given.id);
          const tick = ticks.get(given.id);
          return (
            <TodoRow
              key={given.id}
              item={item}
              gone={gone}
              tick={tick}
              pressed={tick?.on === card}
              onTick={onTick && (() => void kept.toggle(item.id, item.done, card))}
            />
          );
        })}
      </ul>
    </CardFrame>
  );
}
