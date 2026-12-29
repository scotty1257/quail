import type { Config } from '../src/config';
import { settleOnceStarted } from '../src/engine/assistant';
import { type FramePort, serveChannel } from '../src/engine/channel';
import { type ConversationLists, SessionHub } from '../src/engine/hub';
import { createKeeper, macParts, withFeatures } from '../src/keeper/keeper';
import type { Keeper } from '../src/keeper/types';
import { createMcpHost, type McpHost } from '../src/mcp/host';
import { closeDb as closeStore } from '../src/store/db';
import { displayAlone } from '../src/util/text';
import { within } from '../src/util/within';
import { QUAIL_VERSION } from '../src/version';
import { oncePerTurn, onlyChanges } from './changes';
import {
  ENGINE_SHUTDOWN_GUARD_MS,
  type EngineToMain,
  isAttentionKind,
  type MainToEngine,
  NO_CONVERSATIONS,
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
  const hub = new SessionHub({
    ...{ config: o.config, roots: o.roots, mcp },
    // The keeper is made below, of parts that need the hub.
    keeper: {
      get state() {
        return keeper.state;
      },
      poke: (why) => keeper.poke(why),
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
  const started = Date.now();
  const toLog = (line: string) => log(`--- ${new Date().toISOString()} ${displayAlone(line)}\n`);
  const parts = {
    ...mac,
    // Another quail's conversations are the owner's too. Those are asked for only when none of these works.
    idleMs: () => {
      const own = idleMs();
      return own && Math.min(own, mac.idleMs());
    },
    // The main process doesn't say yet where the owner is, and the app may have opened by itself at login. So nobody is
    // taken to be here to stop anything, and no hold runs out.
    presence: () => ({ state: 'locked' as const, since: started }),
    // Before withFeatures, which hands these on to the parts it adds.
    changed: () => hub.assistantChanged(),
    log: toLog,
  };
  const keeper = (o.startKeeper ?? createKeeper)(o.config, withFeatures(o.config, parts));
  keeper.start();
  const cancelSettling = settleOnceStarted({ changed: () => hub.assistantChanged(), log: toLog });

  let stopping: Promise<void> | undefined;
  const shutdown = () => {
    cancelSettling();
    stopping ??= closeEverything({ keeper, hub, mcp }, o.closeDb ?? closeStore, () => {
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
        return;
      case 'env':
        applyEnv(o.env ?? process.env, msg.vars);
        return;
    }
  });

  o.parent.post({
    type: 'ready',
    version: QUAIL_VERSION,
    notify: { on: o.config.ui.notify, afterSeconds: o.config.ui.notifyAfter },
  });
  postLists(hub.lists());
  return { hub, shutdown };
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

/**
 * Stops the keeper, saves and closes every conversation, stops the MCP servers, closes the database, then calls `done`.
 * Each step runs even when an earlier one failed, so a broken conversation can't keep the database open or the app from
 * quitting. The database stays open until the keeper has ended, since an act writes there what came of it.
 * The attention frames closing sends (an interrupted turn ending) still reach the main process, so its counts come
 * back to zero.
 */
async function closeEverything(
  { keeper, hub, mcp }: { keeper: Keeper; hub: SessionHub; mcp: McpHost },
  closeDb: () => void,
  done: () => void,
): Promise<void> {
  const keeperEnded = keeper.stop().catch((e: unknown) => {
    process.stderr.write(`The engine could not stop the assistant's work: ${messageOf(e)}\n`);
  });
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
