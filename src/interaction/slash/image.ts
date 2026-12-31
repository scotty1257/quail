import { statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Session } from '../../agent/session';
import { NOT_A_PICTURE, readSource } from '../../images/draw';
import { drawn } from '../../images/follow';
import { picturePath } from '../../images/library';
import { type Pictures, picturesOf, type Wanted } from '../../images/pictures';
import type { Megapixels, Quality, Shape } from '../../images/request';
import { resolvePath } from '../../pathutil';
import { decide } from '../../settings';
import { imageMime, MAX_TOOL_IMAGE_BYTES } from '../../tools/toolimages';
import { pathsIn } from '../../util/pathwords';
import { surface } from '../../util/surface';
import { nameInOneLine } from '../../util/text';
import { unescaped } from '../mentiontext';
import { type CommandContext, type CommandHost, refuse } from './host';

const ON_THE_MAC = 'Pictures are drawn in the Quail app or the terminal, on the Mac.';
const NOT_A_MAC = 'Pictures are drawn on a Mac, and this computer is not one.';
const TURNED_OFF =
  'Drawing on this Mac is turned off. Turn on images.local in /settings, start quail again, then type /image again.';
const NO_WORDS = 'Say what to draw: /image a barn owl in flight, at dusk';
const NO_CHANGE = 'Say what to change in the picture: /image @photo.png make it a moonlit night';
const NO_CHANGE_ATTACHED = 'Say what to change in the picture: /image make it a moonlit night';
const FIRST_OF_THEM = '/image takes one picture, so it changes the first one attached.';
const ONE_OF_THEM = '/image takes one picture: the attached one, or the one after the @. Take one of them away.';
const MUST_WAIT = '/image has to wait until quail is done.';
const STOPPED = 'Stopped the drawing, so there is no picture.';
const UNSEEN = 'The chat model hasn’t seen this picture or its description.';

/** What /image is asked for. */
export interface ImageArgs {
  /** The words, which the image model gets exactly as they are here. */
  prompt: string;
  shape: Shape;
  quality: Quality;
  /** Left out, it is 1. */
  megapixels?: Megapixels;
  /** The picture to edit, as the path was written. */
  file?: string;
}

const OPTIONS: Record<string, Partial<ImageArgs>> = {
  '--quick': { quality: 'quick' },
  '--best': { quality: 'best' },
  '--max': { quality: 'max' },
  '--1mp': { megapixels: 1 },
  '--2mp': { megapixels: 2 },
  '--4mp': { megapixels: 4 },
  '--portrait': { shape: 'portrait' },
  '--landscape': { shape: 'landscape' },
  '--square': { shape: 'square' },
};

/** Says whether a path names a picture that is there. */
type IsPicture = (path: string) => boolean;

/** The kinds of picture macOS reads. Only the name is looked at here; readySource goes by what is in the file. */
const KIND = 'png|jpe?g|gif|webp|bmp|heic|heif|tiff?|avif';
const PICTURE_NAME = new RegExp(`\\.(${KIND})$`, 'i');
/** Where the name of a picture can end in what was written: not in `a.png.bak`, `a.png/b` or `a.png\ b.png`. */
const NAME_END = new RegExp(`\\.(?:${KIND})(?![\\p{L}\\p{N}\\\\]|[-._/][\\p{L}\\p{N}])`, 'giu');

/**
 * Reads what was typed after /image. Only options before the first word are options, and `--` ends them; the rest is
 * what to draw. The first `@path` in it that `isPicture` says is there is the picture to edit, and is cut out. With
 * `barePaths`, for a terminal, so is a whole path without the `@`, which is how one gets a file that was dropped into it
 * or a picture pasted with ctrl+v. `missing` is an `@name` that can only mean a picture, and there is none.
 */
export function parseImageArgs(
  args: string,
  isPicture: IsPicture,
  { barePaths = false } = {},
): ImageArgs & { missing?: string } {
  const asked: ImageArgs = { prompt: '', shape: 'square', quality: 'quick' };
  let rest = args.trim();
  for (;;) {
    const word = /^\S*/.exec(rest)?.[0] ?? '';
    const option = Object.hasOwn(OPTIONS, word) ? OPTIONS[word] : undefined;
    if (!option && word !== '--') break;
    Object.assign(asked, option);
    rest = rest.slice(word.length).trimStart();
    if (!option) break;
  }
  const named = mentionedPictures(rest, isPicture);
  const missing = named.find((picture) => !picture.isThere)?.file;
  if (missing !== undefined) return { ...asked, prompt: rest, missing };
  const picture = named[0] ?? (barePaths ? droppedPicture(rest, isPicture) : undefined);
  return picture ? { ...asked, file: picture.file, prompt: without(rest, picture) } : { ...asked, prompt: rest };
}

/** A picture named in the words, and where. */
interface Named {
  start: number;
  end: number;
  file: string;
}

/**
 * The path of a picture that `raw` starts with, and how much of it that is: `photo.png's` names photo.png. The longest
 * that is there, else the shortest that could be one; undefined when nothing in it looks like a picture's name.
 */
function nameIn(raw: string, isPicture: IsPicture): { file: string; length: number; isThere: boolean } | undefined {
  const names = [...raw.matchAll(NAME_END)].map(({ index, 0: end }) => {
    const length = index + end.length;
    return { file: unescaped(raw.slice(0, length)), length };
  });
  const there = names.findLast(({ file }) => isPicture(file));
  if (there) return { ...there, isThere: true };
  return names[0] && { ...names[0], isThere: false };
}

/** Where an `@` starts a word: after any white space, also one that wouldn't end a path, or after a bracket or quote. */
const MENTION = /(?<![^\s([{"'“‘«])@(?:"([^"\n]+)"|((?:\\[^\r\n]|[^\s\\]|[^\S \t\r\n\f\v])+))/gu;

/**
 * Each `@name` of a picture in the words. Also one on a line that starts with `>`: these are the owner's words, and
 * nothing in them is quoted.
 */
function mentionedPictures(words: string, isPicture: IsPicture): (Named & { isThere: boolean })[] {
  return [...words.matchAll(MENTION)].flatMap(({ index: start, 0: { length }, 1: quoted, 2: raw = '' }) => {
    if (quoted !== undefined)
      return PICTURE_NAME.test(quoted)
        ? [{ start, end: start + length, file: quoted, isThere: isPicture(quoted) }]
        : [];
    const name = nameIn(raw, isPicture);
    return name ? [{ start, end: start + 1 + name.length, file: name.file, isThere: name.isThere }] : [];
  });
}

/** The first whole path of a picture that is there. A name alone (`a sign that says logo.png`) is one of the words. */
function droppedPicture(words: string, isPicture: IsPicture): Named | undefined {
  for (const { start, end, raw } of pathsIn(words, { quoted: true })) {
    if (!/^~?\//.test(raw)) continue;
    const isQuoted = end - start > raw.length;
    if (isQuoted && isPicture(raw)) return { start, end, file: raw };
    const name = isQuoted ? undefined : nameIn(raw, isPicture);
    if (name?.isThere) return { start, end: start + name.length, file: name.file };
  }
  return undefined;
}

/**
 * `words` with the name of the picture cut out. The space before it goes too, unless that would join two words, and so
 * does a comma that is left at the start. Nothing else is changed.
 */
function without(words: string, { start, end }: Named): string {
  const before = words.slice(0, start);
  const after = words.slice(end);
  if (!before.trim()) return after.replace(/^\s*,/, '').trim();
  const isApart = /^$|^[\s,.;:!?)]/.test(after);
  return ((isApart ? before.replace(/[^\S\r\n]$/, '') : before) + after).trim();
}

/** Whether there is nothing to go by in the words that are left beside a picture. */
const saysNothing = (prompt: string) => /^[\p{P}\s]*$/u.test(prompt);

/** Whether `path` names a picture that is there. One that quail may not look at is there: reading it says why not. */
function isPictureIn(cwd: string, path: string): boolean {
  if (!PICTURE_NAME.test(path)) return false;
  try {
    return statSync(resolvePath(cwd, path)).isFile();
  } catch (e) {
    return ['EACCES', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '');
  }
}

/** Why nothing can be drawn for who typed this; undefined when it can. */
function whyNotHere(host: CommandHost): string | undefined {
  if (surface() === 'web' || !host.atThisMachine) return ON_THE_MAC;
  if (process.platform !== 'darwin') return NOT_A_MAC;
  return host.session().config.images.local ? undefined : TURNED_OFF;
}

/** Whether a deny rule keeps quail from reading `file`. The owner named it, so nothing else about it is asked. */
function isDenied(session: Session, file: string): boolean {
  session.retrySettings(); // a settings file that had a mistake may have its rules back
  const { cwd, settings } = session;
  return decide(settings.rules, 'read_file', { path: resolvePath(cwd, file) }, cwd) === 'deny';
}

/** Why nothing is drawn for what was typed; undefined when it can be. */
function whyNotThis(host: CommandHost, { prompt, file, missing }: ReturnType<typeof parseImageArgs>) {
  if (missing !== undefined)
    return `There is no picture at ${nameInOneLine(missing)}. Check the name, or leave out the @.`;
  const isAttached = !!host.images?.length;
  if (file && isAttached) return ONE_OF_THEM;
  if (!file && !isAttached && !prompt) return NO_WORDS;
  if ((file || isAttached) && saysNothing(prompt)) return isAttached ? NO_CHANGE_ATTACHED : NO_CHANGE;
  if (file && isDenied(host.session(), file))
    return `${nameInOneLine(file)} can’t be used: a deny rule in your permissions covers it.`;
  // Where the front end draws it, the conversation is not held and can be at work.
  return !host.showDrawing && host.busy() ? MUST_WAIT : undefined;
}

/** A picture that came with the line, by what its bytes are. Throws a sentence when it can't be used. */
function attachedSource(image: string): Buffer {
  const bytes = Buffer.from(image, 'base64');
  if (bytes.length > MAX_TOOL_IMAGE_BYTES)
    throw new Error('The attached picture is over 20 MB, more than quail can edit.');
  if (!imageMime(bytes)) throw new Error(NOT_A_PICTURE);
  return bytes;
}

/**
 * /image: draws the owner's own words (src/images). They go to the image model as typed and nowhere else: not to the
 * chat model, nor into the conversation, its title or what quail says about the drawing.
 */
export async function cmdImage({ host, args }: CommandContext): Promise<void> {
  const notHere = whyNotHere(host);
  if (notHere) return refuse(host, notHere);
  const session = host.session();
  const { cwd } = session;
  const parsed = parseImageArgs(args, (path) => isPictureIn(cwd, path), { barePaths: host.barePaths });
  const refused = whyNotThis(host, parsed);
  if (refused) return refuse(host, refused);
  const { prompt, shape, quality, megapixels, file } = parsed;
  const [attached, ...others] = host.images ?? [];
  const wanted = async (): Promise<Wanted> => {
    const source = file ? await readSource(resolvePath(cwd, file), file) : attached && attachedSource(attached);
    return { prompt, shape, quality, ...(megapixels && { megapixels }), ...(source && { source }) };
  };
  if (others.length) host.notice(FIRST_OF_THEM, 'info');
  const pictures = picturesOf(session.config);
  if (host.showDrawing) await drawAndShow(host, pictures, wanted);
  else await drawAndWait(host, pictures, wanted);
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Puts the picture in the line, and has the front end show it. One that isn't taken was never begun: that is refused. */
async function drawAndShow(host: CommandHost, pictures: Pictures, wanted: () => Promise<Wanted>): Promise<void> {
  try {
    host.showDrawing?.(pictures.draw(await wanted()).job.id);
  } catch (e) {
    refuse(host, messageOf(e), 'error');
  }
}

/** Holds the front end until the picture is there, and says where it is. */
async function drawAndWait(host: CommandHost, pictures: Pictures, wanted: () => Promise<Wanted>): Promise<void> {
  try {
    const { id } = await host.working('drawing', async (signal, tell) =>
      drawn(pictures, await wanted(), { signal, progress: tell }),
    );
    const path = picturePath(id);
    // An address and no name for it: a terminal opens one that it can see.
    if (path) host.say(`The picture is ready: <${pathToFileURL(path).href}>\n\n${UNSEEN}`);
    else host.notice('The picture was deleted as soon as it was drawn.', 'warn');
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') host.notice(STOPPED, 'info');
    else host.notice(messageOf(e), 'error');
  }
}
