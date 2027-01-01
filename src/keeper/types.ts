import type { Piece } from '../autonomy/background';
import type { Json } from '../autonomy/digest';
import type { DataKind, Label, Writer } from '../autonomy/label';
import { NUMBERS } from '../autonomy/numbers';
import type { Doorbell } from '../doorbell/types';

export type SourceName =
  | 'calendar'
  | 'reminders'
  | 'mail'
  | 'messages'
  | 'contacts'
  | 'apps'
  | 'screen'
  | 'weather'
  /** Pages a mission waits for. Switched on by assistant.missions, never shown under Sources. */
  | 'pages'
  | 'schedules'
  /** Quail's own: effects, answers, timers. Not a switch. */
  | 'quail';

/** One thing that happened. (source, external, rev) is its name: the same one twice is one row. */
export interface NewItem {
  source: SourceName;
  external: string;
  /** Changes when the thing did, so a moved meeting is a new row. */
  rev?: string;
  /** `<thing>.<what>`: 'mail.new', 'mail.sent', 'event.changed', 'event.soon', 'effect.done', 'question.answered'. */
  kind: string;
  at: number;
  /** Who did it, when code can stand behind the name. */
  who?: Writer;
  thread?: string;
  title: string;
  /** At most 20,000 characters, with quoted history cut off. */
  body?: string;
  data?: Json;
  label: Label;
}
export interface InboxItem extends NewItem {
  id: number;
  got: number;
}
/** It came a day or more after it happened: quail was paused, or the Mac was off. It can be in a summary; it is no news. */
export const isOld = (i: Pick<InboxItem, 'at' | 'got'>): boolean => i.got - i.at >= NUMBERS.oldMs;

export interface SourceHealth {
  state: 'starting' | 'ok' | 'limited' | 'denied' | 'offline' | 'failed';
  /** What is wrong and what to do about it, ready to show. */
  said?: string;
}

/** One place quail learns from. Only the keeper opens one, and only while its switch is on. */
export interface Source {
  readonly name: SourceName;
  readonly holds: readonly DataKind[];
  /**
   * Watches until `signal` ends. Without a cursor it only takes its bearings (`write([], cursor)`), so nothing old is
   * reported as new. A rejection is tried again after 5 s, 30 s, then every 5 minutes.
   */
  open(o: { cursor?: Json; write: Write; health(h: SourceHealth): void; signal: AbortSignal }): Promise<void>;
  /** Looks again now: after sleep, and when the owner presses Refresh. */
  look?(): void;
}
/** The rows and the cursor in one transaction, INSERT OR IGNORE: a crash repeats a batch and never skips one. */
export type Write = (items: readonly NewItem[], cursor?: Json) => void;

/** What a wait is for. Compared by code with new inbox rows; a model never judges it. */
export type Match =
  | { is: 'reply'; messageIds: readonly string[]; thread?: string }
  | { is: 'from'; source: SourceName; who: Writer }
  | { is: 'changed'; source: SourceName; external: string }
  | { is: 'effect'; id: number }
  | { is: 'question'; id: number }
  | { is: 'time' };

export interface NewWait {
  runner: RunnerName;
  ref: string;
  match: Match;
  /** The highest inbox id before the thing waited for could have come: taken before the mail was sent. */
  since: number;
  until: number;
  group?: string;
}

export type RunnerName = 'initiative' | 'nudges' | 'missions' | 'recall' | 'demonstration' | 'taught' | 'tidy';

export interface Job {
  id: number;
  runner: RunnerName;
  /** What it is about: a mission's id, a thread. Two jobs with one ref never run at once. */
  ref: string;
  /** The inbox rows that woke it, oldest first. Empty: a time came. */
  woke: readonly InboxItem[];
  /** What its effects are keyed by (EffectSource.cause): the same each time it is tried. */
  cause: string;
  tries: number;
  /** Who waits for it: the owner pressed something, or a person waits for an answer. It goes first. */
  who?: 'owner' | 'person';
  /** What a try that was cut off had already found and done, ready for the first message. */
  before: readonly Piece[];
}

export type Wake = (job: { ref: string; inbox?: number; due?: number; who?: 'owner' | 'person' }) => void;

/** What a feature gives the keeper. */
export interface Runner {
  readonly name: RunnerName;
  on(): boolean;
  /** Its work talks to a model. Without one it waits neither for room() nor for the owner's chats. */
  readonly usesModel: boolean;
  /**
   * Where it starts to read the inbox when it was just switched on, as an inbox id. Absent: after the newest row, so a
   * month of old rows is never taken for news.
   */
  since?(): number;
  /** Sees every new row once, oldest first, in the transaction that moves its cursor. No model, no network. */
  onInbox?(items: readonly InboxItem[], wake: Wake): void;
  /**
   * Refs whose time has come, read from the feature's own tables at each pass. No model, no network. `catchingUp`: for
   * 2 minutes after a start, a pause or a sleep the sources may not have brought what came meanwhile, so nothing should
   * end because its time is over, nor say something the owner may have answered elsewhere already. Absent is not.
   */
  due?(now: number, o?: { catchingUp: boolean }): readonly string[];
  /**
   * Does one job. Safe to start again from the beginning: its effects have keys. Resolves with one line for the log;
   * throws to be tried again after 1, 5 and 30 minutes, then it has failed and the page says so.
   */
  run(job: Job, o: { signal: AbortSignal }): Promise<string>;
  /**
   * What it still does while the owner has paused quail: only telling them, never acting. No model, no network. That
   * quail isn't sure something was sent is said in a pause too.
   */
  whilePaused?(now: number): void;
}

/** Kept in memory, never a row. `back`: when they last came back from away or locked. */
export interface Presence {
  state: 'typing' | 'pause' | 'away' | 'locked';
  since: number;
  back?: number;
}

export type KeeperState = 'off' | 'starting' | 'working' | 'paused' | 'elsewhere';

export interface Lock {
  release(): void;
}

/** Everything the keeper touches, so a test runs one with a fake clock and no Mac. */
export interface KeeperParts {
  now(): number;
  after(ms: number, fn: () => void): () => void;
  /** The one lock there is for this database (takeLock on keeperLockPath). */
  lock(): Lock | undefined;
  sources: readonly Source[];
  runners: readonly Runner[];
  /** How long no conversation of the owner's has worked. 0 while one does. */
  idleMs(): number;
  /** Where the owner is, told by the app. Undefined where nobody can say (`quail keep`). A change calls poke('row'). */
  presence(): Presence | undefined;
  /** The way to a phone. Undefined while assistant.phone is off. */
  doorbell?: Doorbell;
  /** How many jobs may use a model at once: 1 on this Mac's, 2 on a hosted one. */
  room(): number;
  /** The page has something new to read: raises `rev` and sends the frame. */
  changed(): void;
  /** Asks to tell the owner something. It shows nothing by itself: the gate of the runner `nudges` says when and how. */
  notify(n: AssistantNotice): void;
  /**
   * Puts up a notification the gate let through, as `way` says: `sound` or `silent`. `row` is its row of `notices`, which
   * is no interruption when it couldn't be shown (refuseNotice).
   */
  show(n: AssistantNotice, way: 'sound' | 'silent', row: number): void;
  log(line: string): void;
}

export interface Keeper {
  start(): void;
  /** Stops sources, helpers and runs, waits up to 60 s for an effect in `sending`, lets go of the lock. */
  stop(): Promise<void>;
  /** Looks now: a row was written, a setting changed, the owner pressed Resume, or the Mac woke. */
  poke(why: 'row' | 'setting' | 'resume' | 'woke'): void;
  /**
   * Has one source look now: the owner pressed Refresh. No poke('woke'), after which nothing is over or goes out for a
   * while, since what came during the sleep may not be here yet.
   */
  lookAt(source: SourceName): void;
  readonly state: KeeperState;
}

/** A notification, by what happened; src/interaction/assistant.ts has the words. */
export type AssistantNotice =
  | { what: 'waiting'; count: number; title?: string }
  /** `again`: its hold started again, because nobody was here. `screen`: it will use the mouse and keyboard. */
  | { what: 'held'; effect: number; due: number; title?: string; again?: true; screen?: true }
  | { what: 'unknown'; effect: number; title?: string }
  /**
   * What was planned for a time and was not done at it: it failed. Or, by `how`: it is a card `again`, is `late` and
   * waits for its source, its time is `over`, the records were `replaced` and nobody knows, or its row is `unreadable`.
   */
  | { what: 'failed'; effect: number; title?: string; how?: 'again' | 'late' | 'over' | 'replaced' | 'unreadable' }
  | { what: 'source'; source: SourceName }
  /** `replaces`: the nudge whose notification this one takes the place of, without sound. */
  | { what: 'nudge'; nudge: number; kind: string; title: string; text: string; more?: number; replaces?: number }
  | { what: 'digest'; digest: number; count: number; events: boolean; day: 'today' | 'tomorrow' }
  | { what: 'mission'; id: number; came: 'done' | 'back'; title?: string };
