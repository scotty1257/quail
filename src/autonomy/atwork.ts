import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Lock } from '../keeper/types';
import { dbName, stateDir } from '../paths';
import { isLocked, takeLock } from '../store/oslock';
import { tildify } from '../util/format';

/**
 * Which effects a living quail is at. The time in the row can't tell: a Mac that slept in the middle of an act wakes up
 * to one that looks left behind, and another quail may look after it before the act goes on. So whoever acts holds a
 * lock for as long as it is at it, which macOS lets go of when the process ends (src/store/oslock.ts).
 */

/** How long to wait for one that is just being looked at. Nobody else holds the lock of an act that hasn't begun. */
const LOCK_WAIT_MS = 500;

const lockPath = (effect: number): string => join(stateDir(), `effect-${dbName()}-${effect}.lock`);

function lockOn(path: string): Lock {
  try {
    const lock = takeLock(path, LOCK_WAIT_MS);
    if (lock) return lock;
    throw new Error('Another program has it.');
  } catch (cause) {
    throw new Error(`Quail can't lock ${tildify(path)}, so nothing was done. Check that file and its folder.`, {
      cause,
    });
  }
}

/** Shows every quail that this process is at the effect. Gives what ends that. It throws when it can't. */
export function startWork(effect: number): () => void {
  const lock = lockOn(lockPath(effect));
  return () => {
    lock.release();
    clearWork(effect);
  };
}

/** Whether a quail is at the effect, this one or another. When its lock can't be asked, one may be. */
export function isAtWork(effect: number): boolean {
  try {
    return isLocked(lockPath(effect));
  } catch {
    return true;
  }
}

/** Removes the files of a lock nobody has any more. An act begins once, so nobody wants it again. */
export function clearWork(effect: number): void {
  const path = lockPath(effect);
  try {
    for (const file of [path, `${path}-journal`]) rmSync(file, { force: true });
  } catch {} // empty files that stay do no harm
}
