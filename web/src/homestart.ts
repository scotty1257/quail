/** What home's pickers start on: the mode and the folder the last conversation was started with, kept in this browser. */

import { isMode, type Mode } from './pickers';

/** The localStorage key: `{ mode, cwd? }` as JSON. */
export const HOME_START_KEY = 'quail.home.start';

/** Where the last conversation was started: its mode, and its folder when one was chosen. */
export interface HomeStart {
  mode: Mode;
  cwd?: string;
}

/** The last start, or a chat with no folder when there is none, it can't be read, or the browser blocks storage. */
export function readHomeStart(storage: Pick<Storage, 'getItem'> | undefined): HomeStart {
  try {
    const saved: unknown = JSON.parse(storage?.getItem(HOME_START_KEY) ?? 'null');
    if (typeof saved !== 'object' || saved === null) return { mode: 'chat' };
    const { mode, cwd } = saved as { mode?: unknown; cwd?: unknown };
    if (!isMode(mode)) return { mode: 'chat' };
    return typeof cwd === 'string' && cwd ? { mode, cwd } : { mode };
  } catch {
    return { mode: 'chat' };
  }
}

/**
 * Remembers a start, so home opens on it next, across a relaunch. Today's briefing is left out: it is a chat of its
 * own whatever the pickers say, and would turn Code into Chat every morning. `fromRoot` marks a folder nobody chose.
 */
export function rememberHomeStart(
  storage: Pick<Storage, 'setItem'> | undefined,
  o: { mode: string; cwd: string; today?: boolean; fromRoot?: boolean },
): void {
  if (o.today || !isMode(o.mode)) return;
  const start: HomeStart = o.fromRoot ? { mode: o.mode } : { mode: o.mode, cwd: o.cwd };
  try {
    storage?.setItem(HOME_START_KEY, JSON.stringify(start));
  } catch {
    // A full or blocked storage: home starts as it did before.
  }
}

/**
 * Whether a remembered folder can still be opened: `unknown` while the list of folders (the app's recent ones, or
 * quail web's projects) is loading, `gone` when it doesn't hold the folder or could not be read.
 */
export function rememberedFolder(
  cwd: string,
  offered: readonly string[] | undefined,
  loadFailed: boolean,
): 'here' | 'gone' | 'unknown' {
  if (offered) return offered.includes(cwd) ? 'here' : 'gone';
  return loadFailed ? 'gone' : 'unknown';
}
