import type { SessionRow } from '../../src/engine/protocol/results';
import { cutSessionRows } from '../../src/interaction/sessionrows';
import type { SavedFrame } from './connection';
import { shownMode } from './pickers';
import { RECENT_LIMIT, type SavedConversation } from './recent';
import type { SavedStore } from './saved';

/** The localStorage key: the sidebar's rows as the engine last sent them, a JSON array. */
export const LAST_LIST_KEY = 'quail.recent.last';

/** The only fields kept: what a row draws, and `waiting`, which the question before a delete names. */
function keptRow({ id, title, updated, pinnedAt, mode, waiting }: SavedConversation): SavedConversation {
  return {
    id,
    title,
    updated,
    ...(pinnedAt !== undefined ? { pinnedAt } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(waiting ? { waiting } : {}),
  };
}

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** A stored row, checked field by field; undefined when it lacks what every row has. */
function readRow(value: unknown): SavedConversation | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, title, updated, pinnedAt, mode, waiting } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !id || !isTime(updated)) return undefined;
  if (typeof title !== 'string' && title !== null) return undefined;
  return keptRow({
    id,
    title,
    updated,
    pinnedAt: isTime(pinnedAt) ? pinnedAt : undefined,
    mode: shownMode(mode),
    waiting: isTime(waiting) && waiting > 0 ? waiting : undefined,
  });
}

/** The stored rows, without any that can't be read or that repeats an id. */
function readRows(storage: Pick<Storage, 'getItem'> | undefined): SavedConversation[] {
  try {
    const stored: unknown = JSON.parse(storage?.getItem(LAST_LIST_KEY) ?? '[]');
    if (!Array.isArray(stored)) return [];
    const rows = new Map<string, SavedConversation>();
    for (const value of stored) {
      const row = readRow(value);
      if (row && !rows.has(row.id)) rows.set(row.id, row);
    }
    return [...rows.values()].slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

/** The rows the sidebar lists of all the page was sent, which may be the Conversations page's 200. */
function sidebarRows(rows: SessionRow[]): SavedConversation[] {
  const isPinned = (row: SessionRow) => row.pinnedAt !== undefined;
  const cut = cutSessionRows(
    rows.filter(isPinned),
    rows.filter((row) => !isPinned(row)),
    RECENT_LIMIT,
  );
  return cut.map(keptRow);
}

/**
 * Keeps a copy of the sidebar's list for the next launch, and returns what gives the last one: the desktop app draws it
 * while its engine starts, where the sidebar would be empty. It is no answer of the engine's, so the store never holds
 * it (SavedStore.view), and the first answer takes its place. Only main.tsx's desktop side makes one: a browser may be
 * anyone's, and is left no titles.
 */
export function lastList({
  storage,
  saved,
  onSaved,
}: {
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  saved: Pick<SavedStore, 'view' | 'subscribe'>;
  onSaved: (fn: (frame: SavedFrame) => void) => void;
}): () => SavedConversation[] {
  let last = readRows(storage);
  // A list read just before a delete can arrive after it, and must not bring the conversation back.
  const deleted = new Set<string>();

  const keep = (rows: SavedConversation[]) => {
    const next = rows.filter((row) => !deleted.has(row.id));
    if (JSON.stringify(next) === JSON.stringify(last)) return;
    last = next;
    try {
      storage?.setItem(LAST_LIST_KEY, JSON.stringify(next));
    } catch {
      // A full or blocked storage: the next launch draws an older list, or none, until the engine answers.
    }
  };
  // It wants no rows of its own: it keeps what the sidebar's listener has loaded.
  saved.subscribe(() => {
    const { rows } = saved.view();
    if (rows) keep(sidebarRows(rows));
  }, 0);
  onSaved((frame) => {
    for (const id of frame.deleted) deleted.add(id);
    keep(last);
  });
  return () => last;
}
