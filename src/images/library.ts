import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { chmod, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { picturesDir } from '../paths';
import { PRIVATE_FILE_MODE, writePrivateFile } from '../privatefs';
import { imageMime, localDate } from '../tools/toolimages';
import { saveFailure } from '../util/savefailure';
import type { Drawn } from './draw';
import type { Ask } from './request';

/**
 * Every picture drawn on this Mac, in a folder that only the owner can read: `<id>.png` with what it was made from in
 * `<id>.json`, and beside them a small copy and the picture it was edited from. They never sync and are in no database.
 */

const ID = /^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/;

/** Whether `id` has the form of a picture's id. There may be no such picture. */
export const isPictureId = (id: string): boolean => ID.test(id);

const pictureSchema = z.object({
  id: z.string().regex(ID),
  /** The words it was drawn from, as they were typed. */
  prompt: z.string(),
  shape: z.enum(['square', 'portrait', 'landscape']),
  quality: z.enum(['quick', 'best', 'max']),
  /** The size that was asked for. One without it was drawn at 1. */
  megapixels: z.literal([1, 2, 4]).optional(),
  width: z.number(),
  height: z.number(),
  seed: z.number(),
  /** When it was done, and how many milliseconds it took. */
  at: z.number(),
  ms: z.number(),
  /** The id of the picture in the library that it was edited from. */
  from: z.string().regex(ID).optional(),
  /** Whether the picture it was edited from is kept with it. */
  hasSource: z.literal(true).optional(),
});

export type Picture = z.infer<typeof pictureSchema>;

type Part = 'full' | 'thumb' | 'source';
/** The files of a picture, by what follows its id. The source has one of its two. */
const ENDINGS: Record<Part, string[]> = {
  full: ['.png'],
  thumb: ['.thumb.jpg'],
  source: ['.source.png', '.source.jpg'],
};
const SIDECAR = '.json';

/** Where a file of the picture `id` is. An id comes from a page or a command, so one of another form has no files. */
const fileOf = (id: string, ending: string): string | undefined =>
  ID.test(id) ? join(picturesDir(), `${id}${ending}`) : undefined;

/** The bytes of a regular file, or undefined: a link in the folder is not followed, and a pipe is not waited for. */
function readOwnFile(path: string | undefined): Buffer | undefined {
  if (!path) return undefined;
  let file: number | undefined;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    return fstatSync(file).isFile() ? readFileSync(file) : undefined;
  } catch {
    return undefined;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

const THUMB_SIDE = 512;
const THUMB_LIMIT_MS = 10_000;

/** Makes the small copy of the picture at `full`. The library does without one that can't be made. */
async function makeThumb(full: string, thumb: string): Promise<void> {
  const made = `${thumb}.tmp`;
  const args = ['-Z', String(THUMB_SIDE), '-s', 'format', 'jpeg', full, '--out', made];
  try {
    await promisify(execFile)('/usr/bin/sips', args, { env: {}, timeout: THUMB_LIMIT_MS, killSignal: 'SIGKILL' });
    await chmod(made, PRIVATE_FILE_MODE);
    await rename(made, thumb);
  } catch {
    rmSync(made, { force: true });
  }
}

/** Any file of a picture, one that is still being written too: `<id>.png`, `.<id>.json.<pid>.<hex>.tmp`. */
const FILE_OF_PICTURE = /^\.?(\d{4}-\d{2}-\d{2}-[0-9a-f]{8})\./;
/** Another quail may be saving a picture right now, and it writes the sidecar last. */
const LEFTOVER_MS = 60 * 60_000;
let isSwept = false;

/** Once in a process: removes what a quail left that ended in the middle of a save. Nothing would ever list it. */
function sweepOnce(): void {
  if (isSwept) return;
  isSwept = true;
  try {
    const names = readdirSync(picturesDir());
    const all = new Set(names);
    for (const name of names) {
      const id = FILE_OF_PICTURE.exec(name)?.[1];
      if (!id || all.has(`${id}${SIDECAR}`)) continue;
      const path = join(picturesDir(), name);
      const file = lstatSync(path);
      if (file.isFile() && Date.now() - file.mtimeMs > LEFTOVER_MS) rmSync(path, { force: true });
    }
  } catch {
    // There is no folder yet, or a file there can't be removed. Neither is a reason not to draw.
  }
}

/** Keeps a picture and what it was made from. What was written of one that can't be kept whole is removed again. */
export async function savePicture(drawn: Drawn, ask: Ask, from?: string): Promise<Picture> {
  sweepOnce();
  const at = Date.now();
  const id = `${localDate(new Date(at))}-${randomBytes(4).toString('hex')}`;
  const { prompt, shape, quality, megapixels, seed, source } = ask;
  const picture: Picture = {
    ...{ id, prompt, shape, quality, ...drawn.size, seed, at, ms: drawn.ms },
    ...(megapixels && { megapixels }),
    ...(from !== undefined && { from }),
    ...(source && { hasSource: true }),
  };
  const path = (ending: string) => join(picturesDir(), `${id}${ending}`);
  try {
    writePrivateFile(path('.png'), drawn.bytes);
    if (source) writePrivateFile(path(imageMime(source) === 'image/png' ? '.source.png' : '.source.jpg'), source);
    await makeThumb(path('.png'), path('.thumb.jpg'));
    // The last one: a picture is listed by this file, and so only when all of it is there.
    writePrivateFile(path(SIDECAR), JSON.stringify(picture));
  } catch (e) {
    removePicture(id);
    throw new Error(saveFailure(path('.png'), e));
  }
  return picture;
}

/** The picture `id`; undefined when its sidecar can't be read or is another's, or when the picture itself is gone. */
export function findPicture(id: string): Picture | undefined {
  const text = readOwnFile(fileOf(id, SIDECAR))?.toString('utf8');
  if (text === undefined || !picturePath(id)) return undefined;
  try {
    const { data } = pictureSchema.safeParse(JSON.parse(text));
    return data?.id === id ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Every picture in the library, the newest first. */
export function listPictures(): Picture[] {
  sweepOnce();
  let names: string[];
  try {
    names = readdirSync(picturesDir());
  } catch {
    return []; // nothing was drawn yet
  }
  return names
    .filter((name) => name.endsWith(SIDECAR))
    .flatMap((name) => findPicture(name.slice(0, -SIDECAR.length)) ?? [])
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

/** A picture's own file, its small copy (or the whole one where there is none), or the picture it was edited from. */
export function readPicture(id: string, which: Part): Buffer | undefined {
  for (const ending of ENDINGS[which]) {
    const bytes = readOwnFile(fileOf(id, ending));
    if (bytes) return bytes;
  }
  return which === 'thumb' ? readPicture(id, 'full') : undefined;
}

/** Where the picture `id` is on the disk, for a program that is to open it; undefined when it isn't there. */
export function picturePath(id: string): string | undefined {
  const path = fileOf(id, '.png');
  return path && lstatSync(path, { throwIfNoEntry: false })?.isFile() ? path : undefined;
}

/** Removes a picture with all its files, and says whether there was one. */
export function removePicture(id: string): boolean {
  if (!ID.test(id)) return false;
  const wasThere = picturePath(id) !== undefined;
  // The sidecar first, so that no half of it is listed.
  for (const ending of [SIDECAR, ...Object.values(ENDINGS).flat()])
    rmSync(join(picturesDir(), `${id}${ending}`), { force: true });
  return wasThere;
}
