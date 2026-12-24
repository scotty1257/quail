import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { advice } from '../advice';
import { dataDir } from '../paths';
import { ensurePrivateDir } from '../privatefs';
import { inDesktopApp } from '../util/inapp';
import { ScreenError, type ScreenErrorCode } from './errors';
import { parseKeyCombo } from './keys';

/**
 * quail's way to see and drive the Mac desktop (issue #157): a small Swift helper (src/screen/helper.swift) compiled
 * with the Xcode command line tools on first use, run once per action, answering in JSON. Swift, not an npm package,
 * because the Accessibility, CGEvent and ScreenCaptureKit APIs are only a few lines from Swift and need nothing
 * installed beyond `xcode-select --install`.
 *
 * Safety lives in the helper, where a caller can't skip it: keys, scrolls and point clicks name the app they are for
 * and go nowhere unless that app is in front and isn't the terminal running quail; element numbers belong to one
 * snapshot and act only while the element still looks as it did.
 */

export { ScreenError, type ScreenErrorCode } from './errors';
export { FRAME_TOLERANCE, pixelsPerPoint, sameElement, toScreenPoint } from './geometry';
export { KEY_NAMES, MODIFIER_NAMES, onlyMoves, parseKeyCombo } from './keys';

/** The app input is meant for: its pid, and its bundle id when known so a reused pid can't take the input. */
export interface ScreenTarget {
  pid: number;
  bundleId?: string;
}

/** One helper run. Coordinates are global screen points, origin at the top-left of the main display. */
export type ScreenCommand =
  | { cmd: 'apps' }
  | { cmd: 'windows' }
  | { cmd: 'perms' }
  | { cmd: 'tree'; pid: number; window?: number; max?: number; depth?: number }
  | { cmd: 'press'; element: number; snapshot: string }
  | { cmd: 'screenshot'; out: string; window?: number; screen?: boolean; max?: number }
  | ({ cmd: 'click'; x: number; y: number; button?: 'left' | 'right'; count?: 1 | 2 } & ScreenTarget)
  | { cmd: 'click'; element: number; snapshot: string; button?: 'left' | 'right'; count?: 1 | 2 }
  | ({ cmd: 'type'; text: string } & ScreenTarget)
  | ({ cmd: 'key'; combo: string } & ScreenTarget)
  | ({ cmd: 'scroll'; dx?: number; dy?: number } & ScreenTarget)
  | { cmd: 'focus'; app: string | number };

/** A running app with windows (NSWorkspace's regular apps). */
export interface ScreenApp {
  name: string;
  bundleId: string | null;
  pid: number;
  frontmost: boolean;
}

/** A rectangle in screen points. */
export interface Bounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** An on-screen window; `title` is missing without the Screen Recording permission. */
export interface ScreenWindow {
  id: number;
  pid: number;
  app: string;
  title?: string;
  bounds: Bounds;
}

/** One element of a window's accessibility tree; `n` is what `press` and `click --element` take. */
export interface ScreenElement {
  n: number;
  /** Nesting level in the flattened list, for indenting. */
  depth: number;
  role: string;
  subrole?: string;
  title?: string;
  description?: string;
  value?: string;
  /** Placeholder text, for an empty field. */
  label?: string;
  bounds: Bounds;
  /** Present (false) only when the element is disabled. */
  enabled?: false;
  /** Present (true) only when the element has keyboard focus. */
  focused?: true;
}

/** A window's elements. `snapshot` must accompany any element number taken from it; `truncated` when `max` cut it. */
export interface ScreenTree {
  pid: number;
  window: number;
  snapshot: string;
  elements: ScreenElement[];
  truncated: boolean;
}

/**
 * A screenshot written as PNG (0600). To map an image pixel back to screen points use toScreenPoint:
 * x = origin.x + px * scale, y = origin.y + py * scale.
 */
export interface Screenshot {
  path: string;
  width: number;
  height: number;
  /** Screen points per image pixel. */
  scale: number;
  origin: { x: number; y: number };
}

/** Which privacy permissions the terminal running quail has. */
export interface ScreenPerms {
  accessibility: boolean;
  screenRecording: boolean;
}

/** Where to find the helper, whose element numbering to use and how long to wait. */
export interface ScreenOptions {
  /** The helper binary to run; tests pass a fake. Defaults to QUAIL_SCREEN_HELPER, else the compiled helper. */
  helper?: string;
  /**
   * Whose element numbering `tree`, `press` and `click --element` use: one per quail session, so two sessions never
   * act on each other's numbers. Defaults to one per process.
   */
  session?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** A Retina screenshot plus the PNG encode takes about a second; a busy machine can take many. */
const SCREENSHOT_TIMEOUT_MS = 30_000;
/** A clean `swiftc -O` build took 6 s on the development Mac; a cold toolchain can take much longer. */
const COMPILE_TIMEOUT_MS = 300_000;
/** The system swiftc, never one found on PATH: a stray `swiftc` earlier on PATH would build what quail then trusts. */
export const SWIFTC = '/usr/bin/swiftc';
/** This process's own snapshot file name when the caller names no session. */
const PROCESS_SESSION = `p${process.pid}-${randomBytes(4).toString('hex')}`;

/** The helper's command line for one command: the command name, then `--name value` pairs. */
export function helperArgs(c: ScreenCommand, state?: string): string[] {
  const args: string[] = [c.cmd];
  const add = (name: string, value: string | number | undefined) => {
    if (value !== undefined) args.push(`--${name}`, String(value));
  };
  const target = (t: ScreenTarget) => {
    add('pid', t.pid);
    add('bundle', t.bundleId);
  };
  switch (c.cmd) {
    case 'tree':
      add('pid', c.pid);
      add('window', c.window);
      add('max', c.max);
      add('depth', c.depth);
      add('state', state);
      break;
    case 'press':
      add('element', c.element);
      add('snapshot', c.snapshot);
      add('state', state);
      break;
    case 'screenshot':
      if (c.screen) args.push('--screen');
      else add('window', c.window);
      add('out', c.out);
      add('max', c.max);
      break;
    case 'click':
      if ('element' in c) {
        add('element', c.element);
        add('snapshot', c.snapshot);
        add('state', state);
      } else {
        add('x', c.x);
        add('y', c.y);
        target(c);
      }
      add('button', c.button);
      add('count', c.count);
      break;
    case 'type':
      add('text', normaliseNewlines(c.text));
      target(c);
      break;
    case 'key':
      add('combo', c.combo);
      target(c);
      break;
    case 'scroll':
      add('dx', c.dx);
      add('dy', c.dy);
      target(c);
      break;
    case 'focus':
      add('app', c.app);
      break;
  }
  return args;
}

/** CRLF and lone CR become LF, so pasted Windows text presses Return once per line. */
export const normaliseNewlines = (text: string) => text.replace(/\r\n?/g, '\n');

/** Whether a command reads or acts on a numbered snapshot, and so needs the session's state file. */
const usesSnapshot = (c: ScreenCommand) =>
  c.cmd === 'tree' || c.cmd === 'press' || (c.cmd === 'click' && 'element' in c);

const KNOWN_CODES = new Set<ScreenErrorCode>([
  'accessibility',
  'screen-recording',
  'gone',
  'focus',
  'self',
  'usage',
  'unsupported',
]);

/**
 * What a missing permission's error says in the desktop app. The helper's own words name the terminal, which is what
 * macOS lists for quail everywhere else.
 */
const APP_PERMISSION_HELP: Partial<Record<ScreenErrorCode, string>> = {
  accessibility:
    'Quail needs the Accessibility permission to read and control apps. Turn it on for Quail under System Settings → Privacy & Security → Accessibility, then quit and reopen Quail.',
  'screen-recording':
    'Quail needs the Screen Recording permission to take screenshots. Turn it on for Quail under System Settings → Privacy & Security → Screen Recording, then quit and reopen Quail.',
};

/**
 * The helper's answer as an object, or a ScreenError: its own `{error, code}` when it reported one (in the app's words
 * when `inApp`), else a plain description of what went wrong (a crash, output that isn't JSON).
 */
export function parseHelperOutput(
  command: string,
  r: { stdout: string; stderr: string; exitCode: number | null },
  inApp = inDesktopApp(),
): Record<string, unknown> {
  const text = r.stdout.trim();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  const object =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  if (object && typeof object.error === 'string') {
    const code = KNOWN_CODES.has(object.code as ScreenErrorCode) ? (object.code as ScreenErrorCode) : 'error';
    throw new ScreenError((inApp && APP_PERMISSION_HELP[code]) || object.error, code);
  }
  if (r.exitCode !== 0) {
    const why = lastLines(r.stderr || r.stdout) || `exit code ${r.exitCode}`;
    throw new ScreenError(`the screen helper failed on ${command}: ${why}`, 'error');
  }
  if (!object) {
    const shown = text.length > 200 ? `${text.slice(0, 200)}…` : text;
    throw new ScreenError(`the screen helper's answer to ${command} isn't JSON: ${shown || '(nothing)'}`, 'bad-output');
  }
  return object;
}

function lastLines(text: string, n = 3): string {
  return text.trim().split('\n').slice(-n).join(' ').trim();
}

/** A duration for a message: "0.2 s", "15 s". */
export function formatSeconds(ms: number): string {
  const s = ms / 1000;
  return `${s < 10 ? Number(s.toFixed(1)) : Math.round(s)} s`;
}

interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  notFound: boolean;
}

/** Runs a program to completion; never rejects, so each caller maps failures to its own message. */
function runProcess(file: string, args: string[], timeoutMs: number): Promise<ProcessResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: string | number; killed?: boolean }) | null;
        resolve({
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          exitCode: e ? (typeof e.code === 'number' ? e.code : null) : 0,
          timedOut: Boolean(e?.killed),
          notFound: e?.code === 'ENOENT',
        });
      },
    );
  });
}

/**
 * The Swift source: beside this module in a source checkout (src/screen/helper.swift), or copied next to the bundle
 * as dist/screen-helper.swift by scripts/build.mjs.
 */
export function helperSourcePath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, 'helper.swift'), join(here, 'screen-helper.swift')];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new ScreenError(`the screen helper's source is missing (looked for ${candidates[0]})`, 'build');
  return found;
}

/** The folder the compiled helper, snapshots and screenshots live in, read when called. */
export const helperDir = () => join(dataDir(), 'screen');

/** Where the helper built from `source` is cached: its name carries the source's hash, so an edit rebuilds it. */
export function helperBinaryPath(source: string | Buffer): string {
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return join(helperDir(), `helper-${hash}`);
}

/** The private file holding `session`'s element numbering; its folder is created 0700. */
export function snapshotPath(session: string = PROCESS_SESSION): string {
  if (!/^[\w.-]+$/.test(session)) throw new ScreenError(`${session} isn't a usable session name`, 'usage');
  const dir = join(helperDir(), 'snapshots');
  ensurePrivateDir(dir);
  return join(dir, `${session}.json`);
}

/** A new screenshot path in the private shots folder, which is created 0700. */
export function defaultShotPath(): string {
  const dir = join(helperDir(), 'shots');
  ensurePrivateDir(dir);
  return join(dir, `shot-${Date.now()}-${randomBytes(3).toString('hex')}.png`);
}

const NO_SWIFTC =
  "quail can't build its screen helper without swiftc; install Xcode command line tools: xcode-select --install";

const builds = new Map<string, Promise<string>>();

/** How ensureHelper builds: tests pass a fake compiler; `onBuild` runs just before a (slow) compile starts. */
export interface BuildOptions {
  sourcePath?: string;
  swiftc?: string;
  onBuild?: () => void;
}

/**
 * The compiled helper's path, building it first when this source hasn't been built yet. The build goes to a temp
 * name in a 0700 folder and is renamed into place, so a crash mid-build never leaves a broken binary to run, and two
 * callers in one process share one build. A cached binary that is a symlink or isn't the user's own is refused.
 * QUAIL_SCREEN_HELPER is for tests: when set, it names the helper to run instead.
 */
export async function ensureHelper(o: BuildOptions = {}): Promise<string> {
  const override = process.env.QUAIL_SCREEN_HELPER;
  if (override) return override;
  if (process.platform !== 'darwin') throw new ScreenError('the screen tools work on macOS only', 'not-macos');
  const sourcePath = o.sourcePath ?? helperSourcePath();
  const target = helperBinaryPath(readFileSync(sourcePath));
  if (cachedHelperIsUsable(target)) return target;
  let pending = builds.get(target);
  if (!pending) {
    o.onBuild?.();
    pending = compileHelper(sourcePath, target, o.swiftc ?? SWIFTC).finally(() => builds.delete(target));
    builds.set(target, pending);
  }
  return pending;
}

/** True when `target` is a plain file the user owns; false when there's nothing there yet; throws otherwise. */
function cachedHelperIsUsable(target: string): boolean {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(target);
  } catch {
    return false;
  }
  const uid = process.getuid?.();
  if (st.isSymbolicLink() || !st.isFile() || (uid !== undefined && st.uid !== uid))
    throw new ScreenError(
      `${target} isn't a screen helper quail built (it's a link or someone else's file); delete it and try again`,
      'build',
    );
  return true;
}

async function compileHelper(sourcePath: string, target: string, swiftc: string): Promise<string> {
  ensurePrivateDir(dirname(target));
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  // Swift 5 mode: the helper is a single-threaded tool, and Swift 6's strict concurrency checks add only noise.
  const r = await runProcess(swiftc, ['-O', '-swift-version', '5', '-o', tmp, sourcePath], COMPILE_TIMEOUT_MS);
  if (r.notFound || /xcrun: error|active developer (path|directory)/.test(r.stderr)) {
    rmSync(tmp, { force: true });
    throw new ScreenError(NO_SWIFTC, 'no-swiftc');
  }
  if (r.exitCode !== 0 || !existsSync(tmp)) {
    rmSync(tmp, { force: true });
    const why = r.timedOut ? 'swiftc took too long' : lastLines(r.stderr, 5) || `swiftc exit code ${r.exitCode}`;
    throw new ScreenError(`the screen helper didn't compile: ${why}`, 'build');
  }
  chmodSync(tmp, 0o700);
  renameSync(tmp, target);
  removeOldHelpers(target);
  return target;
}

/** Deletes helpers built from earlier versions of the source; they are never run again. */
function removeOldHelpers(keep: string): void {
  const dir = dirname(keep);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (path !== keep && /^helper-[0-9a-f]{16}$/.test(name)) rmSync(path, { force: true });
  }
}

/** What to do about a helper path that doesn't exist, by where the path came from. */
function missingHelper(helper: string, fromEnv: boolean): ScreenError {
  const fix = fromEnv ? 'unset or fix QUAIL_SCREEN_HELPER' : advice('screenHelper');
  return new ScreenError(`the screen helper isn't at ${helper}; ${fix}`, 'error');
}

/** Snapshots and screenshots older than this are deleted: they are only useful within one task. */
export const KEEP_FILES_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes snapshot files and screenshots older than a day from quail's private screen folders. Never throws: a file
 * that can't be read or removed is left for next time.
 */
export function pruneScreenFiles(now = Date.now()): number {
  let removed = 0;
  for (const dir of [join(helperDir(), 'snapshots'), join(helperDir(), 'shots')]) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      try {
        const st = statSync(path);
        if (st.isFile() && now - st.mtimeMs > KEEP_FILES_MS) {
          rmSync(path, { force: true });
          removed++;
        }
      } catch {}
    }
  }
  return removed;
}

/** Runs one command and returns the helper's JSON answer, or throws a ScreenError. */
export async function runScreen(c: ScreenCommand, o: ScreenOptions = {}): Promise<Record<string, unknown>> {
  pruneScreenFiles();
  const fromEnv = !o.helper && Boolean(process.env.QUAIL_SCREEN_HELPER);
  const helper = o.helper ?? (await ensureHelper());
  const timeoutMs = o.timeoutMs ?? (c.cmd === 'screenshot' ? SCREENSHOT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  const state = usesSnapshot(c) ? snapshotPath(o.session) : undefined;
  const r = await runProcess(helper, helperArgs(c, state), timeoutMs);
  if (r.notFound) throw missingHelper(helper, fromEnv);
  if (r.timedOut)
    throw new ScreenError(`the screen helper took longer than ${formatSeconds(timeoutMs)} on ${c.cmd}`, 'timeout');
  return parseHelperOutput(c.cmd, r);
}

/** Running apps with windows, frontmost marked. */
export async function listApps(o?: ScreenOptions): Promise<ScreenApp[]> {
  return (await runScreen({ cmd: 'apps' }, o)).apps as ScreenApp[];
}

/** On-screen windows, front to back. */
export async function listWindows(o?: ScreenOptions): Promise<ScreenWindow[]> {
  return (await runScreen({ cmd: 'windows' }, o)).windows as ScreenWindow[];
}

/** Whether the terminal running quail has the Accessibility and Screen Recording permissions. */
export async function screenPerms(o?: ScreenOptions): Promise<ScreenPerms> {
  const r = await runScreen({ cmd: 'perms' }, o);
  return { accessibility: r.accessibility === true, screenRecording: r.screenRecording === true };
}

/** An app's focused window (or `window`) as numbered elements, saved as this session's latest snapshot. */
export async function readTree(
  a: { pid: number; window?: number; max?: number; depth?: number },
  o?: ScreenOptions,
): Promise<ScreenTree> {
  return (await runScreen({ cmd: 'tree', ...a }, o)) as unknown as ScreenTree;
}

/** Presses element `element` of `snapshot` (AXPress); fails as `gone` when that snapshot is no longer the latest. */
export async function pressElement(a: { element: number; snapshot: string }, o?: ScreenOptions): Promise<void> {
  await runScreen({ cmd: 'press', ...a }, o);
}

/**
 * Captures a window (or the main screen) to a PNG whose long edge is at most `max` pixels (1280 by default). Without
 * `out` it goes in quail's private shots folder. A failed capture leaves no file behind.
 */
export async function takeScreenshot(
  a: { out?: string; window?: number; screen?: boolean; max?: number },
  o?: ScreenOptions,
): Promise<Screenshot> {
  // Absolute, so the helper can never read a path like "-x" as an option of screencapture.
  const out = a.out ? resolve(a.out) : defaultShotPath();
  const existed = existsSync(out);
  try {
    const r = await runScreen({ cmd: 'screenshot', ...a, out }, o);
    const shot = { path: r.path, width: r.width, height: r.height, scale: r.scale, origin: r.origin } as Screenshot;
    if (existsSync(out)) chmodSync(out, 0o600);
    return shot;
  } catch (e) {
    if (!existed) rmSync(out, { force: true });
    throw e;
  }
}

/**
 * Clicks a point in screen points in the target app (which must be in front, with its own window under the point),
 * or element `element` of `snapshot` (AXPress when a plain left click will do).
 */
export async function click(
  a:
    | ({ x: number; y: number; button?: 'left' | 'right'; count?: 1 | 2 } & ScreenTarget)
    | { element: number; snapshot: string; button?: 'left' | 'right'; count?: 1 | 2 },
  o?: ScreenOptions,
): Promise<void> {
  await runScreen({ cmd: 'click', ...('element' in a ? a : await withBundleId(a, o)) }, o);
}

/**
 * The target with its bundle id filled in from the running apps when the caller left it out: the helper requires it
 * for any app that has one, so a pid reused by another app can't take the input.
 */
export async function withBundleId<T extends ScreenTarget>(target: T, o?: ScreenOptions): Promise<T> {
  if (target.bundleId) return target;
  const app = (await listApps(o)).find((a) => a.pid === target.pid);
  if (!app) throw new ScreenError(`no app is running with pid ${target.pid}; list apps again`, 'gone');
  return app.bundleId ? { ...target, bundleId: app.bundleId } : target;
}

/** Types text into the target app, which must be in front; newlines press Return. */
export async function typeText(a: { text: string } & ScreenTarget, o?: ScreenOptions): Promise<void> {
  await runScreen({ cmd: 'type', ...(await withBundleId(a, o)) }, o);
}

/** Presses a key combination such as `cmd+shift+t`, `return` or `f5` in the target app, which must be in front. */
export async function pressKey(a: { combo: string } & ScreenTarget, o?: ScreenOptions): Promise<void> {
  const { modifiers, key } = parseKeyCombo(a.combo);
  const combo = [...modifiers, key].join('+');
  await runScreen({ cmd: 'key', ...(await withBundleId(a, o)), combo }, o);
}

/** Scrolls by lines where the mouse is, over the target app's window: positive dy scrolls down, positive dx right. */
export async function scroll(a: { dx?: number; dy?: number } & ScreenTarget, o?: ScreenOptions): Promise<void> {
  await runScreen({ cmd: 'scroll', ...(await withBundleId(a, o)) }, o);
}

/** Brings an app to the front by name, bundle id or pid; says whether it got there. */
export async function focusApp(app: string | number, o?: ScreenOptions): Promise<{ frontmost: boolean }> {
  const r = await runScreen({ cmd: 'focus', app }, o);
  return { frontmost: r.frontmost === true };
}
