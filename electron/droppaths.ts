import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { realTarget, within } from '../src/pathutil';
import { MAX_MENTIONED_FILES } from '../web/src/desktop';

/**
 * Where files dropped on a window are, as a message mentions them. The page has only File objects, which say no path;
 * the preload reads each one's from the system (electron/preload.ts), so no path here came from the page. Only the
 * names are looked up on the disk: nothing opens a file.
 */

/** The longest path looked at: macOS's own limit is 1,024 bytes. */
const MAX_PATH_CHARS = 4096;

/**
 * The paths a page asks about, '' for a file that has none, or undefined when they are anything but a list of those:
 * one that is wrong refuses them all, since the preload sends no such list.
 */
export function asDroppedPaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_MENTIONED_FILES) return undefined;
  const isPath = (p: unknown) =>
    p === '' || (typeof p === 'string' && p.length <= MAX_PATH_CHARS && isAbsolute(p) && !p.includes('\0'));
  return value.every(isPath) ? (value as string[]) : undefined;
}

/**
 * How a message names each of the files at `paths`: from the conversation's folder when the file is in it, `~/…` when
 * it is in the home folder, else in full. Undefined for one that has no path, and for one quail can't follow.
 *
 * Real folders are compared, as every other check compares them, since one folder can go by several names. A link is
 * named by where it stands, not by where it leads: that is what typing its name does, and the engine follows it then.
 */
export function pathsToMention(paths: readonly string[], o: { folder?: string; home: string }): (string | undefined)[] {
  const folder = o.folder && isAbsolute(o.folder) ? realTarget(o.folder) : undefined;
  const home = realTarget(o.home);
  return paths.map((path) => {
    const parent = path ? realTarget(dirname(path)) : undefined;
    if (parent === undefined) return undefined;
    const file = join(parent, basename(path));
    if (folder !== undefined && within(folder, parent)) return fromFolder(relative(folder, file));
    return home !== undefined && within(home, parent) ? `~/${relative(home, file)}` : file;
  });
}

/** A path from the conversation's folder. One that begins with ~ would be read as from the home folder. */
const fromFolder = (path: string): string => (path.startsWith('~') ? `./${path}` : path);
