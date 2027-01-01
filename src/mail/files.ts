import { createHash } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
} from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { type FileShown, NotDone } from '../autonomy/effect';
import { hasHidden } from '../autonomy/said';
import { realTarget, resolvePath } from '../pathutil';
import { headText, inOneLine } from '../util/text';

/**
 * The files that go with a mail. Security-sensitive: no byte leaves but those the owner's card was made from. The card
 * has the real path, the size and the hash of each file. When the mail goes, the file is opened once, by that path and
 * through no link, and what was read from it is compared with the card and is itself what is sent. So nothing that
 * happens to the file after that matters.
 */

/** The most files one mail takes. */
export const MOST_FILES = 10;
/** The most bytes of them together. Many servers refuse a mail over 25 MB, and base64 makes a third more of a file. */
export const MOST_BYTES = 18 * 1024 * 1024;

/** How much of a file is looked at for how it begins, and how many characters of that a card shows. */
const START_BYTES = 4000;
const START_CHARS = 1000;

/** Set with O_RDONLY, macOS refuses a path with a link anywhere in it (O_NOFOLLOW_ANY, which Node doesn't name). */
const NO_LINKS = 0x20000000;

type Why = 'gone' | 'closed' | 'folder' | 'special' | 'two names' | 'changing' | 'large';

/** Why a file can't go. The message is what it is instead, for a special one. */
class Unfit extends Error {
  readonly why: Why;

  constructor(why: Why, what = '') {
    super(what);
    this.why = why;
  }
}

/** Throws for what isn't a plain file with one name: where the other name is, and so whether it is private, can't be told. */
function checkPlain(info: BigIntStats): void {
  if (info.isDirectory()) throw new Unfit('folder');
  if (info.isFIFO()) throw new Unfit('special', 'a named pipe');
  if (info.isSocket()) throw new Unfit('special', 'a socket');
  if (info.isSymbolicLink()) throw new Unfit('changing'); // `real` had none a moment ago
  if (!info.isFile()) throw new Unfit('special', 'a device');
  if (info.nlink !== 1n) throw new Unfit('two names');
}

/** Opens the file whose real path is `real`, through no link and without waiting for a pipe. */
function openPlain(real: string): number {
  // Opening a device can act on it, so it is looked at first. What counts is the look at the open file, in readOnce.
  checkPlain(lstatSync(real, { bigint: true }));
  const how = constants.O_RDONLY | constants.O_NONBLOCK;
  if (process.platform === 'darwin') return openSync(real, how | NO_LINKS);
  const fd = openSync(real, how | constants.O_NOFOLLOW);
  try {
    // Linux refuses only a link at the end of the path, but tells where an open file is.
    if (readlinkSync(`/proc/self/fd/${fd}`) !== real) throw new Unfit('changing');
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

/** All that is in an open file of `size` bytes. Never more than that, however it grows while it is read. */
function readAll(fd: number, size: number): Buffer {
  const into = Buffer.allocUnsafe(size + 1); // one more, to notice that it grew
  let length = 0;
  while (length < into.length) {
    const n = readSync(fd, into, length, into.length - length, null);
    if (!n) return into.subarray(0, length);
    length += n;
  }
  throw new Unfit('changing');
}

const isSame = (a: BigIntStats, b: BigIntStats): boolean =>
  a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink;

/** What an error of the file system says about the file. */
function unfitOf(e: unknown): Unfit {
  if (e instanceof Unfit) return e;
  const { code } = e as NodeJS.ErrnoException;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new Unfit('gone');
  return new Unfit(code === 'ELOOP' ? 'changing' : 'closed');
}

/** The bytes of the plain file at the real path `real`, `most` at most, read once from one open file. Throws Unfit. */
function readOnce(real: string, most: number): Buffer {
  let fd: number | undefined;
  try {
    fd = openPlain(real);
    const before = fstatSync(fd, { bigint: true });
    checkPlain(before);
    if (before.size > most) throw new Unfit('large');
    const bytes = readAll(fd, Number(before.size));
    if (!isSame(before, fstatSync(fd, { bigint: true }))) throw new Unfit('changing');
    return bytes;
  } catch (e) {
    throw unfitOf(e);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** How a text file begins; undefined for one that is no text, or empty. */
function startOf(bytes: Buffer): string | undefined {
  // As a stream: the last letter may be cut in two there, which doesn't make it less of a text.
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, START_BYTES), { stream: true });
  if (!text || text.includes('\0') || text.includes('\ufffd')) return undefined;
  return [...text].slice(0, START_CHARS).join('');
}

/** A file as its card has it, when it has at most `most` bytes. Throws Unfit. */
function shownFrom(real: string, most: number): FileShown {
  const bytes = readOnce(real, most);
  const start = startOf(bytes);
  return {
    ...{ name: basename(real), path: real, size: bytes.length, sha256: sha256(bytes) },
    ...(start !== undefined && { start }),
  };
}

/** Whether a mail program may take a file's name for an encoded one (RFC 2047), and show what that stands for instead. */
export const looksEncoded = (name: string): boolean => name.includes('=?');

/** Why the file that a call named `asked` can't go with a mail, for the model. */
function problemOf({ why, message }: Unfit, asked: string): string {
  const named = `"${headText(inOneLine(asked), 300)}"`;
  switch (why) {
    case 'folder':
      return `${named} is a folder. Name the files in it.`;
    case 'special':
      return `${named} is ${message}, not a regular file, so quail doesn't send it.`;
    case 'two names':
      return `${named} has a second name on this disk, and quail can't tell where. Make a copy of it and send that.`;
    case 'changing':
      return `${named} is being changed just now. Try again in a moment.`;
    case 'large':
      return 'These files are over 18 MB together, which many mail servers refuse.';
    default:
      return `There is no file ${named} that quail can read. Give its whole path.`;
  }
}

const namedAsEncoded = (name: string): string =>
  `"${headText(name, 300)}" has "=?" in its name, which some mail programs would show as another name. Rename it first.`;

/** The real path of a whole one, or of one that starts at `~`. Throws Unfit. */
function realPathOf(asked: string): string {
  const real = isAbsolute(asked) || asked.startsWith('~/') ? realTarget(resolvePath('/', asked)) : undefined;
  if (real === undefined) throw new Unfit('closed');
  return real;
}

/**
 * The files of a mail as its card shows them, each once, or why they can't go. `paths` are whole ones; blank ones are
 * left out. `secret` says why the file at a real path is private ("~/.ssh/id holds your SSH keys"), or nothing.
 */
export function filesFor(
  paths: readonly string[],
  secret: (path: string) => string | undefined,
): FileShown[] | { problem: string } {
  const named = paths.filter((path) => path.trim());
  if (named.length > MOST_FILES) return { problem: `That is ${named.length} files. Send at most ${MOST_FILES}.` };
  const files: FileShown[] = [];
  let left = MOST_BYTES;
  for (const asked of named) {
    try {
      const real = realPathOf(asked);
      if (files.some(({ path }) => path === real)) continue;
      if (hasHidden(real)) return { problem: 'A file has characters in its name that do not show.' };
      if (looksEncoded(basename(real))) return { problem: namedAsEncoded(basename(real)) };
      const why = secret(real);
      if (why) return { problem: `${inOneLine(why)}, so quail doesn't send it.` };
      const file = shownFrom(real, left);
      left -= file.size;
      files.push(file);
    } catch (e) {
      if (!(e instanceof Unfit)) throw e;
      return { problem: problemOf(e, asked) };
    }
  }
  return files;
}

/**
 * The bytes of a file whose card the owner said yes to, to be sent as they are here. Throws NotDone when they aren't the
 * very bytes of the card any more, or the file isn't a plain one in that very place.
 */
export function bytesOf(f: FileShown): Buffer {
  const no = (what: string) => new NotDone(`${inOneLine(f.name)} ${what}. Nothing was sent.`);
  const changed = () => no('has changed since you said yes');
  // A card has the file's own name and its real path, letter for letter. Another program may have put a link there since.
  const isOfCard = f.name === basename(f.path) && !hasHidden(f.path) && isAbsolute(f.path) && f.size <= MOST_BYTES;
  const real = isOfCard ? realTarget(f.path) : undefined;
  if (real !== f.path) throw changed();
  let bytes: Buffer;
  try {
    bytes = readOnce(real, f.size);
  } catch (e) {
    const { why } = unfitOf(e);
    if (why === 'gone') throw no('is not there any more');
    throw why === 'closed' ? no("can't be read any more") : changed();
  }
  if (bytes.length !== f.size || sha256(bytes) !== f.sha256) throw changed();
  return bytes;
}
