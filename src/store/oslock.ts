import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Lock } from '../keeper/types';
import { ensurePrivateDir } from '../privatefs';

/**
 * A lock that macOS keeps: SQLite's own, on an empty file. It is let go of when the process that has it ends, however
 * it ends, so a quail that crashed leaves nothing behind that a process id, which another program may have by now, would
 * have to be asked about.
 */

/** Not an import, which would load it before db.ts has silenced the warning some Node versions print for it. */
const sqlite = () => process.getBuiltinModule('node:sqlite');

/**
 * The file at `path`, for SQLite to lock with flock(). By itself it takes the kind of lock that a process loses as soon
 * as it closes the file anywhere: read_file on it in one of Quail.app's chats, and a second quail could become the keeper
 * beside the app. The two kinds see each other on macOS. SQLite has no flock() elsewhere, and no keeper runs there.
 */
function toLock(path: string): URL {
  const url = pathToFileURL(path);
  if (process.platform === 'darwin') url.searchParams.set('vfs', 'unix-flock');
  return url;
}

const isBusy = (e: unknown) => /database is locked/i.test((e as Error).message);

/**
 * Takes the lock at `path`, or answers undefined when somebody still has it after `waitMs`: another process, or this
 * one. Any other trouble throws, since it says nothing about who has it.
 */
export function takeLock(path: string, waitMs: number): Lock | undefined {
  ensurePrivateDir(dirname(path));
  const handle = new (sqlite().DatabaseSync)(toLock(path), { timeout: waitMs });
  try {
    handle.exec('BEGIN EXCLUSIVE');
    return { release: () => handle.close() };
  } catch (e) {
    handle.close();
    if (isBusy(e)) return undefined;
    throw e;
  }
}

/**
 * Whether somebody has the lock at `path`, in this process or another. It only reads, so a process in a sandbox that
 * may write nothing can ask too, and it leaves the kind of lock to SQLite: that one lets two look at once.
 */
export function isLocked(path: string): boolean {
  if (!existsSync(path)) return false;
  const handle = new (sqlite().DatabaseSync)(path, { readOnly: true, timeout: 0 });
  try {
    handle.prepare('SELECT count(*) FROM sqlite_schema').get();
    return false;
  } catch (e) {
    if (isBusy(e)) return true;
    throw e;
  } finally {
    handle.close();
  }
}
