import { isAbsolute } from 'node:path';
import type { DesktopCommand, RecentFolder } from '../web/src/desktop';

/**
 * The folders opened in the app, newest first, as saved in userData/recent.json. Home and Projects list them. A
 * folder appears once, with the mode it was last opened in, as the Mac app's recent targets did.
 */

/** How many folders the list keeps. */
export const MAX_RECENT = 20;

const MODES = new Set<RecentFolder['mode']>(['code', 'work', 'chat', 'ask']);

/** The saved list, newest first: malformed entries and repeats of a folder are dropped, and it keeps MAX_RECENT. */
export function recentFrom(saved: unknown): RecentFolder[] {
  if (!Array.isArray(saved)) return [];
  const folders = saved.flatMap((item: unknown) => {
    const folder = asOpenedFolder(item);
    if (!folder) return [];
    // asOpenedFolder accepts only an object, so a null or a string in the file never gets this far.
    const openedAt = (item as { openedAt?: unknown }).openedAt;
    return typeof openedAt === 'number' && Number.isFinite(openedAt) ? [{ ...folder, openedAt }] : [];
  });
  folders.sort((a, b) => b.openedAt - a.openedAt);
  const seen = new Set<string>();
  return folders.filter((f) => !seen.has(f.path) && seen.add(f.path)).slice(0, MAX_RECENT);
}

/** `folder` first, opened at `now`; the same folder in another mode is replaced. */
export function withOpened(list: RecentFolder[], folder: Omit<RecentFolder, 'openedAt'>, now: number): RecentFolder[] {
  const entry = { path: folder.path, mode: folder.mode, openedAt: now };
  return [entry, ...list.filter((f) => f.path !== folder.path)].slice(0, MAX_RECENT);
}

/**
 * The mode a folder was last opened in, or undefined for one the list does not hold. The path is matched exactly, as
 * withOpened matches it when it replaces an entry.
 */
export function modeFor(list: RecentFolder[], path: string): RecentFolder['mode'] | undefined {
  return list.find((f) => f.path === path)?.mode;
}

/**
 * The command that opens a folder when nothing names a mode: File ▸ Open Folder…, a folder dropped on a window or the
 * Dock icon, and Open With. A folder the list holds opens in the mode it was last opened in. Without that, opening a
 * work folder this way started a code conversation, which replaced its entry, and Continue no longer found the work
 * conversation. A folder new to the list carries no mode, and the page opens it in code mode.
 */
export function folderCommand(list: RecentFolder[], path: string): Extract<DesktopCommand, { kind: 'openFolder' }> {
  const mode = modeFor(list, path);
  return { kind: 'openFolder', path, ...(mode ? { mode } : {}) };
}

export function withoutFolder(list: RecentFolder[], path: string): RecentFolder[] {
  return list.filter((f) => f.path !== path);
}

/**
 * A folder a page says it opened (DesktopBridge.opened), or undefined unless it is an absolute path and a known mode.
 * Only those two fields are kept, so nothing else a renderer sends reaches the file.
 */
export function asOpenedFolder(value: unknown): Omit<RecentFolder, 'openedAt'> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { path, mode } = value as { path?: unknown; mode?: unknown };
  if (typeof path !== 'string' || !isAbsolute(path)) return undefined;
  if (typeof mode !== 'string' || !MODES.has(mode as RecentFolder['mode'])) return undefined;
  return { path, mode: mode as RecentFolder['mode'] };
}
