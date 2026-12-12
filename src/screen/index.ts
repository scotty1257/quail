import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir } from '../paths';
import { ensurePrivateDir } from '../privatefs';

/**
 * quail's way to see and drive the Mac desktop (issue #157): a small Swift helper (src/screen/helper.swift) compiled
 * with the Xcode command line tools on first use, run once per action, answering in JSON. Swift, not an npm package,
 * because the Accessibility, CGEvent and ScreenCaptureKit APIs are only a few lines from Swift and need nothing
 * installed beyond `xcode-select --install`.
 */

/** Why a screen action failed, so a caller can tell a missing permission from a stale element number. */
export type ScreenErrorCode =
  | 'accessibility'
  | 'screen-recording'
  | 'gone'
  | 'usage'
  | 'unsupported'
  | 'timeout'
  | 'no-swiftc'
  | 'build'
  | 'bad-output'
  | 'not-macos'
  | 'error';

/** A screen action that failed, with a message written for the user (or the model) to act on. */
export class ScreenError extends Error {
  constructor(
    message: string,
    readonly code: ScreenErrorCode,
  ) {
    super(message);
    this.name = 'ScreenError';
  }
}

/** One helper run. Coordinates are global screen points, origin at the top-left of the main display. */
export type ScreenCommand =
  | { cmd: 'apps' }
  | { cmd: 'windows' }
  | { cmd: 'perms' }
  | { cmd: 'tree'; pid: number; window?: number; max?: number; depth?: number }
  | { cmd: 'press'; element: number }
  | { cmd: 'screenshot'; out: string; window?: number; screen?: boolean; max?: number }
  | { cmd: 'click'; x: number; y: number; button?: 'left' | 'right'; count?: 1 | 2 }
  | { cmd: 'click'; element: number; button?: 'left' | 'right'; count?: 1 | 2 }
  | { cmd: 'type'; text: string }
  | { cmd: 'key'; combo: string }
  | { cmd: 'scroll'; dx?: number; dy?: number }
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

/** A window's elements; `truncated` when the `max` limit cut the list short. */
export interface ScreenTree {
  pid: number;
  window: number;
  elements: ScreenElement[];
  truncated: boolean;
}

/**
 * A screenshot written as PNG. To map an image pixel (px, py) back to screen points:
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

/** Where to find the helper and how long to wait for it. */
export interface ScreenOptions {
  /** The helper binary to run; tests pass a fake. Defaults to QUAIL_SCREEN_HELPER, else the compiled helper. */
  helper?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** A Retina screenshot plus the PNG encode takes about a second; a busy machine can take many. */
const SCREENSHOT_TIMEOUT_MS = 30_000;
/** A clean `swiftc -O` build took 6 s on the development Mac; a cold toolchain can take much longer. */
const COMPILE_TIMEOUT_MS = 300_000;

/** The helper's command line for one command: the command name, then `--name value` pairs. */
export function helperArgs(c: ScreenCommand): string[] {
  const args: string[] = [c.cmd];
  const add = (name: string, value: string | number | undefined) => {
    if (value !== undefined) args.push(`--${name}`, String(value));
  };
  switch (c.cmd) {
    case 'tree':
      add('pid', c.pid);
      add('window', c.window);
      add('max', c.max);
      add('depth', c.depth);
      break;
    case 'press':
      add('element', c.element);
      break;
    case 'screenshot':
      if (c.screen) args.push('--screen');
      else add('window', c.window);
      add('out', c.out);
      add('max', c.max);
      break;
    case 'click':
      if ('element' in c) add('element', c.element);
      else {
        add('x', c.x);
        add('y', c.y);
      }
      add('button', c.button);
      add('count', c.count);
      break;
    case 'type':
      add('text', c.text);
      break;
    case 'key':
      add('combo', c.combo);
      break;
    case 'scroll':
      add('dx', c.dx);
      add('dy', c.dy);
      break;
    case 'focus':
      add('app', c.app);
      break;
  }
  return args;
}

const KNOWN_CODES = new Set<ScreenErrorCode>(['accessibility', 'screen-recording', 'gone', 'usage', 'unsupported']);

/**
 * The helper's answer as an object, or a ScreenError: its own `{error, code}` when it reported one, else a plain
 * description of what went wrong (a crash, output that isn't JSON).
 */
export function parseHelperOutput(
  command: string,
  r: { stdout: string; stderr: string; exitCode: number | null },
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
    throw new ScreenError(object.error, code);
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

/** The folder the compiled helper and its element numbering live in, read when called. */
export const helperDir = () => join(dataDir(), 'screen');

/** Where the helper built from `source` is cached: its name carries the source's hash, so an edit rebuilds it. */
export function helperBinaryPath(source: string | Buffer): string {
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return join(helperDir(), `helper-${hash}`);
}

const NO_SWIFTC =
  "quail can't build its screen helper without swiftc; install Xcode command line tools: xcode-select --install";

const builds = new Map<string, Promise<string>>();

/**
 * The compiled helper's path, building it first when this source hasn't been built yet. The build goes to a temp
 * name in a 0700 folder and is renamed into place, so a crash mid-build never leaves a broken binary to run, and two
 * callers in one process share one build. QUAIL_SCREEN_HELPER, when set, names a helper to use instead.
 */
export async function ensureHelper(o: { sourcePath?: string } = {}): Promise<string> {
  const override = process.env.QUAIL_SCREEN_HELPER;
  if (override) return override;
  if (process.platform !== 'darwin') throw new ScreenError('the screen tools work on macOS only', 'not-macos');
  const sourcePath = o.sourcePath ?? helperSourcePath();
  const target = helperBinaryPath(readFileSync(sourcePath));
  if (existsSync(target)) return target;
  const pending = builds.get(target) ?? compileHelper(sourcePath, target).finally(() => builds.delete(target));
  builds.set(target, pending);
  return pending;
}

async function compileHelper(sourcePath: string, target: string): Promise<string> {
  ensurePrivateDir(dirname(target));
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  // Swift 5 mode: the helper is a single-threaded tool, and Swift 6's strict concurrency checks add only noise.
  const r = await runProcess('swiftc', ['-O', '-swift-version', '5', '-o', tmp, sourcePath], COMPILE_TIMEOUT_MS);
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

/** Runs one command and returns the helper's JSON answer, or throws a ScreenError. */
export async function runScreen(c: ScreenCommand, o: ScreenOptions = {}): Promise<Record<string, unknown>> {
  const helper = o.helper ?? (await ensureHelper());
  const timeoutMs = o.timeoutMs ?? (c.cmd === 'screenshot' ? SCREENSHOT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  const r = await runProcess(helper, helperArgs(c), timeoutMs);
  if (r.notFound) throw new ScreenError(`the screen helper isn't at ${helper}`, 'error');
  if (r.timedOut)
    throw new ScreenError(
      `the screen helper took longer than ${Math.round(timeoutMs / 1000)} s on ${c.cmd}`,
      'timeout',
    );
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

/** An app's focused window (or `window`) as numbered elements; the numbering holds until the next tree. */
export async function readTree(
  a: { pid: number; window?: number; max?: number; depth?: number },
  o?: ScreenOptions,
): Promise<ScreenTree> {
  return (await runScreen({ cmd: 'tree', ...a }, o)) as unknown as ScreenTree;
}

/** Presses element `n` of the last tree (AXPress). */
export async function pressElement(element: number, o?: ScreenOptions): Promise<void> {
  await runScreen({ cmd: 'press', element }, o);
}

/** Captures a window (or the main screen) to a PNG whose long edge is at most `max` pixels (1280 by default). */
export async function takeScreenshot(
  a: { out: string; window?: number; screen?: boolean; max?: number },
  o?: ScreenOptions,
): Promise<Screenshot> {
  const r = await runScreen({ cmd: 'screenshot', ...a }, o);
  return { path: r.path, width: r.width, height: r.height, scale: r.scale, origin: r.origin } as Screenshot;
}

/** Clicks a point in screen points, or element `n` of the last tree (AXPress when a plain left click will do). */
export async function click(
  a:
    | { x: number; y: number; button?: 'left' | 'right'; count?: 1 | 2 }
    | { element: number; button?: 'left' | 'right'; count?: 1 | 2 },
  o?: ScreenOptions,
): Promise<void> {
  await runScreen({ cmd: 'click', ...a }, o);
}

/** Types text into whatever has keyboard focus; newlines press Return. */
export async function typeText(text: string, o?: ScreenOptions): Promise<void> {
  await runScreen({ cmd: 'type', text }, o);
}

/** Presses a key combination such as `cmd+shift+t`, `return` or `f5`. */
export async function pressKey(combo: string, o?: ScreenOptions): Promise<void> {
  await runScreen({ cmd: 'key', combo }, o);
}

/** Scrolls by lines where the mouse is: positive dy scrolls down, positive dx right. */
export async function scroll(a: { dx?: number; dy?: number }, o?: ScreenOptions): Promise<void> {
  await runScreen({ cmd: 'scroll', ...a }, o);
}

/** Brings an app to the front by name, bundle id or pid; says whether it got there. */
export async function focusApp(app: string | number, o?: ScreenOptions): Promise<{ frontmost: boolean }> {
  const r = await runScreen({ cmd: 'focus', app }, o);
  return { frontmost: r.frontmost === true };
}
