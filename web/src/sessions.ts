/**
 * The Conversations page's own logic, kept out of React so tests can call it: what the list shows under a filter,
 * the day each row sits under and its number, which rows are selected, and deleting several in turn.
 */
import type { Connection } from './connection';
import { calendarDaysAgo } from './recent';

type Request = Connection['request'];

/** A saved conversation as sessions.list sends it. */
export interface SessionRow {
  id: string;
  mode: string;
  model: string;
  title: string | null;
  cwd: string;
  created: number;
  updated: number;
  /** One sentence about it, when the engine has more to say than the title does (src/interaction/describe.ts). */
  description?: string;
}

/** A row of the list as shown. */
export interface ShownSession extends SessionRow {
  /** The engine's search found the words in its messages; nothing in its title or description says why it is here. */
  inMessages?: boolean;
}

/**
 * How many conversations the page loads, and so filters and selects among at once. Describing 200 rows costs the
 * engine about 10 ms (see describeSessions in src/store/db.ts); older ones are reached through the search.
 */
export const SESSIONS_LIMIT = 200;

/** The modes a conversation can be in, in the order their filter chips are shown. Add a mode here. */
export const SESSION_MODES: { value: string; label: string }[] = [
  { value: 'chat', label: 'Chat' },
  { value: 'code', label: 'Code' },
  { value: 'work', label: 'Work' },
  { value: 'ask', label: 'Ask' },
];

const UNTITLED = 'Untitled conversation';

/** The name a row is shown and spoken by. */
export const sessionName = (session: Pick<SessionRow, 'title'>): string => session.title?.trim() || UNTITLED;

/** The newest saved conversations, or, for a search, the ones whose title or messages hold the phrase. */
export async function findSessions(request: Request, query: string): Promise<SessionRow[]> {
  const q = query.trim();
  const reply = await request('sessions.list', q ? { query: q, limit: SESSIONS_LIMIT } : { limit: SESSIONS_LIMIT });
  return reply.sessions as SessionRow[];
}

/** One conversation at a glance, as sessions.inspect sends it. */
export interface SessionGlance {
  session: SessionRow;
  /** The messages there are to read: what the owner typed and what the model answered. */
  messages: number;
  first?: string;
  last?: { role: 'user' | 'assistant'; text: string };
}

/** Asks the engine for one saved conversation at a glance. It opens nothing. */
export async function inspectSession(request: Request, sessionId: string): Promise<SessionGlance> {
  return (await request('sessions.inspect', { sessionId })) as unknown as SessionGlance;
}

// ── days and numbers ────────────────────────────────────────────────────────

/** The heading a conversation last active at `updated` sits under: Today, Yesterday, then the date. */
export function dayLabel(updated: number, now: number): string {
  const days = calendarDaysAgo(updated, now);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const date = new Date(updated);
  return date.getFullYear() === new Date(now).getFullYear()
    ? date.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
    : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

/** The time of day a row shows beside its day's heading: "09:05". */
export function timeOfDay(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

/** One day of the list: its heading and its rows, each with its number in the whole list. */
export interface DayGroup {
  key: string;
  label: string;
  rows: { number: number; session: ShownSession }[];
}

/**
 * The list under its day headings, in the order given (newest first). The numbers run through the whole list as it
 * is shown, so 1 is the newest row on the page and a filter renumbers what is left.
 */
export function dayGroups(sessions: ShownSession[], now: number): DayGroup[] {
  const groups: DayGroup[] = [];
  sessions.forEach((session, i) => {
    const label = dayLabel(session.updated, now);
    const last = groups.at(-1);
    const group = last?.label === label ? last : { key: `day-${groups.length}`, label, rows: [] };
    if (group !== last) groups.push(group);
    group.rows.push({ number: i + 1, session });
  });
  return groups;
}

// ── filtering ───────────────────────────────────────────────────────────────

/** What narrows the list besides the search box: the pressed mode chips (none is every mode) and one folder. */
export interface SessionFilter {
  modes: string[];
  /** A conversation's folder, or '' for any. */
  project: string;
}

export const NO_FILTER: SessionFilter = { modes: [], project: '' };

/** Whether anything but the search box narrows the list. */
export const isFiltered = (filter: SessionFilter): boolean => filter.modes.length > 0 || filter.project !== '';

const wordsOf = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean);

function matchesWords(session: SessionRow, words: string[]): boolean {
  const hay = `${sessionName(session)} ${session.description ?? ''}`.toLowerCase();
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
 * The mode chips to show: one for each known mode the rows have, in SESSION_MODES order, and none when the rows are
 * all in one mode (a single chip would filter nothing). A pressed mode keeps its chip, so it can be released.
 */
export function modeChoices(rows: SessionRow[], pressed: string[]): { value: string; label: string }[] {
  const present = new Set([...rows.map((s) => s.mode), ...pressed]);
  const choices = SESSION_MODES.filter((m) => present.has(m.value));
  return choices.length > 1 ? choices : [];
}

/** The filter after a mode chip is pressed: that mode added, or taken away when it was pressed already. */
export function toggleMode(filter: SessionFilter, mode: string): SessionFilter {
  const modes = filter.modes.includes(mode) ? filter.modes.filter((m) => m !== mode) : [...filter.modes, mode];
  return { ...filter, modes };
}

/**
 * The project selector's options: "Any project", then each folder the rows are in, by folder name. None when the
 * rows share one folder. Two folders with one name are shown by their whole paths.
 */
export function projectChoices(rows: SessionRow[]): { value: string; label: string }[] {
  const folders = [...new Set(rows.map((s) => s.cwd))];
  if (folders.length < 2) return [];
  const nameOf = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;
  const twice = (name: string) => folders.filter((f) => nameOf(f) === name).length > 1;
  return [
    { value: '', label: 'Any project' },
    ...folders
      .map((path) => ({ value: path, label: twice(nameOf(path)) ? path : nameOf(path) }))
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

/** The count beside Select all: what is selected, or else how many rows are shown (of how many loaded). */
export function selectionLine(selected: number, shown: number, loaded = shown): string {
  if (selected > 0) return `${selected} of ${shown} selected`;
  const noun = `conversation${loaded === 1 ? '' : 's'}`;
  return shown === loaded ? `${shown} ${noun}` : `${shown} of ${loaded} ${noun}`;
}

// ── deleting ────────────────────────────────────────────────────────────────

/** What became of each conversation a delete was asked for. */
export interface DeleteOutcome {
  deleted: string[];
  /** The ones the engine refused, each with its own sentence (a conversation that is open, one already gone). */
  failed: { id: string; reason: string }[];
}

/**
 * Deletes conversations one at a time, each with the request the trash button sends. A list is not sent in one
 * request: the engine refuses a whole request when one conversation in it is open, and the rest should still go.
 * A refusal is kept with its reason and the next one is tried.
 */
export async function deleteEach(
  request: Request,
  ids: string[],
  onProgress: (done: number) => void = () => {},
): Promise<DeleteOutcome> {
  const outcome: DeleteOutcome = { deleted: [], failed: [] };
  for (const [i, id] of ids.entries()) {
    try {
      await request('sessions.delete', { sessionIds: [id] });
      outcome.deleted.push(id);
    } catch (e) {
      outcome.failed.push({ id, reason: e instanceof Error ? e.message : String(e) });
    }
    onProgress(i + 1);
  }
  return outcome;
}

/** The line after a delete: "Deleted 7. 1 could not be deleted: That conversation is open. Close it, then delete it." */
export function deleteReport(outcome: DeleteOutcome): string {
  const parts: string[] = [];
  if (outcome.deleted.length) parts.push(`Deleted ${outcome.deleted.length}.`);
  if (outcome.failed.length) {
    const reasons = [...new Set(outcome.failed.map((f) => f.reason.trim().replace(/[.!?]?$/, '.')))];
    parts.push(`${outcome.failed.length} could not be deleted: ${reasons.join(' ')}`);
  }
  return parts.join(' ');
}

/** The question a delete asks, once, before anything is removed. */
export function confirmText(sessions: Pick<SessionRow, 'title'>[]): {
  title: string;
  description: string;
  cancel: string;
} {
  if (sessions.length === 1) {
    return {
      title: 'Delete this conversation for good?',
      description: `“${sessionName(sessions[0])}” cannot be brought back.`,
      cancel: 'Keep it',
    };
  }
  return {
    title: `Delete ${sessions.length} conversations for good?`,
    description: 'They cannot be brought back.',
    cancel: 'Keep them',
  };
}
