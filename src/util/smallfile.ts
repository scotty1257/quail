import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';

/** What reading a small text file found: its text, or why it wasn't read (with its size, so a change shows). */
export type SmallFile = { text: string } | { problem: string; size: number };

/**
 * Reads a text file only when it is a regular file of at most `max` bytes; undefined when it doesn't exist. Files a
 * cloned repo ships (settings, commands, skills) are read at startup, and git can store a symlink to /dev/zero or a
 * FIFO: a plain readFileSync would then read forever or block. The file is opened non-blocking and checked with
 * fstat on the same descriptor, so it can't be swapped between the check and the read. At most `max + 1` bytes are
 * read, so a file that grows after the check still can't be read past the cap. `noFollow` refuses a path whose last
 * part is a symlink (ELOOP comes back as a problem), for a caller that checked the path's real location.
 */
export function readSmallFile(path: string, max: number, o: { noFollow?: boolean } = {}): SmallFile | undefined {
  let fd: number;
  const noFollow = o.noFollow ? (constants.O_NOFOLLOW ?? 0) : 0;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | noFollow);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    // The code, not the message: the message holds the absolute path, which would make the /trust hash differ
    // between two checkouts of the same repo.
    return { problem: `couldn't read it (${code ?? 'error'})`, size: 0 };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { problem: "it isn't a regular file", size: st.size };
    if (st.size > max) return { problem: `it's over ${Math.round(max / 1024)} KB`, size: st.size };
    const buf = readUpTo(fd, max + 1);
    if (buf.length > max) return { problem: `it's over ${Math.round(max / 1024)} KB`, size: buf.length };
    return { text: buf.toString('utf8') };
  } catch (e) {
    return { problem: `couldn't read it (${(e as NodeJS.ErrnoException).code ?? 'error'})`, size: 0 };
  } finally {
    closeSync(fd);
  }
}

/**
 * The most quail reads of a project file it looks at by itself to learn about the project (package.json,
 * pyproject.toml): far more than one holds.
 */
const MAX_PROJECT_FILE = 1024 * 1024;

/** readSmallFile for a caller that treats a file it can't use as a missing one: the text, or undefined. */
export function smallFileText(path: string, max = MAX_PROJECT_FILE): string | undefined {
  const found = readSmallFile(path, max);
  return found && 'text' in found ? found.text : undefined;
}

/** smallFileText without blocking, for a file on a disk that may not answer. */
export async function readSmallText(path: string, max = MAX_PROJECT_FILE): Promise<string | undefined> {
  let file: FileHandle | undefined;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = await file.stat();
    if (!st.isFile() || st.size > max) return;
    const buf = Buffer.alloc(max + 1);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await file.read(buf, got, buf.length - got, null);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return got > max ? undefined : buf.toString('utf8', 0, got);
  } catch {
    return;
  } finally {
    await file?.close().catch(() => {});
  }
}

/** Up to `limit` bytes from the start of `fd`, stopping early at end of file. */
function readUpTo(fd: number, limit: number): Buffer {
  const buf = Buffer.alloc(limit);
  let got = 0;
  while (got < limit) {
    const n = readSync(fd, buf, got, limit - got, null);
    if (n === 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}
