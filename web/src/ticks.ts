import { type ListCard, readCardDisplay } from '../../src/interaction/card';
import { type Connection, cameTooLate, type EventFrame, RequestError } from './connection';

/** What the engine said of a todo, and when, by the engine's own clock: no time here is the page's. */
interface Said {
  done: boolean;
  /** Milliseconds since 1970: a reply's or an event frame's `at`. */
  at: number;
}

/**
 * Ticks or unticks a todo in the owner's list. Resolves with the state the list has now, or 'gone' for a todo deleted
 * since the card was drawn; rejects when there was no answer or the engine could not do it.
 */
export type TickTodo = (id: number, done: boolean) => Promise<Said | 'gone'>;

/** The page's one TickTodo for each connection: its ticks hold for as long as the page is open. */
const byConnection = new WeakMap<object, TickTodo>();

/** TickTodo by the engine's `todos.set`; what the transcript is given so the boxes of a list card can be pressed. */
export function tickTodo(connection: Pick<Connection, 'request' | 'onEvent'>): TickTodo {
  const known = byConnection.get(connection);
  if (known) return known;
  const tick: TickTodo = async (id, done) => {
    try {
      const { todo, at } = await connection.request('todos.set', { id, done });
      return { done: todo.done, at };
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

/** What the page knows of a todo the reader pressed, for every card that has the todo. */
export interface TodoTick {
  /** Unset when the page knows nothing: each card then shows its own state. */
  done?: boolean | 'gone';
  /** When the engine said so (Said). Unset with `done`, and for one that is gone, which stays so. */
  at?: number;
  /** It is what a later card said, not the reader's own tick. */
  told?: true;
  /** The engine has not answered: `done` is what the page assumes. */
  waiting?: true;
  /** The answer is taking long enough to say so. */
  slow?: true;
  /** Why the last tick was taken back, in a sentence or two for the owner. */
  problem?: string;
  /** The card pressed, when the tick was taken back or its todo is gone: that card alone announces it. */
  on?: ListCard;
}

export type Ticks = ReadonlyMap<number, TodoTick>;

/** How long a tick waits for its answer before its row says "Saving…", in milliseconds: most are answered sooner. */
const SLOW_MS = 1000;

/** The sentence for a tick that was taken back. The change may have been saved when only the answer was lost. */
function tickProblem(e: unknown): string {
  // One that came too late was not made for sure, and its own sentence says what to press.
  if (cameTooLate(e)) return (e as Error).message;
  const reason = e instanceof Error ? e.message.trim() : '';
  const said = reason && !/[.!?]$/.test(reason) ? `${reason}.` : reason;
  return ['Could not confirm the change.', said, 'Try again.'].filter(Boolean).join(' ');
}

/** The todos the reader pressed, by id, for useSyncExternalStore: `read` is the same map until something changes. */
export class TodoTicks {
  private ticks: Ticks = new Map();
  /** The latest word of a live card on each todo whose tick has no answer yet. */
  private readonly meanwhile = new Map<number, Said>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly tick: TickTodo) {}

  readonly read = (): Ticks => this.ticks;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /**
   * Turns a todo from `was` to the other state at once, then to what the engine answers. With no answer it goes back to
   * what the page knew, which can be nothing: the state of the pressed card (`on`) may be an old one, and says nothing
   * about the others. One press of a todo at a time: another while the first is on its way does nothing, nor does one
   * on a todo that is gone.
   */
  async toggle(id: number, was: boolean, on: ListCard): Promise<void> {
    const before = this.ticks.get(id);
    if (before?.waiting || before?.done === 'gone') return;
    this.put(id, { done: !was, waiting: true });
    const slow = setTimeout(() => this.put(id, { ...this.ticks.get(id), slow: true }), SLOW_MS);
    try {
      const answer = await this.tick(id, !was);
      this.put(id, answer === 'gone' ? { done: answer, on } : this.latest(id, answer));
    } catch (e) {
      const { done, at, told } = this.latest(id, before);
      this.put(id, { done, at, told, problem: tickProblem(e), on });
    } finally {
      clearTimeout(slow);
      this.meanwhile.delete(id);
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
    for (const { id, done = false } of card.items) this.told(id, { done, at: frame.at });
  }

  private told(id: number, said: Said): void {
    const now = this.ticks.get(id);
    if (now?.waiting) {
      if (said.at > (this.meanwhile.get(id)?.at ?? 0)) this.meanwhile.set(id, said);
    } else if (now?.at !== undefined && said.at > now.at) this.put(id, { ...said, told: true });
  }

  /** `known`, or what a card said while the tick waited when that is later. */
  private latest(id: number, known: TodoTick = {}): TodoTick {
    const card = this.meanwhile.get(id);
    return card && card.at > (known.at ?? 0) ? { ...card, told: true } : known;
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
