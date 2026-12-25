import type { DatabaseSync } from 'node:sqlite';

/**
 * Giving the space of deleted rows back to the disk. SQLite keeps the pages they were in for later rows, so without
 * this a database only ever grows, and a few photos are more than years of words. A database gives pages back while it
 * is used only when it was made to (`auto_vacuum = INCREMENTAL`), and then only when asked.
 */

/** Free pages (4 KB each) left in the file, for the next messages to use: every save frees and takes some. */
const KEPT_PAGES = 1024;

/** Pages given back at a time. Everything here holds up the event loop, so 1 MB goes, and then the owner's turn. */
const SLICE_PAGES = 256;

/** How long after a change the free pages are counted, and the rest between two slices. */
const SETTLE_MS = 250;
const REST_MS = 20;

/** The write-ahead log is cut back to this once it is in the database: a big save would leave it as big as itself. */
const LOG_BYTES = 4 * 1024 * 1024;

/**
 * Makes a new database one that can give pages back. SQLite settles that with the first page, so this comes before
 * anything else is written. A database from before stays as it is, and later rows use its free pages: SQLite would have
 * to rewrite it whole. For 1 GB that took 19 seconds, which hold up the start, and in which another quail can neither
 * open the database nor save to it ("database is locked" after 5).
 */
export function allowReclaim(handle: DatabaseSync): void {
  handle.exec(`PRAGMA journal_size_limit = ${LOG_BYTES}`);
  const { page_count: pages } = handle.prepare('PRAGMA page_count').get() as { page_count: number };
  if (pages === 0) handle.exec('PRAGMA auto_vacuum = INCREMENTAL');
}

/** Whether the database was made to give pages back. In any other, asking for it does nothing, for ever. */
const canReclaim = (handle: DatabaseSync): boolean =>
  (handle.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum === 2;

const waiting = new WeakSet<DatabaseSync>();

/**
 * Gives back the space of what was deleted, soon and in slices, so a turn or a page never waits for it. A process that
 * ends first (`quail sessions rm`) leaves the rest to the next one that opens the database.
 */
export function reclaimSoon(handle: DatabaseSync, delay = SETTLE_MS): void {
  if (waiting.has(handle)) return;
  waiting.add(handle);
  setTimeout(() => {
    waiting.delete(handle);
    if (handle.isOpen && reclaimSlice(handle)) reclaimSoon(handle, REST_MS);
  }, delay).unref();
}

/** Runs `write`, which fails at once when another quail is writing: waiting for it would hold up a turn for seconds. */
function withoutWaiting(handle: DatabaseSync, write: () => void): void {
  const { timeout } = handle.prepare('PRAGMA busy_timeout').get() as { timeout: number };
  handle.exec('PRAGMA busy_timeout = 0');
  try {
    write();
  } finally {
    handle.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}

/** Gives one slice back; whether there is more to give. */
function reclaimSlice(handle: DatabaseSync): boolean {
  try {
    if (!canReclaim(handle)) return false;
    const { freelist_count: free } = handle.prepare('PRAGMA freelist_count').get() as { freelist_count: number };
    if (free <= KEPT_PAGES) return false;
    withoutWaiting(handle, () => handle.exec(`PRAGMA incremental_vacuum(${SLICE_PAGES})`));
    if (free - SLICE_PAGES > KEPT_PAGES) return true;
    // The file itself gets smaller when the log is written into it. PASSIVE never waits for another quail.
    handle.exec('PRAGMA wal_checkpoint(PASSIVE)');
  } catch {
    // Another quail is writing, or the disk is full: the next save or start tries again.
  }
  return false;
}
