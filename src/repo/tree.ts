import { type Dirent, opendirSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

/**
 * The first `limit` files and folders under `root`, relative to it, without the names in `skip` and what they hold.
 * They come level by level, the order of `readdirSync(root, { recursive: true })`, which can't stop early: it blocked
 * for 167 s in a folder of 1.3 million entries (#204). Here a folder is opened only once it is on the list itself, so
 * at most `limit` are, and a link back to a parent ends there too. Throws when a folder it opens can't be read.
 */
export function listTree(root: string, limit: number, skip: ReadonlySet<string> = new Set()): string[] {
  const paths: string[] = [];
  const folders = ['']; // grows while it is walked: each level adds the next
  for (const folder of folders) {
    for (const entry of folderEntries(join(root, folder))) {
      if (skip.has(entry.name)) continue;
      const path = join(folder, entry.name);
      paths.push(path);
      if (paths.length >= limit) return paths;
      if (leadsToFolder(entry, join(root, path))) folders.push(path);
    }
  }
  return paths;
}
