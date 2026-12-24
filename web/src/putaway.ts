import type { MockupSummary } from '../../src/mockup/limits';
import type { Scene } from '../../src/model3d/scene';
import { browserStorage } from './theme';

/**
 * The panes the model opens (the 3D viewer, the mockups) that the owner has put away, by conversation. Kept in this
 * browser, so a reload doesn't bring them back.
 *
 * What is kept is how new the pane's newest thing was when it was put away, on the engine's clock. A mockup or a part
 * newer than that shows the pane again, also when it was made while no page was open to hear of it.
 */
export type OpenedPane = 'viewer' | 'mockups';

/** The localStorage key: `{ [sessionId]: { viewer?, mockups? } }` as JSON, the conversation put away last at the end. */
export const PUT_AWAY_KEY = 'quail.putAway';

/** The most conversations remembered: past it, the ones put away longest ago are forgotten. */
const MOST = 200;

type PutAway = Partial<Record<OpenedPane, number>>;

let held = new Map<string, PutAway>();
let stored: Pick<Storage, 'getItem' | 'setItem'> | undefined;
const listeners = new Set<() => void>();

/** Takes what `storage` remembers: once when the page loads. */
export function loadPutAway(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined): void {
  stored = storage;
  held = readPutAway(storage);
}

/** What was stored, keeping only what has the right shape. */
function readPutAway(storage: Pick<Storage, 'getItem'> | undefined): Map<string, PutAway> {
  const found = new Map<string, PutAway>();
  try {
    const kept: unknown = JSON.parse(storage?.getItem(PUT_AWAY_KEY) ?? '{}');
    for (const [sessionId, panes] of Object.entries(kept ?? {})) {
      const { viewer, mockups } = (panes ?? {}) as Record<string, unknown>;
      const good = {
        ...(typeof viewer === 'number' ? { viewer } : {}),
        ...(typeof mockups === 'number' ? { mockups } : {}),
      };
      if (Object.keys(good).length) found.set(sessionId, good);
    }
  } catch {
    // Blocked, or not JSON: nothing is put away.
  }
  return found;
}

// Only a page has a stored choice to read; touching localStorage in Node would only raise a warning.
if (typeof document !== 'undefined') loadPutAway(browserStorage());

/** Whether a conversation's pane is away, when the newest thing it has to show is as new as `newest`. */
export function isPutAway(sessionId: string, pane: OpenedPane, newest: number): boolean {
  const at = held.get(sessionId)?.[pane];
  return at !== undefined && newest <= at;
}

/** Puts a conversation's pane away, until it is brought back or has something newer than `newest` to show. */
export function putAway(sessionId: string, pane: OpenedPane, newest: number): void {
  change(sessionId, { ...held.get(sessionId), [pane]: newest });
}

/** Shows a pane that was put away. */
export function bringBack(sessionId: string, pane: OpenedPane): void {
  change(sessionId, { ...held.get(sessionId), [pane]: undefined });
}

function change(sessionId: string, panes: PutAway): void {
  // Out and in again, so the conversation changed last is the last to be forgotten.
  held.delete(sessionId);
  if (Object.values(panes).some((at) => at !== undefined)) held.set(sessionId, panes);
  for (const oldest of held.keys()) {
    if (held.size <= MOST) break;
    held.delete(oldest);
  }
  try {
    stored?.setItem(PUT_AWAY_KEY, JSON.stringify(Object.fromEntries(held)));
  } catch {
    // Not remembered; it still holds for this visit.
  }
  for (const fn of [...listeners]) fn();
}

/** Calls `fn` when any pane is put away or brought back; returns the way to stop. */
export function subscribePutAway(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** How new the newest version of a conversation's mockups is. */
export const newestMockup = (mockups: MockupSummary | undefined): number =>
  Math.max(0, ...(mockups?.sets ?? []).flatMap((set) => set.versions.map((v) => v.changedAt)));

/** When a conversation's part was opened; 0 for one saved before parts said. */
export const partOpened = (scene: Scene | null | undefined): number => scene?.file.openedAt ?? 0;
