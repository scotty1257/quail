import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Json } from '../../src/autonomy/digest';
import type { Doorbell, Posted } from '../../src/doorbell/types';
import type {
  AssistantNotice,
  InboxItem,
  Job,
  KeeperParts,
  Lock,
  Presence,
  Runner,
  RunnerName,
  Source,
  SourceHealth,
  SourceName,
  Wake,
  Write,
} from '../../src/keeper/types';
import { dataDir } from '../../src/paths';
import { type FakeClock, fakeClock } from './clock';

/** The one lock of a database, in memory: the keepers of one test share it, as quails share the file. */
export interface FakeLock {
  isTaken: boolean;
  take(): Lock | undefined;
}

export function fakeLock(): FakeLock {
  const lock: FakeLock = {
    isTaken: false,
    take() {
      if (lock.isTaken) return undefined;
      lock.isTaken = true;
      return { release: () => void (lock.isTaken = false) };
    },
  };
  return lock;
}

/** What the keeper touches, all of it in a test's hands: a clock, a lock, and lists of what it said. */
export interface FakeParts extends KeeperParts {
  /** Moves the timers on, and the time with them. */
  clock: FakeClock;
  /** How far the time of day is from the clock: what a sleep or a hand on the clock did, while no timer ran. */
  shifted: number;
  theLock: FakeLock;
  notices: AssistantNotice[];
  /** What the gate had put up, in the order it did. */
  shown: { notice: AssistantNotice; way: 'sound' | 'silent'; row: number }[];
  logged: string[];
  /** How often the page was told to read again. */
  changes: number;
  /** What idleMs() answers. A day, unless a test has the owner chat. */
  idle: number;
  /** What room() answers. */
  slots: number;
  where?: Presence;
  sources: Source[];
  runners: Runner[];
}

export function fakeParts(o: { start?: number; clock?: FakeClock; lock?: FakeLock } = {}): FakeParts {
  const clock = o.clock ?? fakeClock(o.start);
  const theLock = o.lock ?? fakeLock();
  const parts: FakeParts = {
    clock,
    shifted: 0,
    theLock,
    notices: [],
    shown: [],
    logged: [],
    changes: 0,
    idle: 24 * 3_600_000,
    slots: 1,
    sources: [],
    runners: [],
    now: () => clock.now() + parts.shifted,
    after: clock.after,
    lock: () => theLock.take(),
    idleMs: () => parts.idle,
    presence: () => parts.where,
    room: () => parts.slots,
    changed: () => void parts.changes++,
    notify: (n) => void parts.notices.push(n),
    show: (notice, way, row) => void parts.shown.push({ notice, way, row }),
    log: (line) => void parts.logged.push(line),
  };
  return parts;
}

/** A source a test speaks for. It watches until it is told to stop, unless `failing` says why it can't. */
export interface FakeSource extends Source {
  /** The cursor it was given, once for each time it was opened. */
  opened: (Json | undefined)[];
  /** How often it was told to look again. */
  looks: number;
  /** Whether it watches now. */
  isOpen: boolean;
  failing?: string;
  write: Write;
  health(h: SourceHealth): void;
  /** Breaks off while it watches. */
  breakOff(why: string): void;
}

export function fakeSource(name: SourceName): FakeSource {
  const source: FakeSource = {
    name,
    holds: [],
    opened: [],
    looks: 0,
    isOpen: false,
    write: () => {},
    health: () => {},
    breakOff: () => {},
    look: () => void source.looks++,
    open({ cursor, write, health, signal }) {
      source.opened.push(cursor);
      if (source.failing) return Promise.reject(new Error(source.failing));
      Object.assign(source, { write, health, isOpen: true });
      return new Promise((resolve, reject) => {
        const end = (settle: () => void) => {
          source.isOpen = false;
          settle();
        };
        signal.addEventListener('abort', () => end(resolve), { once: true });
        source.breakOff = (why) => end(() => reject(new Error(why)));
      });
    },
  };
  return source;
}

/** A runner that writes down what it is given. A test says in `works` what comes of a job; else it is done at once. */
export interface FakeRunner extends Runner {
  isOn: boolean;
  /** What onInbox was given, in the order it came. */
  read: InboxItem[];
  jobs: Job[];
  /** The refs whose time has come. */
  dueNow: string[];
  onNews?: (items: readonly InboxItem[], wake: Wake) => void;
  works: (job: Job, signal: AbortSignal) => Promise<string>;
}

export function fakeRunner(name: RunnerName, o: Partial<Runner> = {}): FakeRunner {
  const runner: FakeRunner = {
    name,
    isOn: true,
    usesModel: true,
    read: [],
    jobs: [],
    dueNow: [],
    works: async () => 'did it',
    on: () => runner.isOn,
    onInbox(items, wake) {
      runner.onNews?.(items, wake);
      runner.read.push(...items);
    },
    due: () => runner.dueNow,
    run(job, { signal }) {
      runner.jobs.push(job);
      return runner.works(job, signal);
    },
    ...o,
  };
  return runner;
}

/** Work that ends only when it is told to stop, as a run on a model does. */
export const untilStopped = (_job: Job, signal: AbortSignal): Promise<string> =>
  new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
  });

/** The way to a phone, which keeps every list it was given. */
export interface FakeDoorbell extends Doorbell {
  posted: (readonly Posted[])[];
  reaches: boolean;
}

export function fakeDoorbell(): FakeDoorbell {
  const bell: FakeDoorbell = {
    posted: [],
    reaches: true,
    post: (cards) => void bell.posted.push(cards),
    stop: async () => {},
  };
  return bell;
}

/** Notes, as another running quail does (src/models/inuse.ts), that it last used a model at `ended`. */
export function noteUseElsewhere(ended: number): void {
  const folder = join(dataDir(), 'models-in-use');
  mkdirSync(folder, { recursive: true });
  // The process that started this one: it runs, and isn't this one.
  writeFileSync(join(folder, `${process.ppid}.json`), JSON.stringify({ models: [{ model: 'ornith', ended }] }));
}
