import type { ListCard } from '../../src/interaction/card';
import { type Connection, RequestError } from './connection';

/**
 * Ticks or unticks a todo in the owner's list. Resolves with the state the list has now, or 'gone' for a todo deleted
 * since the card was drawn; rejects when there was no answer or the engine could not do it.
 */
export type TickTodo = (id: number, done: boolean) => Promise<boolean | 'gone'>;

/** TickTodo by the engine's `todos.set`; what the transcript is given so the boxes of a list card can be pressed. */
export function tickTodo(connection: Pick<Connection, 'request'>): TickTodo {
  return async (id, done) => {
    try {
      return (await connection.request('todos.set', { id, done })).todo.done;
    } catch (e) {
      if (e instanceof RequestError && e.code === 'notFound') return 'gone';
      throw e;
    }
  };
}

/** What became of one todo since its card was made. */
export interface TodoTick {
  done: boolean | 'gone';
  /** The engine has not answered yet: `done` is what the page assumes. */
  asking?: true;
  /** Why the last tick was taken back, in a sentence or two for the owner. */
  problem?: string;
}

export type Ticks = ReadonlyMap<number, TodoTick>;

/** The sentence for a tick that was taken back. The change may have been saved when only the answer was lost. */
function tickProblem(e: unknown): string {
  const reason = e instanceof Error ? e.message.trim() : '';
  const said = reason && !/[.!?]$/.test(reason) ? `${reason}.` : reason;
  return ['Could not confirm the change.', said, 'Try again.'].filter(Boolean).join(' ');
}

/** The ticks of one card, for useSyncExternalStore: `read` is the same map until something changes. */
export class CardTicks {
  private ticks: Ticks = new Map();
  private readonly listeners = new Set<() => void>();

  readonly read = (): Ticks => this.ticks;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /**
   * Turns a todo from `was` to the other state at once, then to what the engine answers, or back when it has none.
   * One press of a row at a time: another while the first is on its way does nothing, nor does one on a todo that is
   * gone.
   */
  async toggle(id: number, was: boolean, tick: TickTodo): Promise<void> {
    const now = this.ticks.get(id);
    if (now?.asking || now?.done === 'gone') return;
    this.put(id, { done: !was, asking: true });
    try {
      this.put(id, { done: await tick(id, !was) });
    } catch (e) {
      this.put(id, { done: was, problem: tickProblem(e) });
    }
  }

  private put(id: number, tick: TodoTick): void {
    this.ticks = new Map(this.ticks).set(id, tick);
    for (const fn of this.listeners) fn();
  }
}

const byCard = new WeakMap<ListCard, CardTicks>();

/**
 * The ticks made on a card, kept beside the card and not in its view: a turn's steps fold when it ends, which draws
 * the card anew, and a todo ticked meanwhile must not look open again.
 */
export function ticksOf(card: ListCard): CardTicks {
  const kept = byCard.get(card) ?? new CardTicks();
  byCard.set(card, kept);
  return kept;
}
