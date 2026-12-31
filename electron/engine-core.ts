import { createDesk, type Desk, type Told } from '../src/autonomy/desk';
import { type Config, readConfig } from '../src/config';
import { macDoorbell } from '../src/doorbell/mac';
import { settleOnceStarted } from '../src/engine/assistant';
import { type FramePort, serveChannel } from '../src/engine/channel';
import { type ConversationLists, SessionHub } from '../src/engine/hub';
import { type NudgePress, pressNudge } from '../src/initiative/deliver';
import { createKeeper, macParts, withFeatures } from '../src/keeper/keeper';
import type { AssistantNotice, Keeper, Presence } from '../src/keeper/types';
import { createMcpHost, type McpHost } from '../src/mcp/host';
import { configPath } from '../src/paths';
import { closeDb as closeStore } from '../src/store/db';
import { heldInBar, refuseNotice } from '../src/store/nudges';
import { displayAlone } from '../src/util/text';
import { within } from '../src/util/within';
import { QUAIL_VERSION } from '../src/version';
import { oncePerTurn, onlyChanges } from './changes';
import {
  type AssistantAsked,
  type AssistantSaid,
  ENGINE_SHUTDOWN_GUARD_MS,
  type EngineToMain,
  GOING_LISTED,
  type Going,
  isAttentionKind,
  type MainToEngine,
  NO_ASSISTANT,
  NO_CONVERSATIONS,
  type NoticeSaid,
} from './messages';

/**
 * The engine's side of the desktop app: one SessionHub for every window, each window served over its own port as the
 * browser's WebSocket is, and a line to the main process for what needs the owner. No import from the `electron`
 * package, so vitest runs it under plain Node; electron/engine.ts plugs in the real ports.
 */

/** The engine's line to the main process: process.parentPort in the app, a fake in the tests. */
export interface ParentChannel {
  post(msg: EngineToMain): void;
  /** `port` is the window's end of its channel; only a `connect` carries one. */
  onMessage(fn: (msg: MainToEngine, port?: FramePort) => void): void;
}

export interface EngineOptions {
  config: Config;
  parent: ParentChannel;
  /** The folders a conversation may run in: the owner's home folder in the app, a temp folder in the tests. */
  roots: string[];
  /** Closes the memory database at shutdown. Default closeDb from src/store/db; the tests pass a fake. */
  closeDb?: () => void;
  /** Starts the MCP servers. Default createMcpHost, which starts those config.toml and enabled plugins define. */
  startMcp?: (config: Config) => McpHost;
  /** Writes to engine.log. Default the engine's stderr, which the main process appends there. */
  log?: (text: string) => void;
  /** Makes what works while nobody asks (src/keeper). Default createKeeper; the tests pass a fake. */
  startKeeper?: typeof createKeeper;
  /** The environment an `env` message changes. Default process.env, where quail reads its keys; the tests pass one. */
  env?: Record<string, string | undefined>;
  /** Makes the desk the menu bar and the notifications act through. Default createDesk; the tests pass a fake. */
  makeDesk?: typeof createDesk;
  /** The settings as config.toml has them now. Default: read from the file, or `config` when it can't be. */
  settings?: () => Config;
  /** Notes that a notification wasn't shown, so it was no interruption. Default refuseNotice; the tests pass a fake. */
  refuseNotice?: (row: number) => void;
  /** The held acts whose notice went to the menu bar alone. Default heldInBar; the tests pass a fake. */
  heldInBar?: () => readonly number[];
  /** Does Later or Not this kind for a nudge, pressed at the Mac. Default pressNudge; the tests pass a fake. */
  pressNudge?: (nudge: number, press: NudgePress) => Told;
  /** Makes the way to the owner's phone (src/doorbell/mac.ts). Default macDoorbell; the tests pass a fake. */
  makeDoorbell?: typeof macDoorbell;
}

export interface Engine {
  hub: SessionHub;
  /**
   * Ends the keeper, saves and closes every conversation, closes the database, then posts `closed`. Every call gets the
   * same run.
   */
  shutdown(): Promise<void>;
}

/**
 * Starts the engine and posts `ready`. Each `connect` serves its port as the operator: only the main process hands
 * out ports, and only to the app's own windows, so that client may change machine settings. Every conversation's
 * attention frames go to the main process whether or not a window shows it, so closing a window never hides an
 * approval. So do the lists of conversations the menu-bar menu names, each time one of them or a title changed, and
 * after `ready` when an earlier engine left some. A port that arrives once shutdown has begun is closed: a conversation
 * it opened would never be saved.
 */
export function startEngine(o: EngineOptions): Engine {
  // Started with the engine, so they are coming up while the first window loads; the hub waits for them before it
  // builds a session.
  const mcp = (o.startMcp ?? createMcpHost)(o.config);
  const log = o.log ?? ((text: string) => process.stderr.write(text));
  const settings = o.settings ?? (() => settingsNow(o.config));
  const hub = new SessionHub({
    ...{ config: o.config, roots: o.roots, mcp },
    // The keeper is made below, of parts that need the hub.
    keeper: {
      get state() {
        return keeper.state;
      },
      poke: (why) => {
        keeper.poke(why);
        // A setting, a Resume or a row: the menu bar may have something else to show.
        assistant.changed();
      },
      lookAt: (source) => keeper.lookAt(source),
    },
  });
  const stopObserving = hub.observe(({ sessionId, cwd, frame }) => {
    const controller = frame.controller;
    if (isAttentionKind(controller?.kind)) o.parent.post({ type: 'attention', sessionId, cwd, controller });
  });

  const postLists = onlyChanges<ConversationLists>(
    (lists) => o.parent.post({ type: 'conversations', ...lists }),
    NO_CONVERSATIONS,
  );
  const idleMs = idleClock(() => hub.lists().running.length > 0);
  const lists = oncePerTurn(() => {
    postLists(hub.lists());
    idleMs();
  });
  const stopWatching = hub.watchLists(lists.ask);

  const mac = macParts();
  const toLog = (line: string) => log(`--- ${new Date().toISOString()} ${displayAlone(line)}\n`);
  // Until the main process says where the owner is (the app may have opened by itself at login), nobody is taken to be
  // here to stop anything, and no hold runs out. The same once the keeper is off: what was told may be old when it
  // starts again.
  let presence: Presence = nobodyHere();
  let madeKeeper: Keeper | undefined;
  const shown = new ShownNotices(o.refuseNotice ?? refuseNotice, toLog);
  // Made before the keeper, whose parts take the doorbell that answers through it. It calls the keeper only later.
  const desk = (o.makeDesk ?? createDesk)(
    o.config,
    () => {
      keeper.poke('row');
      parts.changed();
    },
    () => madeKeeper?.state,
  );
  // It does nothing while assistant.phone is off, and follows the switch; it rings only while the owner is away.
  const doorbell = (o.makeDoorbell ?? macDoorbell)(o.config, desk, {
    settings,
    presence: () => presence,
    log: toLog,
  });
  const parts = {
    ...mac,
    doorbell,
    // Another quail's conversations are the owner's too. Those are asked for only when none of these works.
    idleMs: () => {
      const own = idleMs();
      return own && Math.min(own, mac.idleMs());
    },
    presence: () => presence,
    // Before withFeatures, which hands these on to the parts it adds.
    changed: () => {
      if (madeKeeper?.state === 'off') presence = nobodyHere();
      hub.assistantChanged();
      assistant.changed();
    },
    // The gate's row is written now, and the keeper looks at once whether it may go out.
    notify: (n: AssistantNotice) => {
      mac.notify(n);
      madeKeeper?.poke('row');
    },
    show: (n: AssistantNotice, way: 'sound' | 'silent', row: number) => {
      const said = noticeSaid(n, { way, row }, settings(), presence);
      if (!said) return shown.refuse(row);
      shown.wait(row);
      o.parent.post({ type: 'notice', ...said });
    },
    log: toLog,
  };
  const keeper = (o.startKeeper ?? createKeeper)(o.config, withFeatures(o.config, parts));
  madeKeeper = keeper;
  const post = (said: AssistantSaid) => o.parent.post({ type: 'assistant', ...said });
  const press = o.pressNudge ?? ((id, how) => pressNudge(id, how, 'desktop', settings(), Date.now()));
  const pressed = (id: number, how: NudgePress): Told => {
    const told = press(id, how);
    // The keeper looks again, and the page reads what changed.
    keeper.poke('row');
    parts.changed();
    return told;
  };
  const assistant = new AssistantLine(desk, settings, o.heldInBar ?? heldInBar, post, pressed);
  keeper.start();
  const cancelSettling = settleOnceStarted({ changed: () => hub.assistantChanged(), log: toLog });

  let stopping: Promise<void> | undefined;
  const shutdown = () => {
    cancelSettling();
    assistant.close();
    shown.close();
    stopping ??= closeEverything({ keeper, hub, mcp, assistant, doorbell }, o.closeDb ?? closeStore, () => {
      stopObserving();
      stopWatching();
      lists.cancel();
      o.parent.post({ type: 'closed' });
    });
    return stopping;
  };

  o.parent.onMessage((msg, port) => {
    switch (msg.type) {
      case 'connect':
        if (!port) return;
        if (stopping) return port.close('Quail is quitting.');
        return serveChannel(port, hub, { operator: true });
      case 'shutdown':
        void shutdown();
        return;
      case 'resumed':
        // A turn the sleep stopped or slowed shows in the log next to this line.
        log(`--- ${new Date().toISOString()} The Mac woke from sleep.\n`);
        keeper.poke('woke');
        doorbell.look();
        assistant.changed();
        return;
      case 'env':
        applyEnv(o.env ?? process.env, msg.vars);
        return;
      case 'presence': {
        const { type: _, ...now } = msg;
        presence = cameBack(presence, now);
        keeper.poke('row');
        // Locked, away or about to sleep, the phone is to ring for what waits: the list goes again at once.
        doorbell.look();
        return;
      }
      case 'assistant':
        void actFor(msg);
        return;
      case 'noticed':
        shown.answered(msg.row, msg.ok);
        return;
    }
  });

  /**
   * Does what the menu bar or a notification asked for. A Stop that didn't stop it is told at once, also one that came
   * while the engine quits: the owner must never be left believing that it stopped.
   */
  const actFor = async (asked: AssistantAsked) => {
    const told = stopping ? QUITTING : await assistant.act(asked);
    if (told) toLog(`The menu bar or a notification: ${told.text}`);
    if (asked.do === 'takeBack' && !told?.ok) o.parent.post({ type: 'stopFailed' });
  };

  o.parent.post({
    type: 'ready',
    version: QUAIL_VERSION,
    notify: { on: o.config.ui.notify, afterSeconds: o.config.ui.notifyAfter },
    ...(opensAtLogin(settings()) && { openAtLogin: true }),
  });
  postLists(hub.lists());
  return { hub, shutdown };
}

/** Where the owner is while nobody has said: locked, so no hold runs out. */
const nobodyHere = (): Presence => ({ state: 'locked', since: Date.now() });

/**
 * The next presence. One that is here after locked or away is somebody who came back, also when the message doesn't
 * say so: a hold that came due meanwhile then starts again (holdNow) instead of going out the moment they arrive.
 */
export function cameBack(was: Presence, next: Presence): Presence {
  const isHere = next.state === 'typing' || next.state === 'pause';
  const wasGone = was.state === 'locked' || was.state === 'away';
  return isHere && wasGone && next.back === undefined ? { ...next, back: next.since } : next;
}

/** The settings as config.toml has them now; `config` when the file can't be read, as at the start. */
function settingsNow(config: Config): Config {
  try {
    return readConfig(configPath());
  } catch {
    return config;
  }
}

/** Whether the app is to open at login: assistant.openAtLogin, which does nothing while the assistant is off. */
const opensAtLogin = (config: Config): boolean => config.assistant.on && config.assistant.openAtLogin;

/**
 * What of a notice the gate let through goes to the main process (01-core.md, 16.7). Nothing while the assistant is
 * off. With assistant.noticeDetails off (the default), or while the screen is locked, no title leaves the engine: a
 * notification shows on a locked screen. A notification only stops something: what it says is all it carries.
 */
export function noticeSaid(
  n: AssistantNotice,
  { way, row }: { way: 'sound' | 'silent'; row: number },
  config: Config,
  presence: Presence,
): NoticeSaid | undefined {
  if (!config.assistant.on) return undefined;
  const details = config.assistant.noticeDetails && presence.state !== 'locked';
  return { notice: details ? n : withoutDetails(n), details, way, row };
}

/**
 * How long the main process has to say that macOS didn't show a notification. Without an answer by then it counts as
 * shown (spec-initiative 11.5): macOS may report neither `show` nor `failed`, and a limit that never fills is worse.
 */
export const NOTICED_MS = 10_000;

/**
 * The notifications the main process was asked to show and hasn't answered for. One it says macOS didn't show is
 * refused: it used up none of the day's interruptions. The main process says so too when notifications aren't
 * supported or ui.notify is off.
 */
class ShownNotices {
  private readonly waiting = new Map<number, NodeJS.Timeout>();

  constructor(
    private readonly refuseRow: (row: number) => void,
    private readonly log: (line: string) => void,
  ) {}

  wait(row: number): void {
    const timer = setTimeout(() => this.answered(row, true), NOTICED_MS);
    timer.unref();
    this.waiting.set(row, timer);
  }

  /** An answer for a row nobody waits for any more changes nothing: it was taken for shown, or never asked about. */
  answered(row: number, ok: boolean): void {
    const timer = this.waiting.get(row);
    if (!timer) return;
    clearTimeout(timer);
    this.waiting.delete(row);
    if (!ok) this.refuse(row);
  }

  refuse(row: number): void {
    try {
      this.refuseRow(row);
    } catch (e) {
      this.log(`A notification that was not shown still counts: ${messageOf(e)}`);
    }
  }

  /** Waits for nothing any more: the database closes. */
  close(): void {
    for (const timer of this.waiting.values()) clearTimeout(timer);
    this.waiting.clear();
  }
}

/** A notice without the words of the card or the nudge it is about. */
function withoutDetails(n: AssistantNotice): AssistantNotice {
  if (n.what === 'nudge') return { ...n, title: '', text: '' };
  if (!('title' in n)) return n;
  const { title: _, ...rest } = n;
  return rest;
}

/** What a press that comes while the engine quits is told. */
const QUITTING: Told = { ok: false, text: 'Nothing was done: Quail is quitting.' };

/** How often the menu bar is told, at most. */
const ASSISTANT_EVERY_MS = 500;
/** How often it looks again while something records: a note that isn't renewed is void after 90 seconds. */
const RECORDING_LOOK_MS = 30_000;
/** How soon it looks again when the database couldn't be read: it is locked for a moment, as a rule. */
const RETRY_MS = 1_000;

/**
 * The assistant as the main process shows it: the menu bar's Pause or Resume, its glyph while something records, and
 * what it may do there. While the assistant is off nothing is read: the desk's page would write the mark of its
 * records, for an owner who may never want one. What the main process asks for goes through the desk, as a window's
 * request does, at the Mac.
 */
class AssistantLine {
  /** The look a change asked for, within half a second. */
  private soon?: NodeJS.Timeout;
  /** The look that comes by itself: while something records, or after the database couldn't be read. */
  private later?: NodeJS.Timeout;
  private isClosed = false;
  /** What was told last, kept when the database can't be read. */
  private last: AssistantSaid = NO_ASSISTANT;
  /** What the owner had it begin, which the engine waits for when it stops. */
  private readonly acts = new Set<Promise<unknown>>();
  private readonly tell: (said: AssistantSaid) => void;

  constructor(
    private readonly desk: Desk,
    private readonly settings: () => Config,
    private readonly inBar: () => readonly number[],
    post: (said: AssistantSaid) => void,
    private readonly press: (nudge: number, how: NudgePress) => Told,
  ) {
    this.tell = onlyChanges(post, NO_ASSISTANT);
  }

  /**
   * Something may have changed. It is told within half a second, once however often this was called, also while a
   * look that comes by itself is still a while off: that one is for nothing then.
   */
  changed(): void {
    if (this.soon || this.isClosed) return;
    clearTimeout(this.later);
    this.later = undefined;
    this.soon = setTimeout(() => this.look(), ASSISTANT_EVERY_MS);
    this.soon.unref();
  }

  private look(): void {
    this.soon = undefined;
    clearTimeout(this.later);
    this.later = undefined;
    const said = this.saidNow();
    if (said === undefined) {
      this.lookLater(RETRY_MS);
      return;
    }
    this.tell(said);
    if (said.recording.length) this.lookLater(RECORDING_LOOK_MS);
  }

  private lookLater(ms: number): void {
    if (this.isClosed) return;
    this.later = setTimeout(() => this.look(), ms);
    this.later.unref();
  }

  /**
   * How it stands, or undefined when the database couldn't be read. Whether the app opens at login is in the settings
   * alone, so it is told all the same: turning that off always takes the app out of the login items.
   */
  private saidNow(): AssistantSaid | undefined {
    const config = this.settings();
    if (!config.assistant.on) return (this.last = NO_ASSISTANT);
    const openAtLogin = opensAtLogin(config);
    try {
      const { state, waiting, questions, held, recording } = this.desk.view();
      const counts = { waiting: waiting.length + questions.length, held: held.length };
      const going = goingOf(held, new Set(this.inBar()));
      return (this.last = { state, ...counts, going, recording, openAtLogin });
    } catch {
      this.tell({ ...this.last, openAtLogin });
      return undefined;
    }
  }

  /**
   * Does what the owner asked for in the menu bar or a notification; undefined for what does nothing yet. It never
   * throws: a failure is a sentence.
   */
  async act(asked: AssistantAsked): Promise<Told | undefined> {
    let told: Promise<Told> | undefined;
    try {
      told = this.toldOf(asked);
    } catch (e) {
      return { ok: false, text: `Nothing was done: ${messageOf(e)}` };
    }
    if (!told) return undefined;
    this.acts.add(told);
    try {
      return await told;
    } catch (e) {
      return { ok: false, text: `Nothing was done: ${messageOf(e)}` };
    } finally {
      this.acts.delete(told);
      this.changed();
    }
  }

  private toldOf({ do: what, id, reaction }: AssistantAsked): Promise<Told> | undefined {
    switch (what) {
      case 'pause':
        return Promise.resolve(this.desk.pause({}));
      case 'resume':
        return Promise.resolve(this.desk.resume('desktop'));
      case 'takeBack':
        return id === undefined ? undefined : this.desk.takeBack(id, 'desktop');
      case 'react': {
        // Only what a nudge's notification offers: both make quail quieter, neither allows anything.
        const how = reaction === 'later' || reaction === 'quiet' ? reaction : undefined;
        return id === undefined || !how ? undefined : new Promise((done) => done(this.press(id, how)));
      }
      default:
        return undefined;
    }
  }

  /** Tells nothing any more. */
  close(): void {
    this.isClosed = true;
    clearTimeout(this.soon);
    clearTimeout(this.later);
  }

  /** What the owner had it begin, ended or not. */
  ended(): Promise<unknown> {
    return Promise.all(this.acts);
  }
}

/**
 * The held acts that go out at a time, soonest first, as the menu bar lists them: every one whose notice went to the
 * menu bar alone (`inBar`), since nothing else tells of it, and of the others, which had a notification, the first few.
 */
function goingOf(held: readonly { id: number; due?: number }[], inBar: ReadonlySet<number>): Going[] {
  const timed = held
    .flatMap(({ id, due }) => (due === undefined ? [] : [{ effect: id, due }]))
    .sort((a, b) => a.due - b.due);
  const others = timed.filter((g) => !inBar.has(g.effect)).slice(0, GOING_LISTED);
  return timed.filter((g) => inBar.has(g.effect) || others.includes(g));
}

/**
 * How long nothing has run, counted from when this is made. What it gives has to be called whenever `runs` may have
 * changed, since that is how it learns when the last one ended.
 */
function idleClock(runs: () => boolean): () => number {
  let ranBefore = false;
  let last = Date.now();
  return () => {
    const runsNow = runs();
    if (ranBefore) last = Date.now();
    ranBefore = runsNow;
    // Either side of now, or a clock that was set back would make the last turn go on for as long.
    return runsNow ? 0 : Math.abs(Date.now() - last);
  };
}

/**
 * Sets the key variables an `env` message carries in `env`, and deletes those it nulls. asMainToEngine has already
 * refused any name outside DESKTOP_KEY_NAMES.
 */
export function applyEnv(env: Record<string, string | undefined>, vars: Record<string, string | null>): void {
  for (const [name, value] of Object.entries(vars)) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
}

/** What runEngineProcess needs from the engine's own process: process.exit and its signals, a fake in the tests. */
export interface EngineProcess {
  exit(code: number): void;
  /** Calls `fn` when the process is asked to stop by a signal (SIGTERM, or SIGINT from Ctrl-C on a development run). */
  onTerminate(fn: () => void): void;
}

/**
 * Starts the engine in its own process and ties the process's life to it. A `shutdown` from the main process and a
 * signal take the same way out: save and close every conversation, post `closed`, then exit with 0, or exit anyway
 * after `guardMs` while a save hangs. An `exit` doesn't wait for the save. Every way out goes through `proc.exit`
 * (process.exit), which runs quail's exit handlers: they stop the background jobs run_command started, the MCP servers
 * and the language servers. A signal with no handler would end the engine without them, and they would outlive Quit.
 */
export function runEngineProcess(o: EngineOptions, proc: EngineProcess, guardMs = ENGINE_SHUTDOWN_GUARD_MS): Engine {
  let guarded = false;
  // Ref'd on purpose, as the helper's guard is: it must fire even while a conversation's save hangs. One guard serves
  // every later shutdown or signal.
  const startGuard = () => {
    if (guarded) return;
    guarded = true;
    setTimeout(() => proc.exit(0), guardMs);
  };
  const engine = startEngine({
    ...o,
    parent: {
      post: (msg) => {
        o.parent.post(msg);
        // On the next turn of the event loop, not in this call, so the parent port has taken `closed` first.
        if (msg.type === 'closed') setImmediate(() => proc.exit(0));
      },
      onMessage: (fn) =>
        o.parent.onMessage((msg, port) => {
          if (msg.type === 'exit') return proc.exit(1);
          if (msg.type === 'shutdown') startGuard();
          fn(msg, port);
        }),
    },
  });
  proc.onTerminate(() => {
    startGuard();
    void engine.shutdown();
  });
  return engine;
}

/**
 * How long the conversations wait for the keeper to end. It starts nothing any more from the moment it is told to, so
 * this is only for what it has begun. An act of up to a minute must not cost them the time they have to be saved in.
 */
const KEEPER_FIRST_MS = 1_000;
/** How long an act the owner began from the menu bar or a notification is waited for. As long as a window's. */
const LAST_ACTS_MS = 8_000;

/**
 * Stops the keeper, saves and closes every conversation, stops the MCP servers, closes the database, then calls `done`.
 * Each step runs even when an earlier one failed, so a broken conversation can't keep the database open or the app from
 * quitting. The database stays open until the keeper has ended, since an act writes there what came of it.
 * The attention frames closing sends (an interrupted turn ending) still reach the main process, so its counts come
 * back to zero.
 */
async function closeEverything(
  {
    keeper,
    hub,
    mcp,
    assistant,
    doorbell,
  }: { keeper: Keeper; hub: SessionHub; mcp: McpHost; assistant: AssistantLine; doorbell: { stop(): Promise<void> } },
  closeDb: () => void,
  done: () => void,
): Promise<void> {
  const stopped = keeper.stop().catch((e: unknown) => {
    process.stderr.write(`The engine could not stop the assistant's work: ${messageOf(e)}\n`);
  });
  // A Stop pressed just before Quit is the owner's too: it gets the while the keeper does.
  const keeperEnded = Promise.all([stopped, within(LAST_ACTS_MS, assistant.ended())]).then(() => undefined);
  await within(KEEPER_FIRST_MS, keeperEnded);
  try {
    await hub.closeAll();
  } catch (e) {
    process.stderr.write(`The engine could not save every conversation: ${messageOf(e)}\n`);
  }
  try {
    mcp.stop();
  } catch (e) {
    process.stderr.write(`The engine could not stop the MCP servers: ${messageOf(e)}\n`);
  }
  await keeperEnded;
  // After the keeper, which may still post, and before the database, where it notes which answers it had.
  await within(
    KEEPER_FIRST_MS,
    doorbell.stop().catch(() => {}),
  );
  try {
    closeDb();
  } catch (e) {
    process.stderr.write(`The engine could not close the memory database: ${messageOf(e)}\n`);
  }
  done();
}

/** The part of Electron's MessagePortMain the adapter uses, so it runs and is tested without Electron. */
export interface MainPortLike {
  on(event: 'message', listener: (e: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  postMessage(message: string | ArrayBuffer): void;
  start(): void;
  close(): void;
}

/**
 * The largest 3D part sent to a window in one binary message. The ArrayBuffer is structured-cloned through
 * Chromium's IPC to the renderer, which copies it whole and refuses a single message far past this size; 64 MiB stays
 * well inside that and matches quail web's limit (WS_MAX_BINARY_BYTES), so a part opens in both apps or in neither.
 */
export const PORT_MAX_BINARY_BYTES = 64 * 1024 * 1024;

/**
 * A window's MessagePortMain as a FramePort. Electron fires `close` only when the other end disconnects, not when this
 * end calls close(), and serveChannel relies on onClose to detach its client and clear its timer, so close() runs the
 * handlers itself. Either way they run once. Anything but a string arrives as binary, so the channel refuses and
 * counts it. Binary goes out only as an ArrayBuffer holding exactly the message's bytes (the 3D part). Messages wait
 * in the port until a listener is added, so it starts there.
 */
export function messagePortFrames(port: MainPortLike): FramePort {
  const closeHandlers: (() => void)[] = [];
  let closed = false;
  const hangUp = () => {
    if (closed) return;
    closed = true;
    for (const fn of closeHandlers) fn();
  };
  port.on('close', hangUp);
  return {
    post: (text) => {
      if (!closed) port.postMessage(text);
    },
    postBinary: (bytes) => {
      if (closed) return;
      // Copied, so the window gets these bytes alone and not the rest of a larger buffer the view may sit in.
      port.postMessage(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    },
    maxBinaryBytes: PORT_MAX_BINARY_BYTES,
    onMessage: (fn) => {
      port.on('message', (e) => (typeof e.data === 'string' ? fn(e.data) : fn('', true)));
      port.start();
    },
    onClose: (fn) => {
      closeHandlers.push(fn);
    },
    close: () => {
      port.close();
      hangUp();
    },
  };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
