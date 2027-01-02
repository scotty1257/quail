import { asEngineToMain, ENGINE_SHUTDOWN_GUARD_MS, type EngineToMain, type MainToEngine } from './messages';

/**
 * The main process's side of the engine: it starts the utility process, hands it each window's port, restarts it
 * when it dies and shuts it down at Quit. No import from the `electron` package: electron/main.ts adapts the real
 * utility process to EngineChild, and the tests drive a fake one.
 */

/** Exits this recent count towards backing off. */
export const RESTART_WINDOW_MS = 60_000;

/** The wait before each restart, by how many exits fell in the last minute; a sixth stops restarting. */
const RESTART_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000];

/**
 * How long Quit waits for the engine to save and close before killing it: a second longer than the engine's own guard.
 * That guard exits through process.exit, which runs quail's exit handlers (they stop run_command's background jobs,
 * the MCP servers and the language servers); a kill that came first would leave those running after Quit. The kill
 * is for an engine too stuck to exit at all.
 */
export const SHUTDOWN_WAIT_MS = ENGINE_SHUTDOWN_GUARD_MS + 1_000;

/** How long an engine told to exit at once has for it, before the app ends and takes it along. */
export const EXIT_WAIT_MS = 2_000;

/** How many presses of Later and Not this kind wait for an engine that is starting (spec-initiative 11.5). */
export const REACTIONS_KEPT = 20;

/** How much of the engine's output the app keeps to show in Settings. */
export const LOG_LINES = 200;

/** A line longer than this with no newline yet is kept as it is, so one runaway write can't grow without end. */
const MAX_PARTIAL_LINE = 10_000;

/**
 * How long to wait before restarting an engine that exited, given the times of its exits (the latest included):
 * 0, 1, 2, 4 then 8 seconds for one to five exits in the last minute, and undefined for a sixth, which means stop.
 * A config.toml that makes the engine exit at once therefore backs off instead of looping.
 */
export function restartDelayMs(recentExits: number[], now: number): number | undefined {
  const recent = recentExits.filter((t) => now - t < RESTART_WINDOW_MS).length;
  return RESTART_DELAYS_MS[Math.max(recent, 1) - 1];
}

/** The last lines of the engine's output, kept across restarts for engineInfo. */
export class LogTail {
  private lines: string[] = [];
  private partial = '';

  constructor(private readonly max = LOG_LINES) {}

  push(chunk: string): void {
    const parts = (this.partial + chunk).split('\n');
    this.partial = parts.pop() ?? '';
    if (this.partial.length > MAX_PARTIAL_LINE) {
      parts.push(this.partial);
      this.partial = '';
    }
    this.lines.push(...parts);
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
  }

  text(): string {
    const all = this.partial ? [...this.lines, this.partial] : this.lines;
    return all.slice(-this.max).join('\n');
  }
}

/** The part of Electron's UtilityProcess the supervisor uses. `P` is the port type, MessagePortMain in the app. */
export interface EngineChild<P> {
  postMessage(msg: MainToEngine, ports?: P[]): void;
  onMessage(fn: (data: unknown) => void): void;
  onExit(fn: (code: number) => void): void;
  onStderr(fn: (text: string) => void): void;
  kill(): void;
}

/** An unexpected exit: when the engine comes back, or why it won't. */
export interface EngineStopped {
  code: number;
  restartInMs?: number;
  failure?: string;
}

export interface SupervisorOptions<P> {
  /** Starts a new engine process. A throw counts as an engine that exited at once. */
  fork(): EngineChild<P>;
  /** Every message the engine posts (ready, attention, closed). */
  onMessage?(msg: EngineToMain): void;
  /** The engine exited without being asked to: every window's port is dead, so the main process tells them. */
  onStopped?(stopped: EngineStopped): void;
  /** The engine's stderr and the supervisor's own notes, for engine.log. */
  onLog?(text: string): void;
  /** Closes a window's port that will never reach an engine. */
  closePort?(port: P): void;
  now?(): number;
}

/**
 * Keeps one engine running for every window. A port asked for while the engine starts or restarts waits for its
 * `ready`; ports still waiting when an engine dies are closed, since the windows are told to ask again. An unexpected
 * exit restarts the engine after restartDelayMs; when that gives up, the reason stays for engineInfo. Shutdown asks
 * the engine to save and close, and kills it only if neither `closed` nor its exit comes within SHUTDOWN_WAIT_MS,
 * by which time the engine's own guard has had its turn.
 */
export class EngineSupervisor<P> {
  private child?: EngineChild<P>;
  private ready = false;
  private waiting: P[] = [];
  private exits: number[] = [];
  private restartTimer?: ReturnType<typeof setTimeout>;
  private stopping = false;
  private stopped?: Promise<void>;
  private finishShutdown?: () => void;
  private failure?: string;
  private lastExit?: { code: number; at: number };
  private readonly tail = new LogTail();
  /** Key changes made while no engine was ready, merged, for the next `ready`. */
  private pendingEnv: Record<string, string | null> = {};
  /** Later and Not this kind pressed while no engine was ready, for the next `ready`. */
  private reactions: MainToEngine[] = [];

  constructor(private readonly o: SupervisorOptions<P>) {}

  /**
   * Starts the engine, unless one is running, a restart is pending, shutdown has begun or the supervisor gave up
   * (which lasts until startAgain or the app is reopened).
   */
  start(): void {
    if (this.stopping || this.failure || this.child || this.restartTimer) return;
    this.spawn();
  }

  /**
   * The owner's Start again, after the supervisor gave up: it starts the engine, and counts its exits from none. While
   * an engine runs or a restart is on its way there is nothing to do.
   */
  startAgain(): void {
    if (!this.failure) return;
    this.failure = undefined;
    this.exits = [];
    this.start();
  }

  /**
   * Hands a window's port to the engine now if it is ready, else when it is, and says true. When no engine will ever
   * serve it (shutdown has begun, or the supervisor gave up) it closes the port and says false, so the caller can tell
   * the window instead of leaving it waiting: the window can't see this end close.
   */
  connect(port: P): boolean {
    if (this.stopping || this.failure) {
      this.o.closePort?.(port);
      return false;
    }
    if (this.child && this.ready) this.child.postMessage({ type: 'connect' }, [port]);
    else this.waiting.push(port);
    return true;
  }

  /**
   * Tells a ready engine something that matters only now: the Mac woke, where the owner is, what they pressed in the
   * menu bar or a notification, or whether macOS showed one. It is dropped while the engine starts or restarts, or
   * after shutdown began: a later engine has nothing to do with it, and is told a fresh reading of where the owner is
   * when it is ready. Says whether it was told, so a Stop nobody heard is never taken for one that was. Only Later and
   * Not this kind wait for the next `ready`, up to REACTIONS_KEPT of them: they make quail quieter, so a late one can
   * do no harm, and the owner who pressed one expects it to hold.
   */
  tell(msg: Extract<MainToEngine, { type: 'resumed' | 'presence' | 'assistant' | 'noticed' }>): boolean {
    if (this.stopping) return false;
    if (this.child && this.ready) {
      this.child.postMessage(msg);
      return true;
    }
    if (msg.type !== 'assistant' || msg.do !== 'react' || this.reactions.length >= REACTIONS_KEPT) return false;
    this.reactions.push(msg);
    return true;
  }

  /**
   * Sets key variables in the engine's environment (a null deletes one), for a key set or removed in Settings. A ready
   * engine gets them now; otherwise they wait for the next `ready`, since a message posted to an engine still starting
   * could arrive before it listens. Sending them to an engine forked with them already is harmless.
   */
  setEnv(vars: Record<string, string | null>): void {
    this.pendingEnv = { ...this.pendingEnv, ...vars };
    if (this.child && this.ready) this.flushEnv();
  }

  /**
   * The engine's recent output, its latest unexpected exit (a Quit's is not one) and why the app stopped restarting
   * it, if it did. The exit is kept after a restart, because the engine-stopped notification sends the owner to
   * Settings to see why it stopped whether or not it came back.
   */
  info(): { log: string; failure?: string; lastExit?: { code: number; at: number } } {
    return {
      log: this.tail.text(),
      ...(this.failure ? { failure: this.failure } : {}),
      ...(this.lastExit ? { lastExit: this.lastExit } : {}),
    };
  }

  /** Saves and closes the engine for Quit. Every call gets the same run, and no restart follows. */
  shutdown(): Promise<void> {
    if (!this.stopped) {
      this.stopping = true;
      this.stopped = this.stop();
    }
    return this.stopped;
  }

  /**
   * Ends an engine that is still saving, for a second signal. It exits by itself, which stops the MCP servers and the
   * commands it started: they would outlive an engine that is killed, as the app's own end does.
   */
  exitNow(): Promise<void> {
    const child = this.child;
    if (!child) return Promise.resolve();
    this.note('Asked again to quit, so Quail does not wait for the rest to be saved.');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, EXIT_WAIT_MS);
      child.onExit(() => {
        clearTimeout(timer);
        resolve();
      });
      child.postMessage({ type: 'exit' });
    });
  }

  private stop(): Promise<void> {
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.closeWaiting();
    const child = this.child;
    if (!child) return Promise.resolve();
    this.note('Asking the engine to save every conversation and close.');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.note(`The engine did not close within ${SHUTDOWN_WAIT_MS / 1000} seconds, so Quail stopped it.`);
        this.finishShutdown = undefined;
        child.kill();
        resolve();
      }, SHUTDOWN_WAIT_MS);
      this.finishShutdown = () => {
        this.finishShutdown = undefined;
        clearTimeout(timer);
        resolve();
      };
      child.postMessage({ type: 'shutdown' });
    });
  }

  private spawn(): void {
    this.restartTimer = undefined;
    if (this.stopping) return;
    this.ready = false;
    this.note('Starting the engine.');
    let child: EngineChild<P>;
    try {
      child = this.o.fork();
    } catch (e) {
      this.note(`Quail could not start its engine: ${e instanceof Error ? e.message : String(e)}`);
      this.exited(-1);
      return;
    }
    this.child = child;
    child.onStderr((text) => this.log(text));
    child.onMessage((data) => {
      if (child === this.child) this.received(data);
    });
    child.onExit((code) => {
      if (child !== this.child) return;
      this.child = undefined;
      this.exited(code);
    });
  }

  private received(data: unknown): void {
    const msg = asEngineToMain(data);
    if (!msg) return;
    if (msg.type === 'ready') {
      this.ready = true;
      this.note(`The engine is ready (quail ${msg.version}).`);
      this.flushEnv();
      this.flush();
      this.flushReactions();
    }
    if (msg.type === 'closed') this.finishShutdown?.();
    this.o.onMessage?.(msg);
  }

  private exited(code: number): void {
    this.ready = false;
    if (this.stopping) {
      this.note(`The engine exited with code ${code}.`);
      this.finishShutdown?.();
      return;
    }
    this.closeWaiting();
    const now = this.now();
    this.lastExit = { code, at: now };
    this.exits = [...this.exits.filter((t) => now - t < RESTART_WINDOW_MS), now];
    const delay = restartDelayMs(this.exits, now);
    if (delay === undefined) {
      this.failure =
        `Quail's engine stopped ${this.exits.length} times in a minute, so Quail stopped restarting it. ` +
        'Its output says why: fix that, then press Start again.';
      this.note(`The engine exited with code ${code}. ${this.failure}`);
      this.o.onStopped?.({ code, failure: this.failure });
      return;
    }
    this.note(`The engine exited with code ${code}. Restarting it${delay ? ` in ${delay / 1000} s` : ''}.`);
    this.restartTimer = setTimeout(() => this.spawn(), delay);
    this.o.onStopped?.({ code, restartInMs: delay });
  }

  private flushEnv(): void {
    if (!this.child || Object.keys(this.pendingEnv).length === 0) return;
    this.child.postMessage({ type: 'env', vars: this.pendingEnv });
    this.pendingEnv = {};
  }

  private flushReactions(): void {
    const reactions = this.reactions;
    this.reactions = [];
    for (const msg of reactions) this.child?.postMessage(msg);
  }

  private flush(): void {
    const ports = this.waiting;
    this.waiting = [];
    for (const port of ports) this.connect(port);
  }

  private closeWaiting(): void {
    const ports = this.waiting;
    this.waiting = [];
    for (const port of ports) this.o.closePort?.(port);
  }

  private log(text: string): void {
    this.tail.push(text);
    this.o.onLog?.(text);
  }

  /** A line of the app's own about the engine, marked so it stands apart from what the engine wrote. */
  private note(text: string): void {
    this.log(`--- ${new Date(this.now()).toISOString()} ${text}\n`);
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }
}
