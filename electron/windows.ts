import type { BrowserWindowConstructorOptions } from 'electron';
import { HIDDEN_TITLE_BAR_ARG, LIQUID_GLASS_ARG, type WindowState } from '../web/src/desktop';
import { parseRoute, type Route } from '../web/src/router';
import { linkAction } from './links';

/**
 * Where the window's buttons sit when the title bar is hidden, in points from the window's top-left corner. They are
 * centred on the page's top row, which runs from the main area's 16px padding down to the title line (48px), so its
 * middle is 32px down; y is the buttons' top edge, and macOS 26 draws them 14px tall. app.css leaves them room
 * (--quail-window-buttons-end), so a change here needs one there.
 */
export const WINDOW_BUTTONS = { x: 20, y: 25 };

/** A window's title bar: its options, and the arguments that tell its pages about it. */
export interface TitleBar {
  window: Pick<
    BrowserWindowConstructorOptions,
    'titleBarStyle' | 'trafficLightPosition' | 'vibrancy' | 'visualEffectState' | 'backgroundColor'
  >;
  /** webPreferences.additionalArguments, which the preload reads into DesktopBridge.titleBarHidden. */
  args: string[];
}

/**
 * The title bar of a window opened on `route`. An app window has none, as a Mac app with a sidebar has none: the page
 * runs to the top edge, its top row moves the window, and the window's buttons sit on that row. A document window
 * keeps the standard bar, which carries the file's icon (⌘-click it for the folders above). A window keeps the bar it
 * opened with whatever page it later shows, since macOS can't change it.
 *
 * An app window is also frosted glass under the page, with a clear background so the material shows: app.css paints
 * the main area solid and the sidebar with --quail-sidebar-glass, so what is behind the window tints the sidebar and
 * nothing else. The material is the HUD's, the clearest macOS offers (56% of the desktop through it in dark mode,
 * 48% in light); the sidebar material let only 18% through, so the sidebar read as solid. It stays on while the
 * window is in the background ('active'): with 'followWindow' it went flat whenever another app was in front.
 *
 * With `glass` (the Liquid Glass add-on loaded, electron/glass.ts) the page is told so too, and lays its sidebar over
 * the glass panel instead of painting the glass itself.
 */
export function titleBarFor(route: Route, glass = false): TitleBar {
  if (route.page === 'document') return { window: {}, args: [] };
  return {
    window: {
      titleBarStyle: 'hidden',
      trafficLightPosition: WINDOW_BUTTONS,
      vibrancy: 'hud',
      visualEffectState: 'active',
      backgroundColor: '#00000000',
    },
    args: glass ? [HIDDEN_TITLE_BAR_ARG, LIQUID_GLASS_ARG] : [HIDDEN_TITLE_BAR_ARG],
  };
}

/**
 * The app's windows as saved between launches (userData/windows.json), and what a page may say about its window.
 * Both come from outside the main process's own code (a file on disk, a renderer), so each is read field by field and
 * anything malformed is dropped rather than trusted.
 */

export interface WindowRecord {
  /** The page's path and query, as the address bar shows it: /c/<id>, /sessions?q=… */
  path: string;
  bounds?: { x: number; y: number; width: number; height: number };
}

/** The most windows a launch reopens, so a runaway file can't open hundreds. */
export const MAX_WINDOWS = 10;

/** Pages never reopened: the app has no sign-in, and an unknown page is better replaced by Home. */
const NOT_RESTORED = new Set<Route['page']>(['signin', 'enroll', 'approve', 'notFound']);

/** The windows to reopen from what windows.json held: at most MAX_WINDOWS, each a page of the app. */
export function restorable(saved: unknown): WindowRecord[] {
  if (!Array.isArray(saved)) return [];
  const records: WindowRecord[] = [];
  for (const item of saved) {
    if (records.length === MAX_WINDOWS) break;
    const record = asRecord(item);
    if (record) records.push(record);
  }
  return records;
}

/** A saved window, or undefined when its path isn't a page of the app. Bounds that are malformed are left out. */
function asRecord(item: unknown): WindowRecord | undefined {
  if (typeof item !== 'object' || item === null) return undefined;
  const { path, bounds } = item as { path?: unknown; bounds?: unknown };
  if (typeof path !== 'string' || !path.startsWith('/')) return undefined;
  if (NOT_RESTORED.has(parseRoute(path).page)) return undefined;
  const checked = asBounds(bounds);
  return checked ? { path, bounds: checked } : { path };
}

function asBounds(value: unknown): WindowRecord['bounds'] {
  if (typeof value !== 'object' || value === null) return undefined;
  const { x, y, width, height } = value as Record<string, unknown>;
  const finite = [x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n));
  if (!finite || (width as number) <= 0 || (height as number) <= 0) return undefined;
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

type Bounds = NonNullable<WindowRecord['bounds']>;

/** How much of a reopened window must be on a screen, in points each way, for it to be found and dragged. */
const MIN_VISIBLE = 50;

/**
 * Where to reopen a saved window: its bounds when enough of it lands on one of the screens' work areas, else only its
 * size, so a window saved on a display that is now unplugged opens where the system puts new windows.
 */
export function visibleBounds(bounds: Bounds, workAreas: Bounds[]): Bounds | Pick<Bounds, 'width' | 'height'> {
  const shows = (area: Bounds) => {
    const across = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
    const down = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
    return across >= MIN_VISIBLE && down >= MIN_VISIBLE;
  };
  return workAreas.some(shows) ? bounds : { width: bounds.width, height: bounds.height };
}

/** How far down and right of the window in front a new one opens, in points: enough to see and click each one. */
const CASCADE_STEP = 24;

/**
 * Where to open a window that has no place of its own: a step down and right of the one in front, as Mac apps do, on
 * the same screen, starting again at its top left when the next step would run off it. `open` is every open window,
 * the one in front first; a spot one of them holds is stepped past, since files opened together all start from the
 * same window. Undefined with no window open, which leaves the place to the system.
 */
export function cascadedSpot(
  size: Pick<Bounds, 'width' | 'height'>,
  open: Bounds[],
  workAreas: Bounds[],
): Pick<Bounds, 'x' | 'y'> | undefined {
  const [front] = open;
  if (!front) return undefined;
  const area = workAreas.find((a) => holdsCentre(a, front)) ?? workAreas[0];
  const fits = (spot: Pick<Bounds, 'x' | 'y'>) =>
    !area || (spot.x + size.width <= area.x + area.width && spot.y + size.height <= area.y + area.height);
  const taken = (spot: Pick<Bounds, 'x' | 'y'>) =>
    open.some((w) => Math.abs(w.x - spot.x) < CASCADE_STEP / 2 && Math.abs(w.y - spot.y) < CASCADE_STEP / 2);
  const step = (from: Pick<Bounds, 'x' | 'y'>) => ({ x: from.x + CASCADE_STEP, y: from.y + CASCADE_STEP });
  let spot = step(front);
  let restarted = false;
  while (taken(spot) || (!fits(spot) && !restarted)) {
    // Once from the corner is enough: past that, running a little off the screen beats covering a window.
    if (area && !fits(spot) && !restarted) {
      restarted = true;
      spot = { x: area.x, y: area.y };
    } else spot = step(spot);
  }
  return spot;
}

/** Whether a window's middle is on a screen, which is the screen the window belongs to. */
function holdsCentre(area: Bounds, win: Bounds): boolean {
  const x = win.x + win.width / 2;
  const y = win.y + win.height / 2;
  return x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height;
}

/** The path and query of one of the app's own pages, the part a WindowRecord keeps; undefined for any other address. */
export function pagePath(url: string): string | undefined {
  if (linkAction(url) !== 'internal') return undefined;
  const parsed = new URL(url);
  return parsed.pathname + parsed.search;
}

/** The parts of a WindowState that are true, false or left out. */
const OPTIONAL_FLAGS = [
  'allowHeld',
  'questionWaiting',
  'sidebarHidden',
  'canGoBack',
  'canGoForward',
  'hasPrevious',
  'hasNext',
  'canQuote',
] as const satisfies readonly (keyof WindowState)[];

/** What a page said about its window (DesktopBridge.state), or undefined when it isn't that shape. */
export function asWindowState(value: unknown): WindowState | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const said = value as Record<string, unknown>;
  const { sessionId, cwd, canStop, approvalWaiting } = said;
  if (typeof canStop !== 'boolean' || typeof approvalWaiting !== 'boolean') return undefined;
  if (!optionalString(sessionId) || !optionalString(cwd)) return undefined;
  const flags: Pick<WindowState, (typeof OPTIONAL_FLAGS)[number]> = {};
  for (const name of OPTIONAL_FLAGS) {
    const flag = said[name];
    if (flag === undefined) continue;
    if (typeof flag !== 'boolean') return undefined;
    flags[name] = flag;
  }
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(cwd === undefined ? {} : { cwd }),
    canStop,
    approvalWaiting,
    ...flags,
  };
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

/**
 * How Settings opens from ⌘, or the engine-stopped notification: a `settings` command when the focused window's page
 * takes commands, so it routes there in place and keeps an unsent message and its images (which live only in the
 * page); a load of the Settings page when that page can't take commands; a new window when no window is focused.
 */
export function settingsOpening(
  focusedId: number | undefined,
  listens: (id: number) => boolean,
): 'command' | 'load' | 'newWindow' {
  if (focusedId === undefined) return 'newWindow';
  return listens(focusedId) ? 'command' : 'load';
}

/**
 * Commands for windows whose page may not be listening yet. A page listens for commands once it has said what it
 * shows (its first WindowState), so a folder dropped on the Dock at launch, or sent to a window that just opened or is
 * loading another page, waits for that rather than being lost. Windows are by webContents id.
 */
export class CommandInbox<C> {
  private readonly held = new Map<number, C[]>();
  private readonly ready = new Set<number>();

  constructor(private readonly deliver: (id: number, command: C) => void) {}

  /** Delivers `command` now if the window's page listens, else when it does. */
  send(id: number, command: C): void {
    if (this.ready.has(id)) {
      this.deliver(id, command);
      return;
    }
    this.held.set(id, [...(this.held.get(id) ?? []), command]);
  }

  /** Whether the window's page takes commands now: it has said what it shows and hasn't since navigated or closed. */
  listens(id: number): boolean {
    return this.ready.has(id);
  }

  /** The window's page said what it shows, so it listens: what it was sent meanwhile goes now, in order. */
  listening(id: number): void {
    this.ready.add(id);
    const held = this.held.get(id) ?? [];
    this.held.delete(id);
    for (const command of held) this.deliver(id, command);
  }

  /** The window is loading a page, which doesn't listen until it says what it shows. */
  reloading(id: number): void {
    this.ready.delete(id);
  }

  /** The window closed: what it never took is dropped. */
  closed(id: number): void {
    this.ready.delete(id);
    this.held.delete(id);
  }
}
