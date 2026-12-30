import { statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Session } from '../../agent/session';
import { readSource } from '../../images/draw';
import { drawn } from '../../images/follow';
import { picturePath } from '../../images/library';
import { type Pictures, picturesOf, type Wanted } from '../../images/pictures';
import type { Quality, Shape } from '../../images/request';
import { resolvePath } from '../../pathutil';
import { decide } from '../../settings';
import { mentionsIn } from '../../util/pathwords';
import { surface } from '../../util/surface';
import { withoutPunctuation, writtenPath } from '../mentiontext';
import type { CommandContext, CommandHost } from './host';

const ON_THE_MAC = 'Pictures are drawn in the Quail app or the terminal, on the Mac.';
const NOT_A_MAC = 'Pictures are drawn on a Mac, and this computer is not one.';
const TURNED_OFF =
  'Drawing on this Mac is turned off. Turn on images.local in /settings, start quail again, then type /image again.';
const NO_WORDS = 'Say what to draw: /image a barn owl in flight, at dusk';
const NO_CHANGE = 'Say what to change in the picture: /image @photo.png make it a moonlit night';
const MUST_WAIT = '/image has to wait until quail is done.';
const STOPPED = 'Stopped the drawing, so there is no picture.';
const UNSEEN = 'The chat model hasn’t seen this picture or its description.';

/** What /image is asked for. */
export interface ImageArgs {
  /** The words, which the image model gets exactly as they are here. */
  prompt: string;
  shape: Shape;
  quality: Quality;
  /** The picture to edit, as the path was written. */
  file?: string;
}

const OPTIONS: Record<string, Partial<ImageArgs>> = {
  '--best': { quality: 'best' },
  '--portrait': { shape: 'portrait' },
  '--landscape': { shape: 'landscape' },
  '--square': { shape: 'square' },
};

/**
 * Reads what was typed after /image. Only options before the first word are options, and `--` ends them; the rest is
 * what to draw. The first `@path` in it that `isPicture` says is there is the picture to edit, and is cut out.
 */
export function parseImageArgs(args: string, isPicture: (path: string) => boolean): ImageArgs {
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
  return { ...asked, ...withoutPicture(rest, isPicture) };
}

/** `words` without the first mention of a picture, and the path it names. */
function withoutPicture(words: string, isPicture: (path: string) => boolean): Pick<ImageArgs, 'prompt' | 'file'> {
  // Also one on a line that starts with `>`: these are the owner's words, and nothing in them is quoted.
  for (const { start, raw } of mentionsIn(words, { quoted: true })) {
    const quoted = /^"([^"\n]+)"/.exec(words.slice(start + 1));
    const file = quoted ? quoted[1] : writtenPath(raw);
    if (!isPicture(file)) continue;
    const after = words.slice(start + 1 + (quoted ? quoted[0] : withoutPunctuation(raw)).length);
    // The space before it goes too, unless that would join two words.
    const before = words.slice(0, start);
    const isApart = /^$|^[\s,.;:!?)]/.test(after);
    return { file, prompt: ((isApart ? before.replace(/[ \t]$/, '') : before) + after).trim() };
  }
  return { prompt: words };
}

/** The kinds of picture macOS reads. Only the name is looked at here; readySource goes by what is in the file. */
const PICTURE_NAME = /\.(png|jpe?g|gif|webp|bmp|heic|heif|tiff?|avif)$/i;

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

/**
 * /image: draws the owner's own words (src/images). They go to the image model as typed and nowhere else: not to the
 * chat model, nor into the conversation, its title or what quail says about the drawing.
 */
export async function cmdImage({ host, args }: CommandContext): Promise<void> {
  const refused = whyNotHere(host);
  if (refused) return host.notice(refused, 'warn');
  const session = host.session();
  const { cwd } = session;
  const { file, ...asked } = parseImageArgs(args, (path) => isPictureIn(cwd, path));
  if (!asked.prompt) return host.notice(file ? NO_CHANGE : NO_WORDS, 'warn');
  if (file && isDenied(session, file))
    return host.notice(`${file} can’t be used: a deny rule in your permissions covers it.`, 'warn');
  // Where the front end draws it, the conversation is not held and can be at work.
  if (!host.showDrawing && host.busy()) return host.notice(MUST_WAIT, 'warn');
  const wanted = async (): Promise<Wanted> =>
    file ? { ...asked, source: await readSource(resolvePath(cwd, file), file) } : asked;
  const pictures = picturesOf(session.config);
  try {
    if (host.showDrawing) host.showDrawing(pictures.draw(await wanted()).job.id);
    else await drawAndWait(host, pictures, wanted);
  } catch (e) {
    host.notice(e instanceof Error ? e.message : String(e), 'error');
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
    if (!(e instanceof Error) || e.name !== 'AbortError') throw e;
    host.notice(STOPPED, 'info');
  }
}
