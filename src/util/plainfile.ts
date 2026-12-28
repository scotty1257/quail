import { closeSync, constants, fstatSync, openSync, readFileSync, type Stats, statSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { devNull } from 'node:os';

/**
 * Reading a path the model or the user named. It can be a named pipe, whose open waits for a writer, or a device like
 * /dev/zero, whose read never ends; both have size 0, so a size limit doesn't catch them (#321). See smallfile.ts for
 * the files a cloned repo ships, which are read with a cap.
 */

/** Read-only, and without waiting: a pipe swapped in after the first check opens at once and is then refused. */
const READ_NOW = constants.O_RDONLY | constants.O_NONBLOCK;

/** Compared by device number, so a link to /dev/null counts too. */
const isNullDevice = (info: Stats) => info.isCharacterDevice() && info.rdev === statSync(devNull).rdev;

/**
 * What a path is, in words (`a named pipe`), when it is something quail must not open; undefined for a regular file,
 * for a folder, which opens harmlessly and which each caller words itself, and for /dev/null, an empty file.
 */
export function specialKind(info: Stats): string | undefined {
  if (info.isFile() || info.isDirectory() || isNullDevice(info)) return undefined;
  if (info.isFIFO()) return 'a named pipe';
  if (info.isSocket()) return 'a socket';
  return 'a device';
}

/** specialKind of what is at `path` now, links followed; undefined when nothing is there. */
export const specialKindAt = async (path: string): Promise<string | undefined> => {
  const info = await stat(path).catch(() => undefined);
  return info && specialKind(info);
};

/** What a tool answers for a special file. */
export const specialFileNote = (path: string, kind: string) =>
  `${path} is ${kind}, not a regular file, so quail didn't open it. Leave it alone, or ask the user.`;

/** The path holds something specialKind names, so it was not read. */
export class SpecialFileError extends Error {
  readonly kind: string;

  constructor(kind: string) {
    super(`it is ${kind}, not a regular file`);
    this.kind = kind;
  }
}

function refuseSpecial(info: Stats): void {
  const kind = specialKind(info);
  if (kind) throw new SpecialFileError(kind);
}

/**
 * The bytes of the file at `path`, links followed; throws SpecialFileError for a special file and the usual errors
 * otherwise. Checked before the open, which can act on a device, and again on the open file, which can't be swapped.
 */
export async function readPlainFile(path: string): Promise<Buffer> {
  refuseSpecial(await stat(path));
  const file = await open(path, READ_NOW);
  try {
    refuseSpecial(await file.stat());
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** Up to `length` bytes of the file at `path` from byte `from` on, for telling what it is without loading it. */
export async function plainFilePart(path: string, from: number, length: number): Promise<Buffer> {
  refuseSpecial(await stat(path));
  const file = await open(path, READ_NOW);
  try {
    refuseSpecial(await file.stat());
    const { bytesRead, buffer } = await file.read(Buffer.alloc(length), 0, length, from);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/** How much of a file plainFileChunks reads at a time. */
const CHUNK_BYTES = 1 << 20;

/** readPlainFile a piece at a time, for a file too big to hold. The file is closed when the caller stops early. */
export async function* plainFileChunks(path: string): AsyncGenerator<Buffer> {
  refuseSpecial(await stat(path));
  const file = await open(path, READ_NOW);
  try {
    refuseSpecial(await file.stat());
    while (true) {
      const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(CHUNK_BYTES), 0, CHUNK_BYTES);
      if (!bytesRead) return;
      yield buffer.subarray(0, bytesRead);
    }
  } finally {
    await file.close();
  }
}

/** readPlainFile for callers that can't wait: there a pipe would freeze the whole app, not one call. */
export function readPlainFileSync(path: string): Buffer {
  refuseSpecial(statSync(path));
  const fd = openSync(path, READ_NOW);
  try {
    refuseSpecial(fstatSync(fd));
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
