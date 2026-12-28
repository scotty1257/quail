import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Lock } from '../keeper/types';
import { dataDir } from '../paths';
import { appendPrivateFile, PRIVATE_FILE_MODE } from '../privatefs';
import { takeLock as takeFileLock } from '../store/oslock';

/** The files a schedule has beside its row in the database: its log and its lock. */

const folder = () => join(dataDir(), 'schedules');

/** What a schedule's runs print, few lines each: what went wrong before a run could write it in the database. */
export const logPath = (id: number) => join(folder(), `${id}.log`);

const lockPath = (id: number) => join(folder(), `${id}.lock`);

/**
 * Writes a file that is there whole or not at all, for its owner alone. Not writePrivateFile, which makes the folder
 * private too: `~/Library/LaunchAgents` is shared with every other program of the owner's.
 */
export function writeFileAtomically(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Makes the log before launchd does, which would make it readable by everyone. */
export const makeLog = (id: number) => appendPrivateFile(logPath(id), '');

/** The size a log is cut at, and what is kept of it then. */
const LOG_LIMIT = 256 * 1024;
const LOG_KEPT = 64 * 1024;

/**
 * Keeps the end of a log that has grown past LOG_LIMIT. For the start of a run: the file is cut where it is and not
 * replaced, since launchd has it open for what this run prints.
 */
export function trimLog(id: number): void {
  const path = logPath(id);
  try {
    if (statSync(path).size <= LOG_LIMIT) return;
    const end = readFileSync(path).subarray(-LOG_KEPT);
    truncateSync(path, 0);
    appendPrivateFile(path, end.subarray(end.indexOf('\n') + 1).toString('utf8'));
  } catch {} // no log is no reason not to run
}

/** Whether a schedule's log has this text already. */
export function isLogged(id: number, text: string): boolean {
  try {
    return readFileSync(logPath(id), 'utf8').includes(text);
  } catch {
    return false;
  }
}

/** Removes a schedule's files. */
export function removeFiles(id: number): void {
  for (const path of [logPath(id), lockPath(id), `${lockPath(id)}-journal`]) rmSync(path, { force: true });
}

/** How long a run waits for the lock: longer than isRunning holds it, far shorter than a run. */
const LOCK_WAIT_MS = 2000;

/** The lock a schedule's run holds for as long as it lives, or undefined when another run of it has it. */
export const takeLock = (id: number, waitMs = LOCK_WAIT_MS): Lock | undefined => takeFileLock(lockPath(id), waitMs);

/** Whether a run of the schedule is going on, in this process or another. */
export function isRunning(id: number): boolean {
  if (!existsSync(lockPath(id))) return false;
  const lock = takeLock(id, 0);
  lock?.release();
  return !lock;
}
