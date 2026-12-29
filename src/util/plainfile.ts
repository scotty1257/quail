import { closeSync, constants, fstatSync, openSync, readFileSync, type Stats, statSync } from 'node:fs';
import { type FileHandle, open, readlink, stat } from 'node:fs/promises';
import { devNull } from 'node:os';
import { realTarget } from '../pathutil';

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
 * What `read` makes of the open file at `path`, links followed; throws SpecialFileError for a special file and the
 * usual errors otherwise. Checked before the open, which can act on a device, and again on the open file, which can't
 * be swapped.
 */
async function inPlainFile<T>(path: string, read: (file: FileHandle) => Promise<T>): Promise<T> {
  refuseSpecial(await stat(path));
  const file = await open(path, READ_NOW);
  try {
    refuseSpecial(await file.stat());
    return await read(file);
  } finally {
    await file.close();
  }
}

/** The bytes of the file at `path` (inPlainFile). */
export const readPlainFile = (path: string): Promise<Buffer> => inPlainFile(path, (file) => file.readFile());

/** Where a file that was opened really is, and how many names it has there: more than one is a hard link. */
export interface FilePlace {
  real: string;
  links: number;
}

/** Set with O_RDONLY, macOS refuses a path with a link anywhere in it (O_NOFOLLOW_ANY, which Node doesn't name). */
const NO_LINKS = 0x20000000;

/** The real path of an open file. macOS has none to give for one, so the path is opened again and has to be the same. */
async function realPathOf(file: FileHandle, path: string): Promise<string | undefined> {
  if (process.platform === 'linux') return readlink(`/proc/self/fd/${file.fd}`);
  const real = process.platform === 'darwin' ? realTarget(path) : undefined;
  if (real === undefined) return undefined;
  const again = await open(real, READ_NOW | NO_LINKS);
  try {
    const [a, b] = await Promise.all([file.stat({ bigint: true }), again.stat({ bigint: true })]);
    return a.dev === b.dev && a.ino === b.ino ? real : undefined;
  } finally {
    await again.close();
  }
}

/** Undefined when quail can't tell: the file was replaced since it was opened, say, or a link on the way there turned. */
async function placeOf(file: FileHandle, path: string): Promise<FilePlace | undefined> {
  try {
    const { nlink: before } = await file.stat();
    const real = await realPathOf(file, path);
    const { nlink: after } = await file.stat();
    return real === undefined ? undefined : { real, links: Math.max(before, after) };
  } catch {
    return undefined;
  }
}

/**
 * readPlainFile, with the place of the very file the bytes are from: a later look at `path` may find another one there.
 * A save often puts a new file in the old one's place, and when that happens during the look, the old one is nowhere.
 * So then the path is opened once more, which finds the new one.
 */
export async function readPlacedFile(path: string, signal?: AbortSignal): Promise<PlacedFile> {
  const withBytes = async (file: FileHandle, place: FilePlace | undefined) => ({
    bytes: await file.readFile({ signal }),
    place,
  });
  const found = await inPlainFile(path, async (file) => {
    const place = await placeOf(file, path);
    return place?.links ? withBytes(file, place) : undefined;
  });
  return found ?? inPlainFile(path, async (file) => withBytes(file, await placeOf(file, path)));
}

/** A file's bytes, and where that file is; undefined when quail can't tell. */
interface PlacedFile {
  bytes: Buffer;
  place: FilePlace | undefined;
}

/** Up to `length` bytes of the file at `path` from byte `from` on, for telling what it is without loading it. */
export const plainFilePart = (path: string, from: number, length: number): Promise<Buffer> =>
  inPlainFile(path, async (file) => {
    const { bytesRead, buffer } = await file.read(Buffer.alloc(length), 0, length, from);
    return buffer.subarray(0, bytesRead);
  });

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
