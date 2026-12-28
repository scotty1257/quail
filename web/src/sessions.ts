/**
 * The Conversations page's own logic, kept out of React so tests can call it: what the list shows under a filter,
 * the day each row sits under, which rows are selected, and deleting several in turn.
 */
import type { SessionGlance, SessionRow } from '../../src/engine/protocol/results';
import { folded, literally, writtenForms } from '../../src/store/match';
import { type Connection, connectionDropped, DROPPED } from './connection';
import { isLate, LATE, tooLateText } from './late';
import { listed } from './listed';
import { MODES, type Mode } from './pickers';
import { calendarDaysAgo } from './recent';
import { liveTerminals } from './terminal/live';
import { setTerminalOpen } from './terminal/pane';
import { deletesHere, MESSAGES_GONE, moveDeleted, type Queued } from './unsent';

type Request = Connection['request'];

/** The rows sessions.list and sessions.inspect send, declared beside their methods (protocol/results.ts). */
export type { SessionGlance, SessionRow };

/** A row of the list as shown. */
export interface ShownSession extends SessionRow {
  /** The engine's search found the words in its messages; nothing in its title or description says why it is here. */
  inMessages?: boolean;
}

/**
 * How many conversations the page loads, and so filters and selects among at once. Describing 200 rows costs the
 * engine a few milliseconds for short conversations and tens for long ones (measured in describeSessions,
 * src/store/db.ts); older ones are reached through the search.
 */
export const SESSIONS_LIMIT = 200;

const UNTITLED = 'Untitled conversation';

/** The name a row is shown and spoken by. */
export const sessionName = (session: Pick<SessionRow, 'title'>): string => session.title?.trim() || UNTITLED;

/**
 * How long the search box waits after the last key before it asks the engine. A search reads every saved
 * conversation's messages (50 to 80 ms on a large store), and a word typed at an ordinary pace is a key every 100 ms
 * or so: asked on each key, most of those searches were for words already replaced.
 */
export const SEARCH_DELAY_MS = 150;

/** What the engine's search came to, for the words it was asked about. */
export interface SearchAnswer<T> {
  text: string;
  rows?: T;
  /** Why the search failed, as a sentence to show. */
  error?: string;
}

/** The engine's search as the search box drives it (see searchRunner). */
export interface SearchRunner {
  /** The box holds these words now. Called for every change to them; the words it already has change nothing. */
  ask(text: string): void;
  /** Ask at once for the words the box holds: a conversation was deleted or renamed, or the owner pressed Retry. */
  again(): void;
  /** The page is going away: nothing more is sent or delivered. */
  stop(): void;
}

/**
 * Runs the engine's search behind the search box, kept out of React so a test can drive it. It asks once the typing
 * has paused for `delayMs`, for the words the box holds then, and it delivers only the answer to the request it
 * sent last: one that comes back late, for words since replaced or cleared, is dropped. The box itself never waits
 * on this; the page filters the rows it has loaded as each key is typed.
 */
export function searchRunner<T>(o: {
  search: (text: string) => Promise<T>;
  deliver: (answer: SearchAnswer<T>) => void;
  delayMs?: number;
}): SearchRunner {
  let text = '';
  // Counts what the box has held: an answer is delivered only while the count it was asked under still stands.
  let asked = 0;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const send = () => {
    clearTimeout(waiting);
    waiting = undefined;
    if (stopped || !text) return;
    const [mine, words] = [asked, text];
    const current = () => !stopped && mine === asked;
    o.search(words).then(
      (rows) => current() && o.deliver({ text: words, rows }),
      (e: unknown) => current() && o.deliver({ text: words, error: e instanceof Error ? e.message : String(e) }),
    );
  };
  return {
    ask(next) {
      const words = next.trim();
      if (stopped || words === text) return;
      text = words;
      asked += 1;
      clearTimeout(waiting);
      waiting = text ? setTimeout(send, o.delayMs ?? SEARCH_DELAY_MS) : undefined;
    },
    again() {
      asked += 1;
      send();
    },
    stop() {
      stopped = true;
      clearTimeout(waiting);
    },
  };
}

/**
 * Where a key press is typed rather than pressed: a text field (a checkbox or a radio button is pressed), a text area,
 * a select, an editable element, and a dialog or a menu open over the page, which have the keyboard to themselves.
 */
const TYPING_TARGETS = [
  'input:not([type="checkbox"]):not([type="radio"])',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  'dialog',
  '[role="dialog"]',
  '[role="menu"]',
].join(', ');

/**
 * Whether a key press should put the focus in the search box: / from anywhere on the page, as many sites have it, but
 * not while it is being typed (in a field, a dialog or a menu), nor with a modifier, which makes it some other
 * shortcut. The press is a KeyboardEvent, or anything shaped like one.
 */
export function focusesSearch(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'defaultPrevented'> & { target: unknown },
): boolean {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return false;
  const target = e.target as { closest?: (selectors: string) => unknown; isContentEditable?: boolean } | null;
  if (target?.isContentEditable) return false;
  return !target?.closest?.(TYPING_TARGETS);
}

// ── Preview ─────────────────────────────────────────────────────────────────

/**
 * How wide the page must be (CSS pixels) for Preview to open as a panel beside the list rather than a dialog over it:
 * the list at no less than 15 of the 32px steps (480), the gap of one step, the panel at 12 steps (384), and the 16px
 * the page stands off the sidebar. app.css sizes the panel and the gap in the same steps.
 */
export const PREVIEW_PANEL_FITS = 480 + 32 + 384 + 16;

/** Whether Preview opens as a panel beside the list at this page width; undefined (not measured yet) is a dialog. */
export const previewFits = (width: number | undefined): boolean => width !== undefined && width >= PREVIEW_PANEL_FITS;

/**
 * The conversation ↓ (down) or ↑ (up) moves Preview to: the next or the one before in `order`, the ids as the list
 * draws them, staying put at either end. When the one shown is no longer in the list (a filter hid it), the first.
 */
export function stepPreview(order: string[], current: string, direction: 'up' | 'down'): string | undefined {
  const at = order.indexOf(current);
  if (at < 0) return order[0];
  return order[Math.max(0, Math.min(order.length - 1, at + (direction === 'down' ? 1 : -1)))];
}

/**
 * What a key press does to the Preview panel: ↓ and ↑ move it, Esc closes it. Not in a field, a menu or a dialog,
 * which keep their own arrows and Esc (TYPING_TARGETS), nor with a modifier, nor once something else took the key.
 */
export function previewKey(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'defaultPrevented'> & {
    target: unknown;
  },
): 'up' | 'down' | 'close' | undefined {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented) return undefined;
  const action = ({ ArrowDown: 'down', ArrowUp: 'up', Escape: 'close' } as const)[e.key as 'ArrowDown'];
  if (!action) return undefined;
  const target = e.target as { closest?: (selectors: string) => unknown; isContentEditable?: boolean } | null;
  if (target?.isContentEditable || target?.closest?.(TYPING_TARGETS)) return undefined;
  return action;
}

/**
 * The conversation Preview shows, as the list has it now: a rename or a pin from the list reads the list again, and
 * Preview's title and facts follow it. While the list no longer has it (a filter hides it), the one it opened with.
 */
export function previewedRow<Row extends { id: string }>(rows: Row[], open: Row | undefined): Row | undefined {
  if (open === undefined) return undefined;
  return rows.find((r) => r.id === open.id) ?? open;
}

/**
 * Whether the focus leaving a row's rename field cancels the rename. The field has no Cancel button, and a touch
 * screen no Esc key, so going anywhere else on the page (a tap away, Tab) cancels, keeping the title as it was. Not
 * while the new title saves, nor when the focus stays in the form, nor when the window lost it (another app came to
 * the front) and the field gets it back on return.
 */
export function renameBlurCancels(o: { saving: boolean; stayedInside: boolean; pageHasFocus: boolean }): boolean {
  return !o.saving && !o.stayedInside && o.pageHasFocus;
}

/** What the page draws: a spinner until the list arrives, the empty state when nothing is saved, else the list. */
export function pageState(loaded: SessionRow[] | undefined): 'loading' | 'empty' | 'list' {
  if (!loaded) return 'loading';
  return loaded.length === 0 ? 'empty' : 'list';
}

/**
 * The folders a conversation opens in when no project is chosen (session.live's roots: the projects folder in quail
 * web, the home folder in the app). A row in one of these names no folder, since the folder says nothing about it.
 */
export async function findDefaultFolders(request: Request): Promise<string[]> {
  return (await request('session.live', {})).roots;
}

/** Asks the engine for one saved conversation at a glance. It opens nothing. */
export async function inspectSession(request: Request, sessionId: string): Promise<SessionGlance> {
  return request('sessions.inspect', { sessionId });
}

// ── days ────────────────────────────────────────────────────────────────────

/*
 * The page's three date formatters, made once. A `toLocaleDateString` call with options builds a formatter of its
 * own each time, which costs far more than the formatting: a list of 200 rows made 400 of them on every keystroke.
 */
const THIS_YEAR = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
const ANOTHER_YEAR = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
/** A day as a row says it when no heading over it does: "Wed 9 Dec", or "30 Dec 2025" in another year. */
const SHORT_THIS_YEAR = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const SHORT_ANOTHER_YEAR = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
/** The transcript's clock (messageTime in time.ts): the reader's locale's own short time, 2:30 PM or 14:30. */
const CLOCK: Intl.DateTimeFormatOptions = { timeStyle: 'short' };
const TIME_OF_DAY = new Intl.DateTimeFormat(undefined, CLOCK);

/** The heading a conversation last active at `updated` sits under: Today, Yesterday, then the date. */
export function dayLabel(updated: number, now: number): string {
  return labelFor(calendarDaysAgo(updated, now), updated, now);
}

function labelFor(daysAgo: number, updated: number, now: number): string {
  if (daysAgo === 0) return 'Today';
  if (daysAgo === 1) return 'Yesterday';
  const date = new Date(updated);
  return (date.getFullYear() === new Date(now).getFullYear() ? THIS_YEAR : ANOTHER_YEAR).format(date);
}

/**
 * The day a row says beside its time when no heading over it names the day (under Pinned, or grouped by project):
 * nothing for today, whose time alone reads as today's, then Yesterday, then the short date ("Wed 9 Dec").
 */
export function shortDay(updated: number, now: number): string {
  const daysAgo = calendarDaysAgo(updated, now);
  if (daysAgo === 0) return '';
  if (daysAgo === 1) return 'Yesterday';
  const date = new Date(updated);
  return (date.getFullYear() === new Date(now).getFullYear() ? SHORT_THIS_YEAR : SHORT_ANOTHER_YEAR).format(date);
}

/** A path without the slash a folder may be written with at its end. */
const unslashed = (path: string) => path.replace(/(.)\/+$/, '$1');

/** The last segment of a path: the folder's own name, as a row names it. */
const folderNameOf = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;

/**
 * What a row's meta line says after its mode's tag: the folder, unless it is one of `defaults` (findDefaultFolders),
 * where it would say nothing about which project; the time it was last active; and, for a search's hit, that it was
 * found in its messages, when the engine sent no matching line to show. "site, 2:30 PM", or "2:30 PM" for a
 * conversation in the projects folder itself. `says` is what the heading over the row already says (ListGroup): under
 * a day's heading the row gives only the time, and under any other it says its day too ("site, Yesterday, 2:30 PM"),
 * as of `now`; under a project's it leaves out the folder, which the heading names.
 */
export function rowMeta(
  session: ShownSession,
  defaults: readonly string[],
  o: { says?: GroupSays; now?: number } = {},
): string {
  const inDefault = defaults.some((folder) => unslashed(folder) === unslashed(session.cwd));
  const says = o.says ?? 'day';
  const where = inDefault || says === 'folder' ? '' : `${folderNameOf(session.cwd)}, `;
  const day = says === 'day' ? '' : shortDay(session.updated, o.now ?? Date.now());
  const when = day ? `${day}, ${timeOfDay(session.updated)}` : timeOfDay(session.updated);
  // A hit with its matching line shows the line instead (SessionItem).
  const found = session.inMessages && !session.snippet;
  return `${where}${when}${found ? '. Found in its messages.' : ''}`;
}

/**
 * The time of day a row shows beside its day's heading, on the transcript's clock, so the list and a message say a
 * time one way: "2:30 PM" where the transcript says 2:30 PM. `locale` is for the tests; the page uses the browser's.
 */
export function timeOfDay(ms: number, locale?: string): string {
  return (locale === undefined ? TIME_OF_DAY : new Intl.DateTimeFormat(locale, CLOCK)).format(ms);
}

/**
 * Where a pin from a row's menu stands in the list as it is drawn now: `waiting` until the reloaded list shows the row
 * pinned or unpinned as asked, `shown` once it does, and `gone` when the list no longer has the row (a search or a
 * filter hides it). The page gives the focus back to the moved row's ⋯ once it is `shown`.
 */
export function pinMoved(
  rows: Pick<SessionRow, 'id' | 'pinnedAt'>[],
  move: { id: string; pinned: boolean },
): 'waiting' | 'shown' | 'gone' {
  const row = rows.find((r) => r.id === move.id);
  if (!row) return 'gone';
  return (row.pinnedAt !== undefined) === move.pinned ? 'shown' : 'waiting';
}

/** What a group's heading says about each row under it, which the row's meta line then leaves out (rowMeta). */
export type GroupSays = 'day' | 'folder' | 'nothing';

/** One group of the list: its heading and its rows. */
export interface ListGroup {
  /**
   * What the group is, for React: the day itself ("day-3" is three days ago) or the folder, so a filter that empties
   * one group leaves the others their keys.
   */
  key: string;
  label: string;
  rows: ShownSession[];
  says: GroupSays;
}

/**
 * The pinned conversations among `sessions`, most recently pinned first, under Pinned: a group with no day of its own,
 * so each row says its day. Undefined when none is pinned.
 */
function pinnedGroup(sessions: ShownSession[]): ListGroup | undefined {
  const rows = sessions.filter((s) => s.pinnedAt !== undefined);
  if (!rows.length) return undefined;
  rows.sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
  return { key: 'pinned', label: 'Pinned', rows, says: 'nothing' };
}

/** How the page groups its conversations under headings: by the day each was last active, or by its project. */
export type GroupBy = 'day' | 'project';

/** The localStorage key for the page's grouping. It is kept in this browser, as the theme is. */
export const GROUP_BY_KEY = 'quail.sessions.groupBy';

/** The stored grouping: by project only when it says so; missing, unknown or blocked storage is by day. */
export function readGroupBy(storage?: Pick<Storage, 'getItem'>): GroupBy {
  try {
    return storage?.getItem(GROUP_BY_KEY) === 'project' ? 'project' : 'day';
  } catch {
    return 'day';
  }
}

/** Remembers the grouping. A storage that refuses only means it is not remembered. */
export function writeGroupBy(by: GroupBy, storage?: Pick<Storage, 'setItem'>): void {
  try {
    storage?.setItem(GROUP_BY_KEY, by);
  } catch {
    // Not remembered; it still applies for this visit.
  }
}

/** The page's list under its headings, grouped as the owner chose (GroupBy). */
export function listGroups(
  sessions: ShownSession[],
  o: { by: GroupBy; now: number; defaults: readonly string[] },
): ListGroup[] {
  return o.by === 'project' ? projectGroups(sessions, o.defaults) : dayGroups(sessions, o.now);
}

/**
 * The list under its headings: the pinned conversations first, under Pinned, then the rest under their days, in the
 * order given (newest first). The rows carry no number: one that ran through the list renumbered with every filter,
 * so it named no conversation, and nothing on the page referred to it.
 */
export function dayGroups(sessions: ShownSession[], now: number): ListGroup[] {
  const pinned = pinnedGroup(sessions);
  const groups: ListGroup[] = pinned ? [pinned] : [];
  for (const session of sessions) {
    if (session.pinnedAt !== undefined) continue;
    const key = `day-${calendarDaysAgo(session.updated, now)}`;
    let group = groups.at(-1);
    if (group?.key !== key) {
      // The heading is worded once for the day, not once for each of its rows.
      group = {
        key,
        label: labelFor(calendarDaysAgo(session.updated, now), session.updated, now),
        rows: [],
        says: 'day',
      };
      groups.push(group);
    }
    group.rows.push(session);
  }
  return groups;
}

/** The heading over the conversations in a folder they open in by default (findDefaultFolders). */
const NO_PROJECT = 'No project';

/**
 * The list under a heading for each project: the pinned conversations first, under Pinned, then each folder's
 * conversations, the folder with the newest conversation first, the rows newest first within it. The folders a
 * conversation opens in by default (`defaults`) say nothing about a project, so their conversations share a heading
 * of their own, No project, in the same order. A folder is headed by its name, or by its whole path when another
 * folder in the list has the same name. Each row then says its day, and not its folder.
 */
export function projectGroups(sessions: ShownSession[], defaults: readonly string[]): ListGroup[] {
  const pinned = pinnedGroup(sessions);
  const isDefault = (cwd: string) => defaults.some((folder) => unslashed(folder) === unslashed(cwd));
  const byFolder = new Map<string, ShownSession[]>();
  // Newest first, so a folder's place is its newest conversation's.
  const newest = sessions.filter((s) => s.pinnedAt === undefined).sort((a, b) => b.updated - a.updated);
  for (const session of newest) {
    const folder = isDefault(session.cwd) ? '' : unslashed(session.cwd);
    const rows = byFolder.get(folder) ?? [];
    if (!rows.length) byFolder.set(folder, rows);
    rows.push(session);
  }
  const folders = [...byFolder.keys()];
  const twice = (name: string) => folders.filter((f) => f && folderNameOf(f) === name).length > 1;
  const label = (folder: string) => {
    if (!folder) return NO_PROJECT;
    const name = folderNameOf(folder);
    return twice(name) ? folder : name;
  };
  const groups: ListGroup[] = folders.map((folder) => ({
    key: `project:${folder}`,
    label: label(folder),
    rows: byFolder.get(folder) ?? [],
    says: 'folder',
  }));
  return pinned ? [pinned, ...groups] : groups;
}

// ── filtering ───────────────────────────────────────────────────────────────

/** A mode as a row's tag names it: the Mode picker's word, or for a mode the page does not know, its own. */
export function modeLabel(mode: string): string {
  return MODES.find((m) => m.value === mode)?.label ?? `${mode.charAt(0).toUpperCase()}${mode.slice(1)}`;
}

/** What narrows the list besides the search box: the pressed mode chips (none is every mode) and one folder. */
export interface SessionFilter {
  modes: string[];
  /** A conversation's folder, or '' for any. */
  project: string;
}

export const NO_FILTER: SessionFilter = { modes: [], project: '' };

/** Whether anything but the search box narrows the list. */
export const isFiltered = (filter: SessionFilter): boolean => filter.modes.length > 0 || filter.project !== '';

const wordsOf = (text: string) => folded(text).split(/\s+/).filter(Boolean);

/** The words the search box filters on, lower-cased: what a row marks (markedParts). */
export const searchWords = (query: string): string[] => wordsOf(query);

/** A piece of a text, marked when it is one of the search's words. */
export interface MarkedPart {
  text: string;
  mark: boolean;
}

/**
 * A text in pieces, with each place it holds one of `words` (in any case) marked, so a row can wrap those in <mark>
 * elements while React writes every piece as text. Where two words overlap, the longer is marked. The whole text,
 * unmarked, when there are no words or none is in it.
 */
export function markedParts(text: string, words: string[]): MarkedPart[] {
  const unique = [...new Set(words.filter(Boolean).flatMap(writtenForms))].sort((a, b) => b.length - a.length);
  if (!unique.length) return [{ text, mark: false }];
  // And what belongs to the last letter found: an accent stored after its letter, the rest of a Korean syllable.
  const pattern = new RegExp(`(?:${unique.map(literally).join('|')})[\\p{M}\\u1160-\\u11ff]*`, 'giu');
  const parts: MarkedPart[] = [];
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > from) parts.push({ text: text.slice(from, match.index), mark: false });
    parts.push({ text: match[0], mark: true });
    from = match.index + match[0].length;
  }
  if (from < text.length || !parts.length) parts.push({ text: text.slice(from), mark: false });
  return parts;
}

function matchesWords(session: SessionRow, words: string[]): boolean {
  const hay = folded(`${sessionName(session)} ${session.description ?? ''}`);
  return words.every((w) => hay.includes(w));
}

/**
 * The rows the page shows, newest first. The search box does two things with the same text. It filters the loaded
 * rows at once, on every word, in their titles and descriptions. And the engine searches every saved conversation
 * for the phrase, in titles and in message text: its `hits` arrive a moment later and are added, marked `inMessages`
 * when nothing in their own title or description matches. So typing narrows the list straight away, and a
 * conversation that only mentions the words still turns up. The mode chips and the project then narrow both.
 */
export function shownSessions(o: {
  loaded: SessionRow[];
  /** The engine's answer for this same text; undefined while it is on its way, or when there is no text. */
  hits?: SessionRow[];
  text: string;
  filter: SessionFilter;
}): ShownSession[] {
  const words = wordsOf(o.text);
  let rows: ShownSession[] = o.loaded;
  if (words.length) {
    rows = o.loaded.filter((s) => matchesWords(s, words));
    const have = new Set(rows.map((s) => s.id));
    for (const hit of o.hits ?? []) {
      if (have.has(hit.id)) continue;
      rows.push(matchesWords(hit, words) ? hit : { ...hit, inMessages: true });
    }
  }
  const { modes, project } = o.filter;
  return rows
    .filter((s) => (modes.length === 0 || modes.includes(s.mode)) && (project === '' || s.cwd === project))
    .sort((a, b) => b.updated - a.updated);
}

/**
 * The mode chips to show: one for each mode the rows have, with how many of them are in it, in the Mode picker's order
 * (MODES in pickers.ts, where a new mode is added), and none when the rows are all in one mode (a single chip would
 * filter nothing). The rows are the page's conversations (conversationPool) or its projects, not what the search shows,
 * so a count changes only when a search finds conversations older than the loaded list. A mode with no rows has no
 * chip, unless it is pressed: it keeps its chip, at 0, so it can be released.
 */
export function modeChoices(
  rows: readonly { mode: string }[],
  pressed: readonly string[],
): { value: Mode; label: string; count: number }[] {
  const count = (mode: string) => rows.filter((s) => s.mode === mode).length;
  const choices = MODES.map((m) => ({ ...m, count: count(m.value) })).filter(
    (m) => m.count > 0 || pressed.includes(m.value),
  );
  return choices.length > 1 ? choices : [];
}

/** The filter after a mode chip is pressed: that mode added, or taken away when it was pressed already. */
export function toggleMode(filter: SessionFilter, mode: string): SessionFilter {
  const modes = filter.modes.includes(mode) ? filter.modes.filter((m) => m !== mode) : [...filter.modes, mode];
  return { ...filter, modes };
}

/** The filter after All is pressed: every mode again, and the project as it was. */
export function allModes(filter: SessionFilter): SessionFilter {
  return { ...filter, modes: [] };
}

/**
 * The project selector's options: "Any project", then each folder the rows are in, by folder name. None when the
 * rows share one folder. Two folders with one name are shown by their whole paths. The project filtered on,
 * `selected`, stays on offer when no row is in it any more (its conversations were just deleted): without it the
 * selector would vanish with the filter still on, and the list would be empty with no way back.
 */
export function projectChoices(rows: SessionRow[], selected = ''): { value: string; label: string }[] {
  const folders = [...new Set([...rows.map((s) => s.cwd), ...(selected ? [selected] : [])])];
  if (folders.length < 2 && !selected) return [];
  const twice = (name: string) => folders.filter((f) => folderNameOf(f) === name).length > 1;
  return [
    { value: '', label: 'Any project' },
    ...folders
      .map((path) => ({ value: path, label: twice(folderNameOf(path)) ? path : folderNameOf(path) }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
}

// ── selection ───────────────────────────────────────────────────────────────

/**
 * The selection after a row's checkbox changes. With `range` (Shift held) every row from `anchor`, the row touched
 * before, to this one takes the new state, as file lists do; `order` is the ids as shown. Without an anchor in the
 * list it is the one row.
 */
export function toggleSelected(
  selected: ReadonlySet<string>,
  order: string[],
  id: string,
  o: { checked: boolean; range?: boolean; anchor?: string },
): Set<string> {
  const from = o.range && o.anchor !== undefined ? order.indexOf(o.anchor) : -1;
  const to = order.indexOf(id);
  const span = from >= 0 && to >= 0 ? order.slice(Math.min(from, to), Math.max(from, to) + 1) : [id];
  const next = new Set(selected);
  for (const each of span) {
    if (o.checked) next.add(each);
    else next.delete(each);
  }
  return next;
}

/** Select all's own state: ticked when every shown row is selected, a dash when some are. */
export function selectAllState(selected: ReadonlySet<string>, shown: string[]): boolean | 'indeterminate' {
  const count = shown.filter((id) => selected.has(id)).length;
  if (count === 0) return false;
  return count === shown.length ? true : 'indeterminate';
}

/**
 * The selection without the rows a filter has hidden, so Delete selected only ever reaches rows on the page. The
 * same set comes back when nothing was dropped.
 */
export function keepShown(selected: Set<string>, shown: string[]): Set<string> {
  const here = new Set(shown);
  const kept = [...selected].filter((id) => here.has(id));
  return kept.length === selected.size ? selected : new Set(kept);
}

/**
 * The conversations the page has to show from: the loaded rows, then the engine's search hits that are older than
 * those, each once. The mode chips count these and the title's total is their number, so All and the title agree.
 * The loaded rows themselves when a search found nothing older.
 */
export function conversationPool(loaded: SessionRow[], hits: SessionRow[] | undefined): SessionRow[] {
  const have = new Set(loaded.map((s) => s.id));
  const older = (hits ?? []).filter((s) => !have.has(s.id) && have.add(s.id));
  return older.length > 0 ? [...loaded, ...older] : loaded;
}

/** The rows that are not among `those`. */
export function without(rows: SessionRow[], those: SessionRow[]): SessionRow[] {
  const gone = new Set(those.map((s) => s.id));
  return rows.filter((s) => !gone.has(s.id));
}

/**
 * How many conversations the page has to show from (conversationPool). Counting only the loaded ones made a broad
 * search read "210 of 200".
 */
export function totalConversations(loaded: SessionRow[], hits: SessionRow[] | undefined): number {
  return conversationPool(loaded, hits).length;
}

/**
 * Whether the list is only the newest SESSIONS_LIMIT of what is saved: the page loaded as many as it asks for, and no
 * search is reaching past them (a search asks the engine about every saved conversation).
 */
export function onlyNewest(loaded: SessionRow[], text: string): boolean {
  return loaded.length >= SESSIONS_LIMIT && text.trim() === '';
}

/**
 * The count beside the page's title: how many conversations there are ("7"), or how many of them a search or a
 * filter shows ("3 of 7"). `total` is totalConversations. When the list is only the newest of what is saved
 * (onlyNewest) it says so, "newest 200" or "12 of the newest 200", so 200 is not taken for all there are.
 */
export function countLine(o: { shown: number; total: number; newest?: boolean }): string {
  const total = o.newest ? `the newest ${o.total}` : `${o.total}`;
  if (o.shown === o.total) return o.newest ? `newest ${o.total}` : total;
  return `${o.shown} of ${total}`;
}

/**
 * The line beside Select all: a delete's progress while one runs, else what is selected, else nothing (the list's own
 * count is beside the title, countLine). `newest` says the rows shown are the whole of a list that is only the newest
 * of what is saved, so Select all is not taken to mean every conversation: "200 of the newest 200 selected". On a
 * phone a long line breaks onto a second line rather than push the button under the row (app.css).
 */
export function selectionLine(o: {
  selected: number;
  shown: number;
  newest?: boolean;
  deleting?: { done: number; total: number };
}): string {
  if (o.deleting) return `Deleting ${Math.min(o.deleting.done + 1, o.deleting.total)} of ${o.deleting.total}…`;
  if (o.selected === 0) return '';
  return `${o.selected} of ${o.newest ? 'the newest ' : ''}${o.shown} selected`;
}

// ── deleting ────────────────────────────────────────────────────────────────

/** What became of each conversation a delete was asked for. */
export interface DeleteOutcome {
  deleted: string[];
  /** The ones the engine no longer had (deleted from the terminal meanwhile): the owner wanted them gone, and they are. */
  gone: string[];
  /** The ones the engine refused, each with its own sentence and the protocol's code for it (`busy` when it is open). */
  failed: { id: string; reason: string; code?: string }[];
}

const DELETE_TOO_LATE = tooLateText(LATE['sessions.delete']);

/**
 * Deletes conversations one at a time, each with the request a row's Delete sends. A list is not sent in one
 * request: the engine refuses a whole request when one conversation in it is open, and the rest should still go.
 * A refusal is kept with its reason and the next one is tried. What was unsent in one that is gone moves to New.
 *
 * The rest are not asked for once the connection dropped before one arrived, or was away for longer than a delete
 * holds: they may have been continued on another device since, or the owner may have signed out.
 */
export async function deleteEach(
  request: Request,
  ids: string[],
  onProgress: (done: number) => void = () => {},
): Promise<DeleteOutcome> {
  const outcome: DeleteOutcome = { deleted: [], gone: [], failed: [] };
  for (const [i, id] of ids.entries()) {
    const askedAt = Date.now();
    const refused = await deleteOne(request, id, outcome);
    onProgress(i + 1);
    const why = isLate(askedAt) ? DELETE_TOO_LATE : connectionDropped(refused) && DROPPED;
    if (!why) continue;
    outcome.failed.push(...ids.slice(i + 1).map((rest) => ({ id: rest, reason: why, code: 'offline' })));
    break;
  }
  return outcome;
}

/** Deletes a conversation and notes in `outcome` what became of it. Returns the error when it was not deleted. */
async function deleteOne(request: Request, id: string, outcome: DeleteOutcome): Promise<unknown> {
  const asked = deletesHere(id);
  try {
    const { waited, waitedGone } = await request('sessions.delete', { sessionIds: [id] });
    outcome.deleted.push(id);
    const there = waited?.find((w) => w.sessionId === id);
    forgetPageStateOf(id, there ? { queue: there.items, queueImages: there.images } : waitedGone && MESSAGES_GONE);
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === 'notFound') {
      outcome.gone.push(id);
      forgetPageStateOf(id);
      return undefined;
    }
    const reason = e instanceof Error ? e.message : String(e);
    outcome.failed.push({ id, reason, ...(typeof code === 'string' ? { code } : {}) });
    return e;
  } finally {
    asked();
  }
  return undefined;
}

/**
 * Moves what was left unsent in a deleted conversation to New, with the messages the engine says waited in it
 * (`queued`), and ends its terminal, which no page could show again.
 */
function forgetPageStateOf(id: string, queued?: Queued): void {
  moveDeleted(id, queued);
  liveTerminals.end(id);
  setTerminalOpen(id, false);
}

/** How many different reasons a delete's result spells out before it counts the rest. */
const REASONS_SHOWN = 2;

/**
 * What a delete did, for the banner: the counts as its title ("Deleted 7. 1 could not be deleted.") and, when some
 * stayed, why, as its description. A conversation that is open is the engine's own sentence for one and the same
 * sentence in the plural for several; any other reason is the engine's sentence, each said once. `stillSelected`
 * adds that the ones that stayed are still ticked, which is true after Delete selected and not after a row's Delete.
 */
export function deleteReport(
  outcome: DeleteOutcome,
  o: { stillSelected?: boolean } = {},
): { title: string; description?: string } {
  const { deleted, gone, failed } = outcome;
  const counts: string[] = [];
  if (deleted.length) counts.push(`Deleted ${deleted.length}.`);
  if (gone.length) counts.push(`${gone.length} ${gone.length === 1 ? 'was' : 'were'} already gone.`);
  if (failed.length) counts.push(`${failed.length} could not be deleted.`);
  const title = counts.join(' ') || 'Nothing was deleted.';
  if (!failed.length) return { title };
  const reasons = failureReasons(failed);
  const said = reasons.slice(0, REASONS_SHOWN);
  const more = reasons.length - said.length;
  if (more > 0) said.push(`And ${more} other reason${more === 1 ? '' : 's'}.`);
  if (o.stillSelected) said.push(failed.length === 1 ? 'It is still selected.' : 'They are still selected.');
  return { title, description: said.join(' ') };
}

/**
 * Each different reason once, as a sentence, in the order met. An id the engine quoted is taken out: it means
 * nothing to the owner, and with it every refusal would be a different sentence.
 */
function failureReasons(failed: DeleteOutcome['failed']): string[] {
  const open = failed.filter((f) => f.code === 'busy').length;
  const sentences = failed.map((f) => {
    if (f.code === 'busy' && open > 1) return 'Those conversations are open. Close them, then delete them.';
    const id = new RegExp(`(?<![\\w-])${f.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g');
    return f.reason
      .replace(id, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[.!?]?$/, '.');
  });
  return [...new Set(sentences)];
}

/** How many conversations, and how many commands, a delete's question names before it counts the rest. */
const NAMES_ASKED = 3;

/** A name cut to fit a sentence: three of them still fit a dialog on a phone. */
const cut = (name: string): string => (name.length > 40 ? `${name.slice(0, 39)}…` : name);

/** A conversation's title as a sentence quotes it. */
export const quoted = (session: Pick<SessionRow, 'title'>): string => `“${cut(sessionName(session))}”`;

/**
 * The question a delete asks, once, before anything is removed. One conversation is named whole; several are named
 * by the first three and a count of the rest, so the owner can see they ticked what they meant to. `running` is what
 * runs in their terminals (commandsRunningIn), which a delete ends. What is unsent in them is not deleted: `drafts` is
 * how many hold a draft (draftsIn), and each row says how many messages wait in it.
 */
export function confirmText(
  sessions: Pick<SessionRow, 'title' | 'waiting'>[],
  running: string[] = [],
  drafts = 0,
): DeleteQuestion {
  const one = sessions.length === 1;
  const names = one ? `“${sessionName(sessions[0])}”` : listed(sessions.map(quoted), NAMES_ASKED);
  const waiting = sessions.reduce((sum, s) => sum + (s.waiting ?? 0), 0);
  const ends = `Deleting ${one ? 'it' : 'them'} also ends what runs in ${one ? 'its terminal' : 'their terminals'}`;
  const commands = running.length > 0 ? ` ${ends}: ${listed(running.map(cut), NAMES_ASKED)}.` : '';
  return {
    title: one ? 'Delete this conversation for good?' : `Delete ${sessions.length} conversations for good?`,
    description: `${names} cannot be brought back.${unsentMoves(one ? 'Its' : 'Their', drafts, waiting)}${commands}`,
    cancel: one ? 'Keep it' : 'Keep them',
  };
}

/** What the question says of the drafts and waiting messages, which move to New. Nothing when there are none. */
function unsentMoves(whose: string, drafts: number, waiting: number): string {
  if (drafts + waiting === 0) return '';
  const counted = (n: number, what: string) => (n === 0 ? [] : [n === 1 ? what : `${n} ${what}s`]);
  const unsent = [...counted(drafts, 'unsent draft'), ...counted(waiting, 'waiting message')].join(' and ');
  return ` ${whose} ${unsent} ${drafts + waiting === 1 ? 'moves' : 'move'} to the message box on New.`;
}

/** The words of a delete's dialog; `cancel` is the button that keeps the conversations. */
export interface DeleteQuestion {
  title: string;
  description: string;
  cancel: string;
}
