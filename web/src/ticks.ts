import { readCardDisplay } from '../../src/interaction/card';
import { type Connection, type EventFrame, RequestError } from './connection';

/**
 * Ticks or unticks a todo in the owner's list. Resolves with the state the list has now, or 'gone' for a todo deleted
 * since the card was drawn; rejects when there was no answer or the engine could not do it.
 */
export type TickTodo = (id: number, done: boolean) => Promise<boolean | 'gone'>;

/** The page's one TickTodo for each connection: its ticks hold for as long as the page is open. */
const byConnection = new WeakMap<object, TickTodo>();

/** TickTodo by the engine's `todos.set`; what the transcript is given so the boxes of a list card can be pressed. */
export function tickTodo(connection: Pick<Connection, 'request' | 'onEvent'>): TickTodo {
  const known = byConnection.get(connection);
  if (known) return known;
  const tick: TickTodo = async (id, done) => {
    try {
      return (await connection.request('todos.set', { id, done })).todo.done;
    } catch (e) {
      if (e instanceof RequestError && e.code === 'notFound') return 'gone';
      throw e;
    }
  };
  byConnection.set(connection, tick);
  const ticks = ticksOf(tick);
  connection.onEvent((frame) => ticks.heard(frame));
  return tick;
}

/** What the page knows of a todo the reader pressed, which every card that has the todo shows. */
export interface TodoTick {
  done: boolean | 'gone';
  /** When that became known, in milliseconds since 1970: a card made later knows better. */
  at: number;
  /** Set while the engine has not answered: `done` is what the page assumes, and this what it goes back to. */
  was?: boolean;
  /** The answer is taking long enough to say so. */
  slow?: true;
  /** Why the last tick was taken back, in a sentence or two for the owner. */
  problem?: string;
  /** It is what a later card said, not the reader's own tick. */
  told?: true;
}

export type Ticks = ReadonlyMap<number, TodoTick>;

/** How long a tick waits for its answer before its row says "Saving…", in milliseconds: most are answered sooner. */
const SLOW_MS = 1000;

/** The sentence for a tick that was taken back. The change may have been saved when only the answer was lost. */
function tickProblem(e: unknown): string {
  const reason = e instanceof Error ? e.message.trim() : '';
  const said = reason && !/[.!?]$/.test(reason) ? `${reason}.` : reason;
  return ['Could not confirm the change.', said, 'Try again.'].filter(Boolean).join(' ');
}

/** The todos the reader pressed, by id, for useSyncExternalStore: `read` is the same map until something changes. */
export class TodoTicks {
  private ticks: Ticks = new Map();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly tick: TickTodo) {}

  readonly read = (): Ticks => this.ticks;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /**
   * Turns a todo from `was` to the other state at once, then to what the engine answers, or back when it has none.
   * One press of a todo at a time: another while the first is on its way does nothing, nor does one on a todo that is
   * gone.
   */
  async toggle(id: number, was: boolean): Promise<void> {
    const now = this.ticks.get(id);
    if (now?.was !== undefined || now?.done === 'gone') return;
    this.put(id, { done: !was, at: Date.now(), was });
    const slow = setTimeout(() => this.change(id, { slow: true }), SLOW_MS);
    try {
      const done = await this.tick(id, !was);
      this.put(id, { done, at: Date.now() });
    } catch (e) {
      this.put(id, { done: this.ticks.get(id)?.was ?? was, at: Date.now(), problem: tickProblem(e) });
    } finally {
      clearTimeout(slow);
    }
  }

  /**
   * Takes what a list card says of the todos pressed before it was made. Only a frame sent as the call ended has a
   * time, so a replayed card, which shows how the list was, changes nothing.
   */
  heard(frame: EventFrame): void {
    if (frame.at === undefined || frame.event?.type !== 'tool_end') return;
    const card = readCardDisplay(frame.event.result.card);
    if (card?.kind !== 'list' || card.of !== 'todos') return;
    for (const { id, done = false } of card.items) this.told(id, done, frame.at);
  }

  private told(id: number, done: boolean, at: number): void {
    const now = this.ticks.get(id);
    if (!now || at <= now.at) return;
    // The engine sends in order, so a card that comes before the answer was made before the change it answers.
    if (now.was !== undefined) this.change(id, { was: done });
    else this.put(id, { done, at, told: true });
  }

  private change(id: number, over: Partial<TodoTick>): void {
    const now = this.ticks.get(id);
    if (now) this.put(id, { ...now, ...over });
  }

  private put(id: number, tick: TodoTick): void {
    this.ticks = new Map(this.ticks).set(id, tick);
    for (const fn of this.listeners) fn();
  }
}

const byTick = new WeakMap<TickTodo, TodoTicks>();

/**
 * The ticks made with `tick`. They are kept by todo and not in a card or its view: both are made anew when a turn's
 * steps fold and when the conversation is replayed (Edit, Retry, Delete, /compact), and a todo ticked before must not
 * look open again.
 */
export function ticksOf(tick: TickTodo): TodoTicks {
  const kept = byTick.get(tick) ?? new TodoTicks(tick);
  byTick.set(tick, kept);
  return kept;
}
