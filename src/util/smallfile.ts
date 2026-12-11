import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

/** What reading a small text file found: its text, or why it wasn't read (with its size, so a change shows). */
export type SmallFile = { text: string } | { problem: string; size: number };

/**
 * Reads a text file only when it is a regular file of at most `max` bytes; undefined when it doesn't exist. Files a
 * cloned repo ships (settings, commands, skills) are read at startup, and git can store a symlink to /dev/zero or a
 * FIFO: a plain readFileSync would then read forever or block. The file is opened non-blocking and checked with
 * fstat on the same descriptor, so it can't be swapped between the check and the read.
 */
export function readSmallFile(path: string, max: number): SmallFile | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    return { problem: `couldn't read it: ${(e as Error).message}`, size: 0 };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { problem: "it isn't a regular file", size: st.size };
    if (st.size > max) return { problem: `it's over ${Math.round(max / 1024)} KB`, size: st.size };
    const buf = readFileSync(fd);
    if (buf.length > max) return { problem: `it's over ${Math.round(max / 1024)} KB`, size: buf.length };
    return { text: buf.toString('utf8') };
  } catch (e) {
    return { problem: `couldn't read it: ${(e as Error).message}`, size: 0 };
  } finally {
    closeSync(fd);
  }
}
