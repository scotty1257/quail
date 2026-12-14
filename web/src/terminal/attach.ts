/**
 * The terminal pane's Attach to message: what the pane puts in the composer for the owner to read, trim and send.
 * Pure, so a test can call it without an emulator. The agent never reads the terminal any other way.
 */

/** How many lines of scrollback go above the visible screen when nothing is selected. */
export const ATTACH_SCROLLBACK_LINES = 200;

/** The most the block's body may weigh, in UTF-8 bytes. Past it the start is cut, since the end is what just ran. */
export const ATTACH_MAX_BYTES = 16 * 1024;

/** The line that takes the place of what the cap cut. */
export const ATTACH_CUT_NOTICE = '[The start was cut to keep this under 16 KB.]';

/**
 * Escape sequences a line of terminal text can still carry: CSI (colours, cursor moves), OSC ended by BEL or ST
 * (titles, links), DCS/PM/APC strings, escapes with intermediates (a charset choice, `ESC ( B`), two-byte escapes,
 * any other control character but the tab, C1 controls included (0x80–0x9F), and the bidi marks, overrides and
 * isolates, which could make the attached text read differently from what the shell printed.
 */
const ESCAPES =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*\x1b\\|\x1b[ -/]+[0-~]|\x1b[@-_]|[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** What the pane read from the emulator. Lines are plain text, oldest first. */
export interface TerminalText {
  /** The selection, when the owner made one: it is attached in place of the screen. */
  selection?: string;
  /** The visible screen, top to bottom. */
  screen: string[];
  /** The scrollback above the screen, oldest first. Only the last ATTACH_SCROLLBACK_LINES are used. */
  scrollback: string[];
}

/**
 * The composer text for `text`: a `Terminal (<cwd>):` line, then a fenced `text` block. The selection wins when it
 * has anything in it; otherwise the screen under up to 200 lines of scrollback. Escape codes and trailing spaces are
 * stripped and trailing blank lines dropped; a body over 16 KB keeps its end and says the start was cut. Undefined
 * when there is nothing to attach.
 */
export function attachBlock(text: TerminalText, where: { cwd: string; home?: string }): string | undefined {
  const lines = sourceLines(text).map(cleanLine);
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return undefined;
  const body = capFromStart(lines, ATTACH_MAX_BYTES);
  const fence = fenceFor(body);
  return [`Terminal (${tildePath(where.cwd, where.home)}):`, `${fence}text`, ...body, fence].join('\n');
}

/** `path` with the home folder written as `~`, when it is inside it. */
export function tildePath(path: string, home: string | undefined): string {
  if (!home) return path;
  const root = home.replace(/\/+$/, '');
  if (path === root) return '~';
  return path.startsWith(`${root}/`) ? `~${path.slice(root.length)}` : path;
}

/**
 * The home folder a path is under, read from the path itself: the page is never told the engine's home folder, and
 * every folder a conversation may use is inside it (/Users/<name> on the Mac, /home/<name> on Linux).
 */
export function homeOf(path: string): string | undefined {
  return /^\/(?:Users|home)\/[^/]+(?=\/|$)/.exec(path)?.[0];
}

/** A line with its escape codes, carriage returns and trailing spaces gone. */
export function cleanLine(line: string): string {
  return line.replace(ESCAPES, '').trimEnd();
}

function sourceLines(text: TerminalText): string[] {
  if (text.selection && text.selection.trim() !== '') return text.selection.split(/\r?\n/);
  return [...text.scrollback.slice(-ATTACH_SCROLLBACK_LINES), ...text.screen].flatMap((l) => l.split(/\r?\n/));
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * `lines` joined weighs at most `max` bytes: whole lines are dropped from the start, and the cut notice put first.
 * A last line heavier than the cap on its own keeps its end.
 */
function capFromStart(lines: string[], max: number): string[] {
  if (bytes(lines.join('\n')) <= max) return lines;
  const room = max - bytes(ATTACH_CUT_NOTICE) - 1;
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = bytes(lines[i]) + (kept.length > 0 ? 1 : 0);
    if (used + cost > room) {
      if (kept.length === 0) kept.push(tailWithin(lines[i], room));
      break;
    }
    kept.unshift(lines[i]);
    used += cost;
  }
  return [ATTACH_CUT_NOTICE, ...kept];
}

/** The end of `line` that fits in `max` bytes, cut on a character boundary. */
function tailWithin(line: string, max: number): string {
  const chars = [...line];
  let used = 0;
  let start = chars.length;
  while (start > 0 && used + bytes(chars[start - 1]) <= max) {
    start--;
    used += bytes(chars[start]);
  }
  return chars.slice(start).join('');
}

/** A fence longer than any run of backticks in the body, so output that holds a fence can't close the block early. */
function fenceFor(lines: string[]): string {
  const longest = Math.max(0, ...lines.flatMap((l) => (l.match(/`+/g) ?? []).map((run) => run.length)));
  return '`'.repeat(Math.max(3, longest + 1));
}
