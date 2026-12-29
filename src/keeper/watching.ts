import type { Json } from '../autonomy/digest';
import { asSentence } from '../autonomy/run';
import { type Config, DEFAULTS } from '../config';
import { addToInbox, parseSource } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import type { Troubles } from './troubles';
import type { KeeperParts, NewItem, Source, SourceHealth, SourceName } from './types';

/** The sources that watch while the keeper works, step 5 of a pass (12.3 of the assistant's core spec). */

/** How long after it broke off a source is opened again: the first time, the second, and from then on. */
const AGAIN_MS = [5_000, 30_000, 5 * 60_000];
/** One that held this long starts with the shortest wait again. */
const HELD_MS = 5 * 60_000;

/** The sources without a switch: they need no permission and show the owner nothing new. */
const ALWAYS_ON: readonly SourceName[] = ['weather', 'schedules'];

/** Whether its switch is on. One quail has no setting for is off. */
export function isSwitchedOn(name: SourceName, config: Config): boolean {
  if (ALWAYS_ON.includes(name)) return true;
  if (name === 'pages') return isOn('assistant', 'missions', config);
  return isOn('sources', name, config);
}

/** A setting quail doesn't have can still stand in config.toml, so only one with a default counts (see sharedKinds). */
const isOn = (table: 'assistant' | 'sources', key: string, config: Config): boolean =>
  Object.hasOwn(DEFAULTS[table], key) && (config[table] as Record<string, unknown>)[key] === true;

const savedCursor = (name: SourceName): Json | undefined =>
  parseSource(getDb().prepare('SELECT * FROM sources WHERE name = ?').get(name))?.cursor;

const BEGIN = `INSERT INTO sources (name, state, changed) VALUES (:name, 'starting', :now)
ON CONFLICT (name) DO UPDATE SET state = 'starting', said = NULL, changed = excluded.changed`;

/** What it says of itself. No row changed: it said the same before. */
const HEALTH = `UPDATE sources SET state = :state, said = :said, changed = :now
WHERE name = :name AND (state <> :state OR said IS NOT :said)`;

/** The cursor stays where it was when a batch has none. */
const LOOKED = 'UPDATE sources SET cursor = coalesce(:cursor, cursor), looked = :now WHERE name = :name';

const sayHealth = (name: SourceName, { state, said }: SourceHealth, now: number) =>
  getDb()
    .prepare(HEALTH)
    .run({ name, state, said: said ?? null, now });

const stateOf = (name: SourceName) => getDb().prepare('SELECT state FROM sources WHERE name = ?').get(name)?.state;

/** A source that is switched on: it watches, or waits to be opened again. */
interface Watched {
  source: Source;
  /** Ends the watching it was last opened for. What that says or writes after it counts for nothing. */
  stop: AbortController;
  opened: number;
  /** How often in a row it broke off. */
  breaks: number;
  /** The owner was told that it stopped. */
  isTold: boolean;
  /** Calls off opening it again. */
  notAgain?: () => void;
}

type Parts = Pick<KeeperParts, 'now' | 'after' | 'sources' | 'notify'>;

export class Watching {
  private readonly watched = new Map<SourceName, Watched>();

  constructor(
    private readonly config: Config,
    private readonly parts: Parts,
    private readonly o: { troubles: Troubles; onWritten(): void },
  ) {}

  /** Opens those that are switched on, and ends those that aren't any more. */
  follow(): void {
    for (const source of this.parts.sources) {
      const isOpen = this.watched.has(source.name);
      if (!isSwitchedOn(source.name, this.config)) this.end(source.name);
      else if (!isOpen) this.begin(source);
    }
  }

  /**
   * Has each look now, or `only` one, also when it waits to be opened again: after a sleep what kept it may be over. One
   * that can't look goes on watching. It says itself when it can't do that any more.
   */
  look(only?: SourceName): void {
    this.o.troubles.forEach(
      [...this.watched.values()].filter(({ source }) => only === undefined || source.name === only),
      ({ source }) => `The source ${source.name} could not look again`,
      (watched) => {
        if (watched.notAgain) this.openAgain(watched);
        else watched.source.look?.();
      },
    );
  }

  /** Ends all of them. */
  stop(): void {
    for (const name of [...this.watched.keys()]) this.end(name);
  }

  private end(name: SourceName): void {
    const watched = this.watched.get(name);
    this.watched.delete(name);
    watched?.notAgain?.();
    watched?.stop.abort();
  }

  private begin(source: Source): void {
    const watched = { source, stop: new AbortController(), opened: 0, breaks: 0, isTold: false };
    this.watched.set(source.name, watched);
    this.open(watched);
  }

  private open(watched: Watched): void {
    const { source } = watched;
    const stop = new AbortController();
    watched.stop = stop;
    const { signal } = stop;
    const { name } = source;
    watched.opened = this.parts.now();
    const write = (items: readonly NewItem[], cursor?: Json) => {
      if (!signal.aborted) this.write(watched, items, cursor);
    };
    const health = (h: SourceHealth) => {
      if (!signal.aborted) this.noteHealth(watched, h);
    };
    const watch = async () => {
      if (!watched.breaks) getDb().prepare(BEGIN).run({ name, now: this.parts.now() });
      await source.open({ cursor: savedCursor(name), write, health, signal });
      // It is to watch until it is told to stop, so one that ends by itself broke off too.
      if (!signal.aborted) throw new Error('it stopped watching');
    };
    watch().catch((e: unknown) => {
      if (signal.aborted) return;
      stop.abort();
      this.brokeOff(watched, e);
    });
  }

  private openAgain(watched: Watched): void {
    watched.notAgain?.();
    watched.notAgain = undefined;
    this.open(watched);
  }

  /** The rows and the cursor in one, so that a crash repeats a batch and never skips one. */
  private write(watched: Watched, items: readonly NewItem[], cursor?: Json): void {
    const { name } = watched.source;
    const now = this.parts.now();
    inTransaction(() => {
      for (const item of items) addToInbox(item, now);
      getDb()
        .prepare(LOOKED)
        .run({ name, cursor: cursor === undefined ? null : JSON.stringify(cursor), now });
    });
    // One that brings something works, whether it says so or not.
    if (['starting', 'failed'].includes(String(stateOf(name)))) this.noteHealth(watched, { state: 'ok' });
    this.o.onWritten();
  }

  /** Keeps what a source says of itself, and tells the owner once that it can't go on until they do something. */
  private noteHealth(watched: Watched, health: SourceHealth): void {
    const { name } = watched.source;
    sayHealth(name, health, this.parts.now());
    if (health.state === 'ok') watched.isTold = false;
    const isStuck = health.state === 'denied' || health.state === 'failed';
    if (!isStuck || watched.isTold) return;
    watched.isTold = true;
    this.parts.notify({ what: 'source', source: name });
  }

  /**
   * Opens it again after a while. The owner hears of it only once it keeps breaking off, since a line goes dead now and
   * then, and what the source said of itself (no permission, no network) says more than its last error.
   */
  private brokeOff(watched: Watched, e: unknown): void {
    const { name } = watched.source;
    const about = `The source ${name} broke off`;
    if (Math.abs(this.parts.now() - watched.opened) >= HELD_MS) {
      watched.breaks = 0;
      this.o.troubles.over(about);
    }
    const wait = AGAIN_MS[Math.min(watched.breaks, AGAIN_MS.length - 1)];
    watched.breaks += 1;
    watched.notAgain = this.parts.after(wait, () => this.openAgain(watched));
    this.o.troubles.note(about, e);
    if (watched.breaks < AGAIN_MS.length) return;
    const saysItself = ['denied', 'offline', 'limited'].includes(String(stateOf(name)));
    const said = `Quail tries again every 5 minutes. The last time it said: ${asSentence(e)}`;
    if (!saysItself) this.noteHealth(watched, { state: 'failed', said });
  }
}
