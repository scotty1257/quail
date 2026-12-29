import { isAbsolute } from 'node:path';
import { asEggLook, type EggLook } from '../src/art/egglook';
import type { DesktopCommand, OpenedFolder, RecentFolder } from '../web/src/desktop';

/**
 * The folders opened in the app, newest first, as saved in userData/recent.json. Home and Projects list them. A
 * folder appears once, with the mode it was last opened in, as the Mac app's recent targets did.
 */

/** How many folders the list keeps besides the pinned ones, which it never drops. */
export const MAX_RECENT = 20;

const MODES = new Set<RecentFolder['mode']>(['code', 'work', 'chat', 'ask']);

/** Every pinned folder and the first MAX_RECENT of the others, in the order they came. */
function kept(list: RecentFolder[]): RecentFolder[] {
  let others = 0;
  return list.filter((f) => f.pinnedAt !== undefined || ++others <= MAX_RECENT);
}

/**
 * The saved list, newest first, pinned or not: malformed entries and repeats of a folder are dropped, and it is cut to
 * what the app keeps. A pin or an egg the file has wrong is dropped on its own, since the folder is still one that was opened.
 */
export function recentFrom(saved: unknown): RecentFolder[] {
  if (!Array.isArray(saved)) return [];
  const folders = saved.flatMap((item: unknown) => {
    const folder = asOpenedFolder(item);
    if (!folder) return [];
    // asOpenedFolder accepts only an object, so a null or a string in the file never gets this far.
    const { openedAt, pinnedAt, egg } = item as { openedAt?: unknown; pinnedAt?: unknown; egg?: unknown };
    const look = asEggLook(egg);
    if (!isTime(openedAt)) return [];
    return [{ ...folder, openedAt, ...(isTime(pinnedAt) ? { pinnedAt } : {}), ...(look ? { egg: look } : {}) }];
  });
  folders.sort((a, b) => b.openedAt - a.openedAt);
  const seen = new Set<string>();
  return kept(folders.filter((f) => !seen.has(f.path) && seen.add(f.path)));
}

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** `folder` first, opened at `now`; the same folder in another mode is replaced, and keeps its pin and its egg. */
export function withOpened(list: RecentFolder[], folder: OpenedFolder, now: number): RecentFolder[] {
  const { pinnedAt, egg } = list.find((f) => f.path === folder.path) ?? {};
  const entry = {
    path: folder.path,
    mode: folder.mode,
    openedAt: now,
    ...(pinnedAt === undefined ? {} : { pinnedAt }),
    ...(egg ? { egg } : {}),
  };
  return kept([entry, ...list.filter((f) => f.path !== folder.path)]);
}

/**
 * The list with the folder at `path` pinned at `now`, or no longer pinned. Its place stays, since the list is in the
 * order folders were opened; one unpinned with MAX_RECENT others opened since leaves the list. A path the list does
 * not hold gives back the very same list, so a page can't add a folder by pinning it, and the caller has nothing to save.
 */
export function withPinned(list: RecentFolder[], path: string, pinned: boolean, now: number): RecentFolder[] {
  if (!list.some((f) => f.path === path)) return list;
  return kept(
    list.map((f) => {
      if (f.path !== path) return f;
      const { pinnedAt: _before, ...folder } = f;
      return pinned ? { ...folder, pinnedAt: now } : folder;
    }),
  );
}

/**
 * The list with this egg on the folder at `path`, or without one, for the egg drawn from its path. As withPinned does,
 * it gives back the very same list for a path it does not hold.
 */
export function withEgg(list: RecentFolder[], path: string, egg: EggLook | undefined): RecentFolder[] {
  if (!list.some((f) => f.path === path)) return list;
  return list.map((f) => {
    if (f.path !== path) return f;
    const { egg: _before, ...folder } = f;
    return egg ? { ...folder, egg } : folder;
  });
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
export function asOpenedFolder(value: unknown): OpenedFolder | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { path, mode } = value as { path?: unknown; mode?: unknown };
  if (typeof path !== 'string' || !isAbsolute(path)) return undefined;
  if (typeof mode !== 'string' || !MODES.has(mode as RecentFolder['mode'])) return undefined;
  return { path, mode: mode as RecentFolder['mode'] };
}
