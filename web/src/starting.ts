import type { ConnectionState } from './connection';

/**
 * What the page says of quail while it can't be asked anything: that it starts, that it stopped and starts again, that
 * the app gave up on it, and for a moment that it is back. views/StartQuail.tsx draws it.
 */
export type StartView = 'quiet' | 'starting' | 'again' | 'failed' | 'back';

/** How long quail may be away before the page says so: most starts and restarts are over by then. */
export const QUIET_MS = 1000;

/** How long "Back." stays. */
export const BACK_MS = 1500;

export interface StartWatchOptions {
  /** Whether the app has stopped restarting the engine. Left out in a browser, which can only go on trying. */
  failed?: () => Promise<boolean>;
  /** Calls `fn` after `ms`; what it returns calls it off. A test gives its own clock. */
  schedule?: (ms: number, fn: () => void) => () => void;
}

const browserSchedule = (ms: number, fn: () => void): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

/**
 * Turns the connection's states into a StartView. The connection swings between 'offline' and 'connecting' with
 * every try; the view holds still over all of them, so its words don't flicker.
 */
export class StartWatch {
  private shown: StartView = 'quiet';
  private wasReady = false;
  private isAway = false;
  /** Counts what makes an answer about a failure an old one: quail came back, or was started again. */
  private epoch = 0;
  private callOff: (() => void) | undefined;
  private places = 0;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly o: StartWatchOptions = {}) {}

  readonly view = (): StartView => this.shown;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** The connection's state changed. */
  heard(state: ConnectionState): void {
    if (state === 'ready') {
      this.cameBack();
      return;
    }
    if (state === 'signedOut') {
      this.wasReady = false;
      this.settle('quiet');
      return;
    }
    if (!this.isAway) {
      this.settle('quiet');
      this.isAway = true;
      this.later(QUIET_MS, () => this.show(this.awayView()));
    }
    if (state === 'offline') void this.askWhetherFailed();
  }

  /** The app starts its engine again after it gave up: the page goes back to waiting for it. */
  startedAgain(): void {
    this.epoch += 1;
    if (this.isAway) this.show(this.awayView());
  }

  /** A page that shows quail itself (home, a conversation's message box) says so; the returned function takes it back. */
  readonly place = (): (() => void) => {
    let isHeld = true;
    this.places += 1;
    this.tell();
    return () => {
      if (!isHeld) return;
      isHeld = false;
      this.places -= 1;
      this.tell();
    };
  };

  /** Whether the page on screen shows quail itself, so the corner doesn't. */
  readonly hasPlace = (): boolean => this.places > 0;

  private awayView(): StartView {
    return this.wasReady ? 'again' : 'starting';
  }

  private cameBack(): void {
    const isNews = this.shown === 'again' || this.shown === 'failed';
    this.wasReady = true;
    this.settle(isNews ? 'back' : 'quiet');
    if (isNews) this.later(BACK_MS, () => this.show('quiet'));
  }

  /** Quail is no longer away: what waited is called off. */
  private settle(view: StartView): void {
    this.callOff?.();
    this.callOff = undefined;
    this.isAway = false;
    this.epoch += 1;
    this.show(view);
  }

  private async askWhetherFailed(): Promise<void> {
    const { epoch } = this;
    const failed = await this.o.failed?.().catch(() => false);
    if (epoch !== this.epoch) return;
    if (failed) this.show('failed');
    // Another window started it again.
    else if (this.shown === 'failed') this.show(this.awayView());
  }

  private later(ms: number, fn: () => void): void {
    this.callOff = (this.o.schedule ?? browserSchedule)(ms, () => {
      this.callOff = undefined;
      // The app can give up on the engine within the first second.
      if (this.shown !== 'failed') fn();
    });
  }

  private show(view: StartView): void {
    if (this.shown === view) return;
    this.shown = view;
    this.tell();
  }

  private tell(): void {
    for (const fn of this.listeners) fn();
  }
}

/** Where the page runs: in the Quail app, beside its engine, or in a browser, with a network between them. */
export type Client = 'desktop' | 'browser';

export interface StartWords {
  /** What happened. */
  line: string;
  /** What it means for the owner; beside a message box only when `atBox`. */
  more?: string;
  atBox?: true;
  /** Home's greeting while this lasts. */
  greeting: string;
}

const KEEP_TYPING = { more: 'You can keep typing.', atBox: true } as const;

const WORDS: Record<Client, Record<Exclude<StartView, 'quiet'>, StartWords>> = {
  desktop: {
    starting: { line: 'Starting quail…', greeting: 'Waking up…' },
    again: { line: 'Quail stopped. Starting it again…', greeting: 'Waking up…', ...KEEP_TYPING },
    failed: {
      line: "Quail can't start",
      more: 'Its engine kept stopping. The log says why.',
      greeting: "Quail can't start",
    },
    back: { line: 'Back.', greeting: 'Back.' },
  },
  browser: {
    starting: { line: 'Connecting to quail…', greeting: 'Connecting…' },
    again: { line: "Can't reach quail. Trying again…", greeting: 'Reconnecting…', ...KEEP_TYPING },
    failed: { line: "Can't reach quail", greeting: "Can't reach quail" },
    back: { line: 'Back.', greeting: 'Back.' },
  },
};

/** What a view says, in the words of where the page runs; nothing while it is quiet. */
export function startWords(view: StartView, client: Client): StartWords | undefined {
  return view === 'quiet' ? undefined : WORDS[client][view];
}
