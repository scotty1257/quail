import { type Dirent, opendirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { realRoot, realTarget } from '../pathutil';

/**
 * The most entries read from one folder. These walks run on the event loop, so nothing else happens until they
 * return: this many take about 0.1 s to read and sort, and the time grows with the folder.
 */
const MAX_FOLDER_ENTRIES = 50_000;

/**
 * What a folder holds, in readdirSync's order (by the bytes of the name). Only the first MAX_FOLDER_ENTRIES the disk
 * returns are read, so a bigger folder gives some of its entries, still sorted. Throws when it can't be read.
 */
export function folderEntries(path: string): Dirent[] {
  const read: { bytes: Buffer; entry: Dirent }[] = [];
  const folder = opendirSync(path);
  try {
    while (read.length < MAX_FOLDER_ENTRIES) {
      const entry = folder.readSync();
      if (!entry) break;
      read.push({ bytes: Buffer.from(entry.name), entry });
    }
  } finally {
    folder.closeSync();
  }
  return read.sort((a, b) => Buffer.compare(a.bytes, b.bytes)).map(({ entry }) => entry);
}

/** Whether an entry is a folder or a link to one. A link that leads nowhere, or round in a circle, is not. */
function leadsToFolder(entry: Dirent, path: string): boolean {
  if (!entry.isSymbolicLink()) return entry.isDirectory();
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Files and folders by path, and what the list can say about a path it doesn't hold. */
export interface Listing {
  paths: string[];
  /**
   * Whether `path` would be listed if it were there. False for what the list leaves out, past the end of a list that
   * was cut, and in a folder that was read in part or not at all: a path missing there may still be on the disk.
   */
  covers: (path: string) => boolean;
  /** The list was cut at its limit: there may be more files, which it can't name. */
  cut?: true;
  /** Git ignores everything here, so the list is what the disk holds (listProjectFiles). */
  ignored?: true;
}

/** Whether `a` comes after `b` in listTree's order: shallower first, then folder by folder by the bytes of the name. */
function comesAfter(a: string, b: string): boolean {
  const [as, bs] = [a.split('/'), b.split('/')];
  if (as.length !== bs.length) return as.length > bs.length;
  const i = as.findIndex((name, level) => name !== bs[level]);
  return i >= 0 && Buffer.compare(Buffer.from(as[i]), Buffer.from(bs[i])) > 0;
}

/**
 * The first `limit` files and folders under `root`, relative to it, without the names in `skip` and what they hold.
 * They come level by level, the order of `readdirSync(root, { recursive: true })`, which can't stop early: it blocked
 * for 167 s in a folder of 1.3 million entries (#204). Here a folder is opened only once it is on the list itself, so
 * at most `limit` are, and a link back to a parent ends there too. A folder below `root` that can't be read is listed
 * without what it holds (~/.Trash is one, #341), and so is one that `isClosed` names by its real path. Throws when
 * `root` can't be read.
 */
export function listTree(
  root: string,
  limit: number,
  skip: ReadonlySet<string> = new Set(),
  isClosed: (real: string) => boolean = () => false,
): Listing {
  const paths: string[] = [];
  const notWhole: string[] = []; // folders read in part or not at all, each as the start of the paths in it
  const covers = (path: string) =>
    !path.split('/').some((name) => skip.has(name)) &&
    !(paths.length >= limit && comesAfter(path, paths[paths.length - 1])) &&
    !notWhole.some((start) => path.startsWith(start));
  const folders = [{ folder: '', real: realRoot(root) }]; // grows while it is walked: each level adds the next
  for (const { folder, real } of folders) {
    let entries: Dirent[] = [];
    try {
      entries = folderEntries(join(root, folder));
      if (entries.length >= MAX_FOLDER_ENTRIES) notWhole.push(folder && `${folder}/`);
    } catch (e) {
      if (!folder) throw e;
      notWhole.push(`${folder}/`);
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const path = join(folder, entry.name);
      paths.push(path);
      if (paths.length >= limit) return { paths, covers, cut: true };
      const at = join(root, path);
      if (!leadsToFolder(entry, at)) continue;
      const realPath = entry.isSymbolicLink() ? realTarget(at) : join(real, entry.name);
      if (!realPath || isClosed(realPath)) notWhole.push(`${path}/`);
      else folders.push({ folder: path, real: realPath });
    }
  }
  return { paths, covers };
}

/**
 * Files git listed (sorted by the bytes of their paths, and without the names in `skip`) as a Listing of at most
 * `limit`: the ones nearest to the top, which say most about a project, as in listTree.
 */
export function nearestFiles(files: string[], limit: number, skip: ReadonlySet<string>): Listing {
  const depth = (path: string) => path.split('/').length;
  const paths = files
    .map((path) => ({ path, depth: depth(path) }))
    .sort((a, b) => a.depth - b.depth)
    .slice(0, limit)
    .map(({ path }) => path);
  const hasRoomFor = (path: string) => {
    const last = paths[paths.length - 1];
    const deeper = depth(path) - depth(last);
    return deeper < 0 || (deeper === 0 && Buffer.compare(Buffer.from(path), Buffer.from(last)) <= 0);
  };
  const isCut = files.length > limit;
  return {
    paths,
    covers: (path) => !path.split('/').some((name) => skip.has(name)) && (!isCut || hasRoomFor(path)),
    ...(isCut ? { cut: true } : {}),
  };
}
