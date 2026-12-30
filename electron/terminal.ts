import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import type { TerminalOpened } from '../web/src/desktop';
import { withUtf8Locale } from './shellenv';

/**
 * The built-in terminal's main-process half (docs/superpowers/specs/2026-12-14-desktop-terminal-design.md): login
 * shells in ptys (node-pty), each wired to a page's pane through a MessagePort of its own. The engine never sees a
 * pty. Everything a page asks is checked here again, and anything that can't be verified (the folder, the size, the
 * id) is refused with a sentence. No import from the `electron` package, so vitest drives it with real ptys.
 */

/** How long a shell has to exit after SIGHUP before it gets SIGKILL: a `trap '' HUP` shell must not outlive its pane. */
export const KILL_AFTER_MS = 2000;

/**
 * How long a quit waits for the shells it hung up on before it kills them, and then for the killed ones to be reported.
 * A shell takes milliseconds for either; the limits keep a quit from hanging on one that never goes.
 */
const QUIT_HANG_UP_MS = 1000;
const QUIT_KILLED_MS = 1000;

/**
 * How long the main end of a terminal's port stays open after its `{ exit }` is posted, so the message is delivered
 * before the port closes.
 */
const EXIT_PORT_GRACE_MS = 1000;

/** At most this many terminals run per window; a page asking for more is told to close one. */
export const MAX_TERMINALS_PER_WINDOW = 8;

/** The shell a terminal runs when $SHELL is missing or isn't an executable file. */
export const FALLBACK_SHELL = '/bin/zsh';

/** Sizes outside these are clamped: a page could ask for a 0-column or a million-row pty. */
const COLS = { min: 2, max: 1000 };
const ROWS = { min: 1, max: 500 };

/** Longer than any real path on macOS (PATH_MAX is 1024); a cwd past it is refused unread. */
const MAX_CWD_LENGTH = 4096;

/** What a page sends to open a terminal, once read by shape. */
export interface TerminalOpenRequest {
  cwd: string;
  cols: number;
  rows: number;
}

/**
 * Whether a terminal may start in `cwd`: an absolute path to an existing directory whose real path is one of the
 * window's folders or inside one (each folder compared by its real path too, so /tmp and /private/tmp agree). Any
 * error reading either side is a no, never a default.
 *
 * This keeps the pane's shell where the conversation is; it is not a security boundary. The folders come from the
 * page's own `opened` and `state` messages, so a page could name any folder. What keeps a shell from anyone but the
 * owner is electron/main.ts answering only the top frame of its own windows on quail://app (fromAppPage), and the
 * CSP that lets those pages run only the app's own scripts.
 */
export function terminalCwdAllowed(cwd: unknown, allowedFolders: Iterable<string>): boolean {
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.length > MAX_CWD_LENGTH || !isAbsolute(cwd)) return false;
  let real: string;
  try {
    if (!statSync(cwd).isDirectory()) return false;
    real = realpathSync(cwd);
  } catch {
    return false;
  }
  for (const folder of allowedFolders) {
    if (typeof folder !== 'string' || !isAbsolute(folder)) continue;
    let root: string;
    try {
      root = realpathSync(folder);
    } catch {
      continue;
    }
    if (real === root || real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) return true;
  }
  return false;
}

/** Whether `cwd` is one of the window's folders, or was inside one, and has since been deleted or moved. */
function folderGone(cwd: string, folders: string[]): boolean {
  return folders.some((f) => cwd === f || cwd.startsWith(`${f}${sep}`)) && !existsSync(cwd);
}

/** A column and row count clamped to what a pty can sensibly be, or undefined when either isn't a finite number. */
export function asTerminalSize(cols: unknown, rows: unknown): { cols: number; rows: number } | undefined {
  if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isFinite(cols) || !Number.isFinite(rows))
    return undefined;
  const clamp = (n: number, r: { min: number; max: number }) => Math.min(r.max, Math.max(r.min, Math.floor(n)));
  return { cols: clamp(cols, COLS), rows: clamp(rows, ROWS) };
}

/** An open request read field by field (the size clamped), or undefined when its shape is wrong. */
export function asTerminalOpenRequest(value: unknown): TerminalOpenRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { cwd, cols, rows } = value as Record<string, unknown>;
  if (typeof cwd !== 'string') return undefined;
  const size = asTerminalSize(cols, rows);
  return size ? { cwd, ...size } : undefined;
}

/** A terminal id as the manager hands them out (`t1`, `t2`, …), or undefined for anything else. */
export function asTerminalId(value: unknown): string | undefined {
  return typeof value === 'string' && /^t[1-9]\d{0,9}$/.test(value) ? value : undefined;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The program a terminal runs: the owner's $SHELL as a login shell (`-l`, so it reads ~/.zprofile as Terminal.app's
 * do), or FALLBACK_SHELL when $SHELL is unset, relative or not an executable file.
 */
export function terminalShell(
  shell: string | undefined,
  executable: (path: string) => boolean = isExecutableFile,
): { file: string; args: string[] } {
  const file = shell && isAbsolute(shell) && executable(shell) ? shell : FALLBACK_SHELL;
  return { file, args: ['-l'] };
}

/**
 * The terminal's environment: the login shell's (electron/shellenv.ts) without what belongs to the app or to another
 * terminal, plus what tells programs this one draws 256 colours and true colour. Removed: ELECTRON_* (with
 * ELECTRON_RUN_AS_NODE, `electron` in the shell would run as Node), QUAIL_DESKTOP_* (the app's own markers, such as
 * QUAIL_DESKTOP_ENV=fallback) and the launching terminal's TERM_PROGRAM_VERSION and TERM_SESSION_ID.
 */
export function terminalEnv(base: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (key.startsWith('ELECTRON_') || key.startsWith('QUAIL_DESKTOP_')) continue;
    if (key === 'TERM_PROGRAM_VERSION' || key === 'TERM_SESSION_ID') continue;
    env[key] = value;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'quail';
  return withUtf8Locale(env);
}

/**
 * Whether a terminal is running something besides its shell: `foreground` is node-pty's `process` (the name of the
 * tty's foreground process), compared with the shell's name. A login shell may report itself as `-zsh`, and node-pty
 * reports the shell's full path until the shell has started, so both count as the shell.
 */
export function foregroundIsBusy(foreground: string, shell: string): boolean {
  if (foreground === '' || foreground === shell) return false;
  return basename(foreground).replace(/^-/, '') !== basename(shell);
}

/** What a question says runs in a terminal when nobody can say what. */
const UNKNOWN_COMMAND = 'a command';

/**
 * The jobs of each shell, by the shell's pid, as command lines: what it runs in the foreground, in the background (`&`)
 * and suspended (⌃Z). A job is a child of the shell on its own tty and in another process group: a prompt theme's
 * helper shares the shell's group or has a tty of its own, and a command detached for good (`(server &)`) is no longer
 * the shell's child and goes on after a close. A shell that is gone has no entry. Undefined when `ps` failed.
 */
export function readJobs(shellPids: number[]): Map<number, string[]> | undefined {
  const shells = ps('-p', shellPids.join(','));
  if (!shells) return undefined;
  if (shells.length === 0) return new Map();
  const onTheirTtys = ps('-t', shells.map((s) => s.tty).join(','));
  if (!onTheirTtys) return undefined;
  return new Map(
    shells.map((shell) => {
      const pipelines = new Map<number, string[]>();
      for (const p of onTheirTtys) {
        const job = p.parent === shell.pid && p.group !== shell.group && p.tty === shell.tty && !p.ended;
        if (job) pipelines.set(p.group, [...(pipelines.get(p.group) ?? []), p.command]);
      }
      return [shell.pid, [...pipelines.values()].map((commands) => commands.join(' | '))];
    }),
  );
}

interface ProcessRow {
  pid: number;
  parent: number;
  group: number;
  tty: string;
  /** Exited, and only waiting for its parent to notice. */
  ended: boolean;
  /** The command line, without the folder of its program. */
  command: string;
}

/**
 * The processes with these pids (`-p`) or on these ttys (`-t`), or undefined when `ps` failed. It exits with 1 when there
 * are none.
 */
function ps(by: '-p' | '-t', these: string): ProcessRow[] | undefined {
  const columns = 'pid=,ppid=,pgid=,tty=,stat=,command=';
  const { status, stdout, error } = spawnSync('/bin/ps', ['-ww', '-o', columns, by, these], {
    encoding: 'utf8',
    timeout: 2000,
    // SIGTERM can be ignored, and the app would wait for it with every window frozen.
    killSignal: 'SIGKILL',
  });
  if (error || (status !== 0 && status !== 1)) return undefined;
  return [...stdout.matchAll(/^ *(\d+) +(\d+) +(\d+) +(\S+) +(\S+) +(.*\S)/gm)].map((m) => ({
    pid: Number(m[1]),
    parent: Number(m[2]),
    group: Number(m[3]),
    tty: m[4],
    ended: m[5].startsWith('Z'),
    command: m[6].replace(/^\/\S*\//, ''),
  }));
}

/**
 * Coalesces a pty's output within one tick, so a burst of small reads reaches the page as one message instead of
 * hundreds. `flush` sends what is pending now (before the exit message, so no output comes after it).
 */
export class OutputBatcher {
  private pending = '';
  private scheduled = false;

  constructor(
    private readonly send: (text: string) => void,
    private readonly schedule: (fn: () => void) => void = (fn) => setImmediate(fn),
  ) {}

  push(text: string): void {
    if (text === '') return;
    this.pending += text;
    if (this.scheduled) return;
    this.scheduled = true;
    this.schedule(() => this.flush());
  }

  flush(): void {
    this.scheduled = false;
    if (this.pending === '') return;
    const text = this.pending;
    this.pending = '';
    this.send(text);
  }
}

/**
 * How much output, in characters, may be on its way to a page before its shell has to wait, and how little must be left
 * before it goes on. `yes` prints many times what a page can draw: with no limit the pane froze for longer than the
 * command had run, and only then showed the ⌃C that ended it.
 */
const ON_ITS_WAY = { stop: 512 * 1024, goOn: 128 * 1024 };

/** Lets a shell wait while its page is behind with the output, as a slow terminal does to any program. */
export class OutputBrake {
  private onItsWay = 0;
  private waiting = false;

  constructor(private readonly pty: Pick<PtyProcess, 'pause' | 'resume'>) {}

  sent(length: number): void {
    this.onItsWay += length;
    if (this.waiting || this.onItsWay <= ON_ITS_WAY.stop) return;
    this.waiting = true;
    this.pty.pause?.();
  }

  /** The page has taken so many characters. */
  taken(length: number): void {
    this.onItsWay = Math.max(0, this.onItsWay - length);
    if (!this.waiting || this.onItsWay > ON_ITS_WAY.goOn) return;
    this.waiting = false;
    this.pty.resume?.();
  }
}

/** What a page says it has taken of the output (`{ taken: 4096 }`), or undefined for any other message. */
function asTaken(data: unknown): number | undefined {
  const taken = (data as { taken?: unknown } | null | undefined)?.taken;
  return typeof taken === 'number' && taken > 0 ? taken : undefined;
}

/** The part of a node-pty IPty the manager uses, so tests can hand it a fake. */
export interface PtyProcess {
  readonly pid: number;
  /** The name of the tty's foreground process (the shell when it is idle). */
  readonly process: string;
  onData(fn: (data: string) => void): unknown;
  onExit(fn: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  /** Stops reading what the shell's programs print, so they wait; `resume` goes on. */
  pause?(): void;
  resume?(): void;
  /** Closes the master side (node-pty's UnixTerminal has it, though its typings don't say so). */
  destroy?(): void;
}

/** node-pty's `spawn`, as the manager calls it. */
export type SpawnPty = (
  file: string,
  args: string[],
  o: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
) => PtyProcess;

/**
 * The main process's end of a terminal's channel: output and `{ exit }` go out, typed input comes in, and `onClose`
 * fires when the page's end goes away (its page unloaded).
 */
export interface TerminalPort {
  post(message: string | { exit: number }): void;
  onMessage(fn: (data: unknown) => void): void;
  onClose(fn: () => void): void;
  close(): void;
}

/** The part of Electron's MessagePortMain terminalPortFrom needs. */
export interface TerminalMainPort {
  on(event: 'message', listener: (e: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
}

/** Adapts a MessagePortMain to a TerminalPort. Nothing is posted once the port has closed. */
export function terminalPortFrom(port: TerminalMainPort): TerminalPort {
  let closed = false;
  port.on('close', () => {
    closed = true;
  });
  return {
    post: (message) => {
      if (!closed) port.postMessage(message);
    },
    onMessage: (fn) => {
      port.on('message', (e) => fn(e.data));
      port.start();
    },
    onClose: (fn) => {
      port.on('close', fn);
    },
    close: () => {
      closed = true;
      port.close();
    },
  };
}

/**
 * Makes node-pty's spawn-helper executable when it isn't. node-pty 1.1.0's npm package ships the darwin prebuild's
 * helper without its execute bit, and every spawn then fails with "posix_spawnp failed". The build makes it
 * executable before packaging (scripts/desktop-build.mjs); this covers a fresh `npm install` run from the checkout.
 */
export function makeExecutable(path: string): void {
  try {
    accessSync(path, constants.X_OK);
  } catch {
    try {
      chmodSync(path, 0o755);
    } catch {}
  }
}

/**
 * node-pty's spawn, loaded when the first terminal opens so an app whose native module is missing still starts;
 * the sentence that says what to do when it can't be loaded.
 */
export function loadNodePty(require: NodeJS.Require = createRequire(import.meta.url)): SpawnPty | string {
  try {
    const pty = require('node-pty') as { spawn: SpawnPty };
    const root = dirname(require.resolve('node-pty/package.json'));
    makeExecutable(join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'));
    return (file, args, o) => pty.spawn(file, args, o);
  } catch (e) {
    return `The terminal is not available because node-pty did not load (${messageOf(e)}). Run npm install, then npm run desktop:build.`;
  }
}

interface Terminal {
  windowId: number;
  pty: PtyProcess;
  port: TerminalPort;
  shell: string;
  exited: boolean;
  closed: boolean;
}

/**
 * Every running terminal, by id, each owned by the window (webContents id) that opened it. A window can resize or
 * close only its own. Closing kills the shell with SIGHUP, as closing a Terminal.app window does.
 */
export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>();
  /** The shells told to go that haven't reported their exit yet. */
  private readonly ending = new Set<PtyProcess>();
  /** Resolves each endAll that waits for `ending` to empty. */
  private readonly waiting = new Set<() => void>();
  private quitting = false;
  private nextId = 1;

  constructor(
    private readonly o: {
      /** node-pty's spawn, or why it can't be had (loadNodePty). Asked on every open, so it may load lazily. */
      spawn: () => SpawnPty | string;
      /** The login shell's environment, read at launch. */
      env: () => Record<string, string>;
      /** What each shell runs (readJobs); a test may fake it. */
      jobs?: (shellPids: number[]) => Map<number, string[]> | undefined;
      /** KILL_AFTER_MS, shorter in tests. */
      killAfterMs?: number;
    },
  ) {}

  /**
   * Starts a login shell for window `windowId` in `request.cwd`, which must pass terminalCwdAllowed against
   * `allowedFolders` (the folders the window's page reported; see there for what that does and doesn't guard).
   * `connect` makes the channel for the new id and hands the page its end; the returned port is the main process's.
   * If that fails, the shell just started is ended, so none is left without a pane.
   */
  open(
    windowId: number,
    request: TerminalOpenRequest,
    allowedFolders: Iterable<string>,
    connect: (id: string) => TerminalPort,
  ): TerminalOpened {
    if (this.quitting) return { ok: false, error: 'Quail is quitting, so no terminal can open.' };
    const folders = [...allowedFolders];
    if (!terminalCwdAllowed(request.cwd, folders))
      return {
        ok: false,
        error: folderGone(request.cwd, folders)
          ? `The folder ${request.cwd} is gone, so a terminal can't open there. Put it back, or start a conversation in another folder.`
          : 'The terminal can only open in a folder this window has open.',
      };
    if (this.running(windowId) >= MAX_TERMINALS_PER_WINDOW)
      return {
        ok: false,
        error: `This window already has ${MAX_TERMINALS_PER_WINDOW} terminals open. Close one to open another.`,
        full: true,
      };
    const spawn = this.o.spawn();
    if (typeof spawn === 'string') return { ok: false, error: spawn };
    const env = this.o.env();
    const shell = terminalShell(env.SHELL);
    let pty: PtyProcess;
    try {
      pty = spawn(shell.file, shell.args, {
        name: 'xterm-256color',
        cols: request.cols,
        rows: request.rows,
        cwd: request.cwd,
        env: terminalEnv(env),
      });
    } catch (e) {
      return { ok: false, error: `The terminal could not start ${shell.file}: ${messageOf(e)}.` };
    }
    const id = `t${this.nextId++}`;
    let port: TerminalPort;
    try {
      port = connect(id);
    } catch (e) {
      pty.onExit(() => this.reported(pty));
      this.kill(pty);
      return { ok: false, error: `The terminal started but could not reach this window: ${messageOf(e)}.` };
    }
    const terminal: Terminal = { windowId, pty, port, shell: shell.file, exited: false, closed: false };
    this.terminals.set(id, terminal);
    const brake = new OutputBrake(pty);
    const output = new OutputBatcher((text) => {
      if (terminal.closed) return;
      port.post(text);
      brake.sent(text.length);
    });
    pty.onData((data) => output.push(data));
    pty.onExit(({ exitCode }) => {
      output.flush();
      terminal.exited = true;
      this.reported(pty);
      if (terminal.closed) return;
      // The pane shows the exit and offers Restart, which opens a new terminal: this one is forgotten now, so
      // open-and-exit loops leave nothing behind, and its port closes once the exit has been delivered.
      port.post({ exit: exitCode });
      terminal.closed = true;
      if (this.terminals.get(id) === terminal) this.terminals.delete(id);
      setTimeout(() => port.close(), EXIT_PORT_GRACE_MS).unref?.();
    });
    port.onMessage((data) => {
      if (terminal.exited || terminal.closed) return;
      if (typeof data === 'string') pty.write(data);
      else brake.taken(asTaken(data) ?? 0);
    });
    // The page's end closed (its page unloaded): nobody can see or type into this shell any more.
    port.onClose(() => this.close(windowId, id));
    return { ok: true, id };
  }

  /** Resizes one of the window's terminals; an id it doesn't own, or one whose shell has exited, is ignored. */
  resize(windowId: number, id: string, cols: number, rows: number): void {
    const terminal = this.owned(windowId, id);
    if (!terminal || terminal.exited) return;
    try {
      terminal.pty.resize(cols, rows);
    } catch {}
  }

  /** Ends one of the window's terminals and closes its port. An id it doesn't own, or one already gone, does nothing. */
  close(windowId: number, id: string): void {
    const terminal = this.owned(windowId, id);
    if (!terminal) return;
    this.terminals.delete(id);
    this.end(terminal);
  }

  /** Ends every terminal of a window: it closed, reloaded, navigated or its renderer went away. */
  closeWindow(windowId: number): void {
    for (const [id, terminal] of this.terminals) if (terminal.windowId === windowId) this.close(windowId, id);
  }

  /** Ends every terminal. */
  closeAll(): void {
    for (const [id, terminal] of this.terminals) this.close(terminal.windowId, id);
  }

  /** Kills at once every shell that was ended and hasn't reported its exit. */
  killRemaining(): void {
    for (const pty of this.ending) killNow(pty);
  }

  /**
   * Ends every terminal for good, before the app exits, and resolves once each shell has reported its exit. The app
   * must wait for this: node-pty (1.1.0) reports an exit by calling JavaScript, and one it reports while Electron takes
   * its Node environment down, when none can run, aborts the app with an uncaught Napi::Error. A shell still there
   * after `hangUpMs` is killed (it ignores SIGHUP), and one not reported `killedMs` after that isn't waited for.
   */
  async endAll({ hangUpMs = QUIT_HANG_UP_MS, killedMs = QUIT_KILLED_MS } = {}): Promise<void> {
    this.quitting = true;
    this.closeAll();
    if (hangUpMs > 0) await this.allReported(hangUpMs);
    this.killRemaining();
    await this.allReported(killedMs);
  }

  /** Whether a terminal, of any window or of one, is running a command: Quit's question, and closing a window's. */
  hasBusyTerminal(windowId?: number): boolean {
    const asked = [...this.terminals.values()].filter((t) => windowId === undefined || t.windowId === windowId);
    return this.commandsIn(asked).length > 0;
  }

  /** Whether one of the window's terminals is running a command. False for an id it doesn't own. */
  isBusy(windowId: number, id: string): boolean {
    return this.commands(windowId, id).length > 0;
  }

  /** What one of the window's terminals is running, for a question that names it. Nothing for an id it doesn't own. */
  commands(windowId: number, id: string): string[] {
    const terminal = this.owned(windowId, id);
    return terminal ? this.commandsIn([terminal]) : [];
  }

  /** How many of the window's shells are still running; one that exited is forgotten as soon as it says so. */
  running(windowId: number): number {
    let n = 0;
    for (const terminal of this.terminals.values()) if (terminal.windowId === windowId && !terminal.exited) n++;
    return n;
  }

  /**
   * What the shells of these terminals run: their jobs, or the program that took a shell's place (`exec vim`), which
   * is no job. A shell nobody can say anything about counts as running a command, so the owner is asked.
   */
  private commandsIn(terminals: Terminal[]): string[] {
    const running = terminals.filter((t) => !t.exited);
    if (running.length === 0) return [];
    const jobs = (this.o.jobs ?? readJobs)(running.map((t) => t.pty.pid));
    return running.flatMap((t) => {
      const found = jobs?.get(t.pty.pid) ?? [];
      if (found.length > 0) return found;
      const foreground = foregroundOf(t.pty);
      if (foregroundIsBusy(foreground, t.shell)) return [basename(foreground)];
      return jobs ? [] : [UNKNOWN_COMMAND];
    });
  }

  private owned(windowId: number, id: string): Terminal | undefined {
    const terminal = this.terminals.get(id);
    return terminal?.windowId === windowId ? terminal : undefined;
  }

  private end(terminal: Terminal): void {
    terminal.closed = true;
    if (!terminal.exited) this.kill(terminal.pty);
    terminal.port.close();
  }

  /**
   * Hangs up on a shell (SIGHUP, as closing a Terminal.app window does) and closes the master side, then sends SIGKILL
   * if it still hasn't exited after killAfterMs: a shell that ignores SIGHUP must not outlive its pane. The timer
   * doesn't hold the app open.
   */
  private kill(pty: PtyProcess): void {
    this.ending.add(pty);
    try {
      pty.kill('SIGHUP');
    } catch {}
    try {
      pty.destroy?.();
    } catch {}
    const timer = setTimeout(() => {
      if (this.ending.has(pty)) killNow(pty);
    }, this.o.killAfterMs ?? KILL_AFTER_MS);
    timer.unref?.();
  }

  /** A shell has reported its exit. */
  private reported(pty: PtyProcess): void {
    this.ending.delete(pty);
    if (this.ending.size === 0) for (const done of this.waiting) done();
  }

  /** Resolves when every shell told to go has reported its exit, or after `ms`. */
  private allReported(ms: number): Promise<void> {
    if (this.ending.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
    });
  }
}

/** The name of the tty's foreground process, or nothing when the pty can't say any more. */
function foregroundOf(pty: PtyProcess): string {
  try {
    return pty.process;
  } catch {
    return '';
  }
}

function killNow(pty: PtyProcess): void {
  try {
    pty.kill('SIGKILL');
  } catch {}
}

function messageOf(error: unknown): string {
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === 'string' ? message : String(error);
}
