import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ShownImage } from './registry';

/** The largest picture saved, shown or served: the same cap everywhere keeps a bad tool from filling the disk. */
export const MAX_TOOL_IMAGE_BYTES = 20 * 1024 * 1024;
/** Where a session's tool pictures live, below its folder. The page is only ever served files from here. */
export const TOOL_IMAGE_DIR = '.quail/images';

const EXTENSION: Record<ShownImage['mime'], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const startsWith = (data: Buffer, bytes: number[], at = 0) => bytes.every((b, i) => data[at + i] === b);

/**
 * The kind of picture these bytes are, by their magic bytes, or undefined. A mime string a server sent is never
 * trusted: it is the content that decides what gets saved and later served.
 */
export function imageMime(data: Buffer): ShownImage['mime'] | undefined {
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(data, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(data, [0x47, 0x49, 0x46, 0x38])) return 'image/gif'; // "GIF8"
  // WebP is a RIFF file: "RIFF", a size, then "WEBP". A WAV is RIFF too.
  if (startsWith(data, [0x52, 0x49, 0x46, 0x46]) && startsWith(data, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return undefined;
}

/** The same for an image in base64, the form a message carries one in. The longest signature is 12 bytes. */
export const imageMimeOf = (base64: string): ShownImage['mime'] | undefined =>
  imageMime(Buffer.from(base64.slice(0, 16), 'base64'));

/** The day as the owner's clock has it, `2026-12-29`: how the name of a kept picture starts. */
export const localDate = (d: Date) =>
  [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');

const SYMLINK_REFUSAL = (name: string) =>
  `${name} is a symlink, so quail won't save a picture through it. Remove it or make it a plain folder.`;

/** True when `path` is a symlink; false when it is anything else or does not exist. Other errors fail closed. */
function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * The folder pictures go in, made if needed. Fails closed like the hub's imageRoot (which serves from the same
 * place): a symlinked `.quail` or `.quail/images` would let a cloned repo send pictures outside the project, and the
 * page would then refuse to show them. The real path must be exactly `<real cwd>/.quail/images`.
 */
function ensureImageDir(cwd: string): string {
  const dir = join(cwd, TOOL_IMAGE_DIR);
  if (isSymlink(join(cwd, '.quail'))) throw new Error(SYMLINK_REFUSAL('.quail'));
  if (isSymlink(dir)) throw new Error(SYMLINK_REFUSAL(TOOL_IMAGE_DIR));
  mkdirSync(dir, { recursive: true });
  if (realpathSync.native(dir) !== join(realpathSync.native(cwd), TOOL_IMAGE_DIR))
    throw new Error(
      `${TOOL_IMAGE_DIR} does not lead to a folder inside the project, so quail won't save pictures there.`,
    );
  return dir;
}

/**
 * Saves a picture a tool made under `<cwd>/.quail/images/` as `YYYY-MM-DD-<8 hex>.<ext>` and says where, for the
 * result's `shownImages`. Throws an Error whose text is for the user when the bytes are not a png, jpeg, webp or gif
 * or are over MAX_TOOL_IMAGE_BYTES, or when `.quail` or `.quail/images` is a symlink; nothing is written then.
 */
export function saveToolImage(cwd: string, data: Buffer): ShownImage {
  if (data.length > MAX_TOOL_IMAGE_BYTES)
    throw new Error(`The image is ${(data.length / 1024 / 1024).toFixed(1)} MB; the most quail keeps is 20 MB.`);
  const mime = imageMime(data);
  if (!mime) throw new Error('The data is not a png, jpeg, webp or gif image.');
  const dir = ensureImageDir(cwd);
  const path = join(dir, `${localDate(new Date())}-${randomBytes(4).toString('hex')}.${EXTENSION[mime]}`);
  writeFileSync(path, data, { flag: 'wx' });
  return { path, mime };
}

/**
 * What `generate_image` tells the model about the picture it saved. The last sentence is for local models, which took
 * a screenshot and read the file to show the owner a picture that already stood under the call.
 */
export function savedPictureNote(path: string): string {
  return `Saved the picture to ${path}. The user can already see it, so don't open it to show them.`;
}
