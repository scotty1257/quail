import { lstat, readFile, readlink } from 'node:fs/promises';

/**
 * What sits at a path, as /undo and /rewind compare it: a regular file's bytes, nothing, or something that isn't a
 * file any more. A symlink is read as a link (its target), never through it, so a link someone put in a file's place
 * counts as a change rather than as the file it points at.
 */
export type FileSide =
  | { kind: 'file'; bytes: Buffer }
  | { kind: 'missing' }
  | { kind: 'directory' }
  | { kind: 'symlink'; target: string }
  /** A socket, a FIFO, a git submodule: nothing quail diffs or writes. */
  | { kind: 'other' };

/**
 * A path whose content a restore would replace although someone other than quail changed it: what is there now and
 * what the restore would put there. `path` is how the user should see it (relative to the project for /rewind).
 */
export interface Conflict {
  path: string;
  now: FileSide;
  restored: FileSide;
}

/** Read what is at `abs` without following a symlink there. An unreadable path throws: the caller can't compare it. */
export async function readSide(abs: string): Promise<FileSide> {
  const st = await lstat(abs).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return undefined;
    throw e;
  });
  if (!st) return { kind: 'missing' };
  if (st.isSymbolicLink()) return { kind: 'symlink', target: await readlink(abs) };
  if (st.isDirectory()) return { kind: 'directory' };
  if (!st.isFile()) return { kind: 'other' };
  return { kind: 'file', bytes: await readFile(abs) };
}

/** Whether two reads of a path found the same thing. */
export function sameSide(a: FileSide, b: FileSide): boolean {
  if (a.kind === 'file' && b.kind === 'file') return a.bytes.equals(b.bytes);
  if (a.kind === 'symlink' && b.kind === 'symlink') return a.target === b.target;
  return a.kind === b.kind;
}

/** Whether two conflict lists name the same paths with the same content on disk (the dialog still tells the truth). */
export function sameConflicts(a: Conflict[], b: Conflict[]): boolean {
  return a.length === b.length && a.every((c, i) => c.path === b[i].path && sameSide(c.now, b[i].now));
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Bytes that can't be shown as text: a NUL byte, or anything that isn't valid UTF-8. */
export function isBinary(bytes: Buffer): boolean {
  if (bytes.includes(0)) return true;
  try {
    utf8.decode(bytes);
    return false;
  } catch {
    return true;
  }
}
