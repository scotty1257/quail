import { lstat, readFile, readlink } from 'node:fs/promises';

/**
 * Files bigger than this are not read for a conflict preview: a diff of them would be unreadable, and hundreds of
 * them after a branch switch would hold the rewind up. They show as "too large to diff".
 */
export const MAX_DIFF_BYTES = 10 * 1024 * 1024;

/**
 * What sits at a path, as /undo and /rewind compare it: a regular file's bytes, nothing, or something that isn't a
 * file any more. A symlink is read as a link (its target), never through it, so a link someone put in a file's place
 * counts as a change rather than as the file it points at.
 */
export type FileSide =
  | { kind: 'file'; bytes: Buffer }
  /** A file over the read limit, known by its size and, on disk, its modification time (in git, its object id). */
  | { kind: 'large'; size: number; mtimeMs?: number; id?: string }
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
  /** The file is not there now, since quail deleted it: `now` is the last copy of it, which keeping it puts back. */
  gone?: true;
}

/**
 * Read what is at `abs` without following a symlink there; a file over `maxBytes` is described, not read. An
 * unreadable path throws: the caller can't compare it.
 */
export async function readSide(abs: string, maxBytes = MAX_DIFF_BYTES): Promise<FileSide> {
  const st = await lstat(abs).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return undefined;
    throw e;
  });
  if (!st) return { kind: 'missing' };
  if (st.isSymbolicLink()) return { kind: 'symlink', target: await readlink(abs) };
  if (st.isDirectory()) return { kind: 'directory' };
  if (!st.isFile()) return { kind: 'other' };
  if (st.size > maxBytes) return { kind: 'large', size: st.size, mtimeMs: st.mtimeMs };
  return { kind: 'file', bytes: await readFile(abs) };
}

/** Whether two reads of a path found the same thing. */
export function sameSide(a: FileSide, b: FileSide): boolean {
  if (a.kind === 'file' && b.kind === 'file') return a.bytes.equals(b.bytes);
  if (a.kind === 'symlink' && b.kind === 'symlink') return a.target === b.target;
  if (a.kind === 'large' && b.kind === 'large') return a.size === b.size && a.mtimeMs === b.mtimeMs && a.id === b.id;
  return a.kind === b.kind;
}

/** Whether two conflict lists name the same paths with the same content on disk (the dialog still tells the truth). */
export function sameConflicts(a: Conflict[], b: Conflict[]): boolean {
  return (
    a.length === b.length &&
    a.every((c, i) => c.path === b[i].path && !c.gone === !b[i].gone && sameSide(c.now, b[i].now))
  );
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
