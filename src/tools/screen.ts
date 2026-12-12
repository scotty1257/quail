import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import type { Message } from 'ollama';
import { z } from 'zod';
import {
  click,
  focusApp,
  listApps,
  listWindows,
  normaliseNewlines,
  parseKeyCombo,
  pressKey,
  readTree,
  type ScreenApp,
  type ScreenElement,
  ScreenError,
  type ScreenOptions,
  type ScreenTree,
  scroll,
  takeScreenshot,
  toScreenPoint,
  typeText,
} from '../screen';
import { defineTool, type Risk, type ToolDef, type ToolResult } from './registry';

/** The tool's name. */
export const SCREEN_TOOL = 'screen';

const ACTIONS = ['apps', 'look', 'screenshot', 'click', 'type', 'key', 'scroll', 'focus'] as const;
type Action = (typeof ACTIONS)[number];

/** Actions that show the model what is on screen: safe to run, but they taint the conversation (see egress.ts). */
export const SCREEN_READS: ReadonlySet<string> = new Set<Action>(['apps', 'look', 'screenshot']);

/** The most elements one look asks the helper for, and the most characters of them the model gets. */
export const LOOK_MAX_ELEMENTS = 150;
export const LOOK_MAX_CHARS = 6000;
/** A text value longer than this is cut in a look line: the line is for finding the control, not reading a document. */
const VALUE_CHARS = 100;

/**
 * How many screenshots keep their image in the conversation. A screenshot costs about 1,000–1,500 prompt tokens on a
 * vision model, and quail's token estimate doesn't count images, so they can't pile up unbounded. But dropping an
 * image edits an earlier message, and the server then re-reads everything after it (the cache prefix breaks there).
 * Dropping the oldest at every new screenshot (keep the last 2) re-reads about two screenshots' worth of history each
 * time; letting them collect until there are more than this many and then dropping all but the newest re-reads that
 * history once per MAX_SCREENSHOTS shots instead, so it costs about a third as much prefill for at most ~5k tokens of
 * images held. Compaction-only pruning would never re-read, but the images would be invisible to the context budget
 * until then.
 */
export const MAX_SCREENSHOTS = 3;
/** What replaces a dropped screenshot's image, after its text. */
export const SCREENSHOT_REMOVED = '[earlier screenshot removed]';

/** What the tool remembers between calls in one session, so the model never handles snapshot ids or pids. */
interface ScreenState {
  /** The helper's element-numbering session. */
  session: string;
  /** The last look: whose window it was and its elements by number. */
  look?: { app: ScreenApp; snapshot: string; elements: Map<number, ScreenElement> };
  /** The last screenshot: whose window, and how its pixels map to screen points. */
  shot?: { app: ScreenApp; scale: number; origin: { x: number; y: number }; width: number; height: number };
}

type Args = {
  action: Action;
  app?: string;
  element?: number;
  x?: number;
  y?: number;
  text?: string;
  keys?: string;
  dy?: number;
};

/** "AXTextField" → "text field", "AXPopUpButton" → "pop up button". */
export function roleName(role: string): string {
  return role
    .replace(/^AX/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase();
}

const quote = (s: string, max = VALUE_CHARS) => JSON.stringify(s.length > max ? `${s.slice(0, max)}…` : s);

/** One element as a look line: `12 button "Save"`, `13 text field "Name" = "Ada"`, indented by its depth. */
export function elementLine(e: ScreenElement): string {
  const name = e.title || e.description;
  const parts = [`${' '.repeat(Math.min(e.depth, 8))}${e.n} ${roleName(e.role)}`];
  if (name) parts.push(quote(name));
  else if (e.label) parts.push(`(placeholder ${quote(e.label)})`);
  if (e.value !== undefined && e.value !== '' && e.value !== name) parts.push(`= ${quote(e.value)}`);
  if (e.enabled === false) parts.push('(disabled)');
  if (e.focused) parts.push('(focused)');
  return parts.join(' ');
}

/** A short description of an element for an approval label: `button "Save"`. */
function elementBrief(e: ScreenElement): string {
  const name = e.title || e.description || e.label;
  return name ? `${roleName(e.role)} ${quote(name, 40)}` : roleName(e.role);
}

/**
 * What look returns: a header naming the app and window, then one line per element, cut at LOOK_MAX_CHARS with a
 * note saying how many were left out.
 */
export function formatLook(app: ScreenApp, tree: ScreenTree): string {
  const window = tree.elements.find((e) => e.role === 'AXWindow' || e.role === 'AXSheet');
  const title = window?.title ? ` window ${quote(window.title, 80)}` : ' front window';
  const lines = [`${app.name}${title} (act on these numbers with click, element):`];
  let size = lines[0].length;
  let shown = 0;
  for (const e of tree.elements) {
    const line = elementLine(e);
    if (size + line.length + 1 > LOOK_MAX_CHARS) break;
    lines.push(line);
    size += line.length + 1;
    shown++;
  }
  const left = tree.elements.length - shown;
  if (left > 0 || tree.truncated)
    lines.push(
      `… ${left > 0 ? `${left} more elements` : 'more elements'} not shown; take a screenshot to see the rest`,
    );
  if (!tree.elements.length) lines.push('(no elements: the window has no accessible controls; take a screenshot)');
  return lines.join('\n');
}

/** apps' answer: one line per app, the front one marked. */
export function formatApps(apps: ScreenApp[]): string {
  if (!apps.length) return 'No apps with windows are running.';
  return apps.map((a) => `${a.name}${a.bundleId ? ` (${a.bundleId})` : ''}${a.frontmost ? ' [front]' : ''}`).join('\n');
}

/**
 * The running app `query` names: a pid, a bundle id or a name (case ignored), else the one app whose name contains
 * it. Undefined when none or several match.
 */
export function findApp(apps: ScreenApp[], query: string): ScreenApp | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return;
  const exact = apps.find((a) => String(a.pid) === q || a.bundleId?.toLowerCase() === q || a.name.toLowerCase() === q);
  if (exact) return exact;
  const partial = apps.filter((a) => a.name.toLowerCase().includes(q));
  return partial.length === 1 ? partial[0] : undefined;
}

/** The app a call names, or the front app; a ScreenError the model can act on when there is no such app. */
async function appNamedOrFront(query: string | undefined, o: ScreenOptions): Promise<ScreenApp> {
  const apps = await listApps(o);
  if (query) {
    const app = findApp(apps, query);
    if (app) return app;
    throw new ScreenError(
      `no running app matches ${quote(query, 60)}; running apps: ${apps.map((a) => a.name).join(', ')}`,
      'usage',
    );
  }
  const front = apps.find((a) => a.frontmost);
  if (!front) throw new ScreenError('no app is in front; name one with app', 'usage');
  return front;
}

/**
 * The app an input action (type, key, scroll) goes to: the one named, else the one last looked at. Never a guess at
 * whatever is in front, since that is usually quail's own terminal.
 */
async function inputTarget(query: string | undefined, state: ScreenState, o: ScreenOptions): Promise<ScreenApp> {
  if (query) return refuseSelf(await appNamedOrFront(query, o));
  if (state.look) return refuseSelf(state.look.app);
  throw new ScreenError('say which app with app, or look at it first', 'usage');
}

/** Bundle ids of terminals by their TERM_PROGRAM, for the ones whose name doesn't give it away. */
const TERMINAL_BUNDLES: Record<string, string> = {
  apple_terminal: 'com.apple.Terminal',
  'iterm.app': 'com.googlecode.iterm2',
  ghostty: 'com.mitchellh.ghostty',
  wezterm: 'com.github.wez.wezterm',
  vscode: 'com.microsoft.VSCode',
  warpterminal: 'dev.warp.Warp-Stable',
};

/**
 * Apps where typed text or a click can run commands: terminals, editors with a built-in terminal, and the apps that
 * run scripts. Input to one always asks (see commandAppReason), and when quail can't tell which terminal it runs in,
 * the terminals and editors here count as quail's own (see isQuailTerminal). Names and bundle ids, lower case.
 */
const COMMAND_APPS: { names: string[]; bundles: string[]; terminal: boolean }[] = [
  { names: ['terminal'], bundles: ['com.apple.terminal'], terminal: true },
  { names: ['iterm', 'iterm2'], bundles: ['com.googlecode.iterm2'], terminal: true },
  { names: ['ghostty'], bundles: ['com.mitchellh.ghostty'], terminal: true },
  { names: ['wezterm'], bundles: ['com.github.wez.wezterm'], terminal: true },
  { names: ['warp'], bundles: ['dev.warp.warp-stable', 'dev.warp.warp'], terminal: true },
  { names: ['rex'], bundles: ['com.superlogical.rex'], terminal: true },
  { names: ['kitty'], bundles: ['net.kovidgoyal.kitty'], terminal: true },
  { names: ['alacritty'], bundles: ['org.alacritty', 'io.alacritty'], terminal: true },
  { names: ['hyper'], bundles: ['co.zeit.hyper'], terminal: true },
  { names: ['tabby'], bundles: ['org.tabby'], terminal: true },
  { names: ['visual studio code', 'code'], bundles: ['com.microsoft.vscode'], terminal: true },
  { names: ['cursor'], bundles: ['com.todesktop.230313mzl4w4u92'], terminal: true },
  { names: ['windsurf'], bundles: ['com.exafunction.windsurf'], terminal: true },
  { names: ['zed'], bundles: ['dev.zed.zed'], terminal: true },
  { names: ['script editor'], bundles: ['com.apple.scripteditor2'], terminal: false },
  { names: ['automator'], bundles: ['com.apple.automator'], terminal: false },
  { names: ['shortcuts'], bundles: ['com.apple.shortcuts'], terminal: false },
];

/** The COMMAND_APPS entry for a running app, matched by bundle id or exact name. */
const commandApp = (app: ScreenApp) => {
  const name = app.name.toLowerCase();
  const bundle = app.bundleId?.toLowerCase();
  return COMMAND_APPS.find((c) => c.names.includes(name) || (!!bundle && c.bundles.includes(bundle)));
};

/**
 * Whether what the model typed as `app` could name an app that runs commands. Judged on the text alone, before the
 * app is looked up, so it errs towards yes: "term" or "code" count, as findApp would match them by part of a name.
 */
function mayNameCommandApp(query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return COMMAND_APPS.some((c) => c.bundles.includes(q) || c.names.some((n) => n.includes(q) || q.includes(n)));
}

/** quail's own terminal as the environment names it: a bundle id, or TERM_PROGRAM unless it's a multiplexer. */
function ownTerminal(env: NodeJS.ProcessEnv): { bundle?: string; program?: string } | undefined {
  const bundle = env.__CFBundleIdentifier?.trim().toLowerCase() || undefined;
  const raw = env.TERM_PROGRAM?.trim().toLowerCase();
  const program = raw && raw !== 'tmux' && raw !== 'screen' ? raw : undefined;
  return bundle || program ? { bundle, program } : undefined;
}

/**
 * Whether `app` is the terminal quail runs in, judged from the environment: its bundle id (`__CFBundleIdentifier`,
 * set when the terminal launched the shell) or TERM_PROGRAM, matched to a known bundle, the app's name or the last
 * part of its bundle id. The helper refuses its own ancestors too, but it can't see the terminal app when a
 * terminal's server process sits between (Rex: the shell's parent is "Rex Server", launched by launchd, not the Rex
 * app). When the environment names no terminal (TERM_PROGRAM unset, or tmux), every terminal and editor in
 * COMMAND_APPS counts as quail's own.
 */
export function isQuailTerminal(app: ScreenApp, env: NodeJS.ProcessEnv = process.env): boolean {
  const own = ownTerminal(env);
  if (!own) return !!commandApp(app)?.terminal;
  const bundle = app.bundleId?.toLowerCase();
  if (own.bundle && bundle === own.bundle) return true;
  const program = own.program;
  if (!program) return false;
  const known = TERMINAL_BUNDLES[program]?.toLowerCase();
  const short = program.replace(/\.app$/, '');
  return (
    (!!known && bundle === known) || app.name.toLowerCase() === short || (!!bundle && bundle.endsWith(`.${short}`))
  );
}

/** Refuses input for quail's own terminal: the model would be typing into its own conversation. */
function refuseSelf(app: ScreenApp): ScreenApp {
  if (!isQuailTerminal(app)) return app;
  if (!ownTerminal(process.env))
    throw new ScreenError(
      `quail can't tell which terminal it runs in, so it won't send clicks or keys to ${app.name} or any other terminal app`,
      'self',
    );
  throw new ScreenError(`${app.name} is running quail itself; quail won't send it clicks or keys`, 'self');
}

/**
 * Why an input action must ask even in auto mode and under an allow rule: typing, a key or a click in a terminal, an
 * editor with a terminal or a scripting app can run any command, outside the sandbox and the command checks. The
 * target is `app`, else the app of the screenshot (for x/y) or the last look; when there is none, it asks too.
 */
export function commandAppReason(a: Args, state: Pick<ScreenState, 'look' | 'shot'>): string | undefined {
  if (a.action !== 'type' && a.action !== 'key' && a.action !== 'click') return;
  const why = (name: string) => `input to ${name} can run commands`;
  const known = a.action === 'click' && a.element === undefined ? state.shot?.app : state.look?.app;
  if (a.app) {
    if (known && isSameApp(known, a.app)) return commandApp(known) ? why(known.name) : undefined;
    return mayNameCommandApp(a.app) ? why(a.app) : undefined;
  }
  if (!known) return "quail can't tell which app this goes to, and input to some apps can run commands";
  return commandApp(known) ? why(known.name) : undefined;
}

const isSameApp = (a: ScreenApp, query: string) => findApp([a], query) !== undefined;

/**
 * A helper failure as the tool result the model reads: the helper's message plus what to do next. Permission errors
 * say who has to act (the user), since the model can't grant them.
 */
export function screenErrorResult(e: unknown, a: Args, state: ScreenState): ToolResult {
  if (!(e instanceof ScreenError)) throw e;
  const app = a.app ?? state.look?.app.name ?? 'the app';
  const next: Partial<Record<ScreenError['code'], string>> = {
    gone: 'Look again to get fresh element numbers.',
    focus:
      a.action === 'scroll'
        ? 'Scrolling goes to the window under the mouse pointer; press pagedown or pageup with key instead.'
        : `Call screen with action focus and app ${quote(app, 60)} first, then try again.`,
    self: 'quail never acts on its own terminal. Pick another app.',
    accessibility: 'Tell the user; you cannot turn this on yourself.',
    'screen-recording': 'Tell the user; until then, use look instead of screenshot.',
    unsupported: '',
    'not-macos': 'The screen tool works only on a Mac.',
    'no-swiftc': 'Tell the user.',
    build: 'Tell the user.',
    timeout: 'Try once more; if it fails again, tell the user.',
  };
  const hint = next[e.code] ?? '';
  const message = e.message.charAt(0).toUpperCase() + e.message.slice(1);
  return {
    output: `${message}${/[.!?]$/.test(message) ? '' : '.'}${hint ? ` ${hint}` : ''}`,
    isError: true,
    summary: e.code,
  };
}

/** How much of the text to type an approval label shows: enough to read a whole command or message. */
export const LABEL_TEXT_CHARS = 500;

/** The text to type as the approval shows it: quoted, Returns inside it as ⏎, trailing Returns left to `returns`. */
function typedText(text: string): string {
  const body = normaliseNewlines(text).replace(/\n+$/, '').replaceAll('\n', '⏎');
  const more = body.length - LABEL_TEXT_CHARS;
  const shown = more > 0 ? `${body.slice(0, LABEL_TEXT_CHARS)}… (+${more} more characters)` : body;
  return `"${shown.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** ", then presses Return" for text that ends with newlines, which press Return after the text. */
function returns(text: string): string {
  const n = normaliseNewlines(text).match(/\n+$/)?.[0].length ?? 0;
  return n === 0 ? '' : n === 1 ? ', then presses Return' : `, then presses Return ${n} times`;
}

/** What each input action will do, in words, for the approval dialog. Pure over the args and the last look. */
export function screenLabel(a: Args, state: Pick<ScreenState, 'look' | 'shot'>): string {
  const lookApp = state.look?.app.name;
  const into = (app: string | undefined) => (app ? ` in ${app}` : '');
  switch (a.action) {
    case 'apps':
      return 'list apps';
    case 'look':
      return `look at ${a.app ?? 'the front app'}`;
    case 'screenshot':
      return `screenshot ${a.app ?? 'the front app'}`;
    case 'click': {
      if (a.element !== undefined) {
        const e = state.look?.elements.get(a.element);
        return `click element ${a.element}${e ? ` (${elementBrief(e)})` : ''}${into(lookApp)}`;
      }
      return `click at ${a.x ?? '?'},${a.y ?? '?'} in the screenshot${into(state.shot?.app.name)}`;
    }
    case 'type':
      return `type ${typedText(a.text ?? '')} into ${a.app ?? lookApp ?? 'the app'}${returns(a.text ?? '')}`;
    case 'key':
      return `press ${a.keys ?? '?'}${into(a.app ?? lookApp)}`;
    case 'scroll':
      return `scroll ${(a.dy ?? 0) < 0 ? 'up' : 'down'} ${Math.abs(a.dy ?? 0)} lines${into(a.app ?? lookApp)}`;
    case 'focus':
      return `bring ${a.app ?? '?'} to the front`;
  }
}

/** Runs one action and returns what the model reads; helper failures are thrown for screenErrorResult. */
async function runAction(
  a: Args,
  state: ScreenState,
  o: ScreenOptions,
  canSeeImages: () => Promise<boolean>,
): Promise<ToolResult> {
  switch (a.action) {
    case 'apps': {
      const apps = await listApps(o);
      return { output: formatApps(apps), summary: `${apps.length} apps` };
    }
    case 'look': {
      const app = await appNamedOrFront(a.app, o);
      const tree = await readTree({ pid: app.pid, max: LOOK_MAX_ELEMENTS }, o);
      state.look = { app, snapshot: tree.snapshot, elements: new Map(tree.elements.map((e) => [e.n, e])) };
      return { output: formatLook(app, tree), summary: `${tree.elements.length} elements in ${app.name}` };
    }
    case 'screenshot': {
      if (!(await canSeeImages()))
        return {
          output: "This model can't see images: use look instead.",
          isError: true,
          summary: 'model has no vision',
        };
      const app = await appNamedOrFront(a.app, o);
      const window = (await listWindows(o)).find((w) => w.pid === app.pid);
      if (!window) throw new ScreenError(`${app.name} has no window on screen`, 'gone');
      const shot = await takeScreenshot({ window: window.id }, o);
      let image: string;
      try {
        image = readFileSync(shot.path).toString('base64');
      } finally {
        // The image lives in the conversation now; the file would only sit in the shots folder for a day.
        rmSync(shot.path, { force: true });
      }
      state.shot = { app, scale: shot.scale, origin: shot.origin, width: shot.width, height: shot.height };
      const title = window.title ? ` window ${quote(window.title, 80)}` : '';
      return {
        output: `Screenshot of ${app.name}${title}, ${shot.width}x${shot.height} pixels. To click a point, give x and y in these pixels.`,
        summary: `${shot.width}x${shot.height}`,
        images: [image],
      };
    }
    case 'click': {
      if (a.element !== undefined) {
        const look = state.look;
        if (!look) throw new ScreenError('there are no element numbers yet', 'gone');
        if (a.app && !isSameApp(look.app, a.app))
          throw new ScreenError(`element numbers come from your last look, which was at ${look.app.name}`, 'gone');
        refuseSelf(look.app);
        await click({ element: a.element, snapshot: look.snapshot }, o);
        return { output: `Clicked element ${a.element} in ${look.app.name}. Look again to check the result.` };
      }
      if (a.x === undefined || a.y === undefined)
        throw new ScreenError('give element (from look), or x and y (pixels of a screenshot)', 'usage');
      const shot = state.shot;
      if (!shot)
        throw new ScreenError('x and y are screenshot pixels, and there is no screenshot yet; take one first', 'usage');
      if (a.app && !isSameApp(shot.app, a.app))
        throw new ScreenError(
          `x and y are pixels of the last screenshot, which was of ${shot.app.name}; take one of ${a.app} first`,
          'usage',
        );
      if (a.x < 0 || a.y < 0 || a.x > shot.width || a.y > shot.height)
        throw new ScreenError(`${a.x},${a.y} is outside the screenshot (${shot.width}x${shot.height} pixels)`, 'usage');
      refuseSelf(shot.app);
      const point = toScreenPoint(shot, a.x, a.y);
      await click({ ...point, pid: shot.app.pid, bundleId: shot.app.bundleId ?? undefined }, o);
      return { output: `Clicked ${a.x},${a.y} in ${shot.app.name}. Look again to check the result.` };
    }
    case 'type': {
      if (!a.text) throw new ScreenError('give the text to type', 'usage');
      const app = await inputTarget(a.app, state, o);
      await typeText({ text: a.text, pid: app.pid, bundleId: app.bundleId ?? undefined }, o);
      return { output: `Typed ${a.text.length} characters into ${app.name}. Look again to check the result.` };
    }
    case 'key': {
      if (!a.keys) throw new ScreenError('give keys, like cmd+s or return', 'usage');
      parseKeyCombo(a.keys);
      const app = await inputTarget(a.app, state, o);
      await pressKey({ combo: a.keys, pid: app.pid, bundleId: app.bundleId ?? undefined }, o);
      return { output: `Pressed ${a.keys} in ${app.name}. Look again to check the result.` };
    }
    case 'scroll': {
      if (!a.dy) throw new ScreenError('give dy, the lines to scroll (positive is down)', 'usage');
      const app = await inputTarget(a.app, state, o);
      await scroll({ dy: a.dy, pid: app.pid, bundleId: app.bundleId ?? undefined }, o);
      return { output: `Scrolled ${a.dy} lines in ${app.name}. Look again to see what moved into view.` };
    }
    case 'focus': {
      if (!a.app) throw new ScreenError('say which app to bring to the front with app', 'usage');
      const app = refuseSelf(await appNamedOrFront(a.app, o));
      const r = await focusApp(app.bundleId ?? app.pid, o);
      if (!r.frontmost) return { output: `${app.name} didn't come to the front. Try once more.`, isError: true };
      return { output: `${app.name} is in front.` };
    }
  }
}

/** The risk of one call: reading the screen runs, acting on it asks like a shell command (auto mode runs it). */
export const screenRisk = (a: { action: string }): Risk => (SCREEN_READS.has(a.action) ? 'safe' : 'exec');

/** What a read action shows the model, for the egress guard; undefined for the input actions. */
export const screenReadTaint = (args: Record<string, unknown>): string | undefined =>
  typeof args.action === 'string' && SCREEN_READS.has(args.action)
    ? `looked at the screen (screen ${args.action})`
    : undefined;

/**
 * The `screen` tool: see and use Mac apps through the accessibility tree, with screenshots for what the tree lacks.
 * One instance per session (createSession builds it), holding that session's last look and screenshot. It is declared
 * on every platform with the same description and schema, so the tool list (part of the cached prefix) never depends
 * on whether the helper works; off macOS each call says so.
 */
export function screenTool(o: { session?: string } = {}): ToolDef {
  const state: ScreenState = { session: o.session ?? `s${process.pid}-${randomBytes(4).toString('hex')}` };
  const options = (): ScreenOptions => ({ session: state.session });
  return defineTool({
    name: SCREEN_TOOL,
    description:
      'See and use Mac apps. look lists the controls of an app window as numbered lines; click an element number, type, press keys, scroll. focus brings an app to the front first. apps lists running apps. screenshot shows the window as an image.',
    schema: z.object({
      action: z.enum(ACTIONS),
      app: z.string().optional().describe('App name or bundle id'),
      element: z.number().int().optional().describe('Element number from look'),
      x: z.number().optional().describe('Screenshot pixel x'),
      y: z.number().optional().describe('Screenshot pixel y'),
      text: z.string().optional().describe('Text to type'),
      keys: z.string().optional().describe('Keys to press, like cmd+s or return'),
      dy: z.number().int().optional().describe('Lines to scroll, positive is down'),
    }),
    risk: screenRisk,
    desktopInput: true,
    readTaint: screenReadTaint,
    alwaysAsk: (a) => commandAppReason(a as Args, state),
    // A look after an action is how the model checks it: what it reads changes whenever an action succeeds.
    rereads: (a) => SCREEN_READS.has(String(a.action)),
    label: (a) => screenLabel(a as Args, state),
    async run(args, ctx) {
      const a = args as Args;
      if (process.platform !== 'darwin' && !process.env.QUAIL_SCREEN_HELPER)
        return { output: 'The screen tool works only on a Mac.', isError: true, summary: 'not macOS' };
      try {
        return await runAction(a, state, options(), ctx.canSeeImages ?? (async () => false));
      } catch (e) {
        return screenErrorResult(e, a, state);
      }
    },
  });
}

/**
 * Drops the images of all but the newest screenshot once more than MAX_SCREENSHOTS tool results carry one (see
 * MAX_SCREENSHOTS for why), keeping their text with SCREENSHOT_REMOVED after it. Replaces those messages in
 * `messages` and says whether it changed any, so the caller can tell the request recorder the history was rewritten
 * on purpose.
 */
export function pruneScreenshots(messages: Message[], max = MAX_SCREENSHOTS): boolean {
  const at = messages.flatMap((m, i) => (m.role === 'tool' && m.images?.length ? [i] : []));
  if (at.length <= max) return false;
  for (const i of at.slice(0, -1)) {
    const { images: _images, ...rest } = messages[i];
    messages[i] = { ...rest, content: `${rest.content}\n${SCREENSHOT_REMOVED}` };
  }
  return true;
}
