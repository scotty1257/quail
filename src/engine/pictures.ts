import type { Config } from '../config';
import { NOT_A_PICTURE, type Progress } from '../images/draw';
import { findPicture, listPictures, readPicture, removePicture } from '../images/library';
import { type Asked, type Job, type Pictures, picturesOf } from '../images/pictures';
import { drawsHere, missingParts } from '../images/server';
import { wholeCharacters } from '../interaction/text';
import { picturesDir } from '../paths';
import { imageMime } from '../tools/toolimages';
import { atMostEvery } from '../util/atmostevery';
import { tildify } from '../util/format';
import type { ErrorCode } from './protocol/errors';
import type { PictureJobView, PicturesFrame, PicturesRequest } from './protocol/frames';
import type { MethodResult, RequestOutcome } from './protocol/results';
import { MAX_FRAME_BYTES, PICTURE_LIMITS, REPLY_OVERHEAD_BYTES } from './protocol/version';

/**
 * The pictures' methods and their frame, over the one line of pictures this process has and the library. Both are for
 * who is at the Mac: the hub lets no other client's request come this far (SessionHub.servePictures) and gives the
 * frame to nobody else.
 */

/** What this needs of the line. generate_image and /image put theirs in the same one. */
export type PictureLine = Pick<Pictures, 'draw' | 'again' | 'stop' | 'jobs' | 'watch' | 'close'>;

interface PicturesParts {
  config: Config;
  /** Default the line of this process (picturesOf); the tests pass their own. */
  pictures?: PictureLine;
  /** Whether a window of the app is there to hear the frame. */
  isHeard(): boolean;
  tell(frame: PicturesFrame): void;
}

/** How often the pages are told how far a drawing is, at most. */
export const PICTURE_FRAME_EVERY_MS = 500;

const OFF = 'Pictures are not drawn here now. Turn on Draw pictures on this Mac in Settings.';
const GONE = 'That picture is no longer in the library.';

const ok = (result: Record<string, unknown>): RequestOutcome => ({ ok: true, result });
const refused = (code: ErrorCode, message: string): RequestOutcome => ({ ok: false, error: { code, message } });

type DrawParams = Extract<PicturesRequest, { method: 'pictures.draw' }>['params'];
type ReadParams = Extract<PicturesRequest, { method: 'pictures.read' }>['params'];

/** Puts a picture in the line with `put`. What the line says of one it doesn't take is for the owner to read. */
function putInLine(put: () => Asked): RequestOutcome {
  try {
    return ok({ jobId: put().job.id } satisfies MethodResult<'pictures.draw' | 'pictures.again'>);
  } catch (e) {
    return refused('invalid', e instanceof Error ? e.message : String(e));
  }
}

export class PicturesService {
  private readonly line: PictureLine;
  private readonly frames;
  private readonly unwatch: () => void;

  constructor(private readonly parts: PicturesParts) {
    this.line = parts.pictures ?? picturesOf(parts.config);
    this.frames = atMostEvery(PICTURE_FRAME_EVERY_MS, () => this.sendFrame());
    // A job that ended is listed for an hour, so the frame after its last change always has its end.
    this.unwatch = this.line.watch(this.frames.ask);
  }

  /** Whether pictures are drawn here, by the settings as they are now. */
  isOffered(): boolean {
    return drawsHere(this.parts.config);
  }

  /** Serves one request of the owner's. It never throws: a failure is a sentence. */
  serve(frame: Exclude<PicturesRequest, { method: 'pictures.read' }>): RequestOutcome {
    try {
      return this.answerTo(frame);
    } catch (e) {
      return refused('unavailable', `Quail couldn't do that: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The bytes of a picture of the library, or undefined when it isn't there. */
  read({ id, which }: ReadParams): Buffer | undefined {
    return readPicture(id, which);
  }

  /** Stops every drawing, ends the image server, and tells nobody anything any more. */
  close(): void {
    this.unwatch();
    this.frames.end();
    this.line.close();
  }

  private answerTo(frame: Exclude<PicturesRequest, { method: 'pictures.read' }>): RequestOutcome {
    const draws = frame.method === 'pictures.draw' || frame.method === 'pictures.again';
    // The rest works with pictures turned off too: what is drawn can be stopped, and what was drawn is the owner's.
    if (draws && !this.isOffered()) return refused('unavailable', OFF);
    switch (frame.method) {
      case 'pictures.list':
        return ok(this.list());
      case 'pictures.draw':
        return this.draw(frame.params);
      case 'pictures.again': {
        const { id } = frame.params;
        return findPicture(id) ? putInLine(() => this.line.again(id)) : refused('notFound', GONE);
      }
      case 'pictures.stop':
        return ok({ stopped: this.line.stop(frame.params.jobId) } satisfies MethodResult<'pictures.stop'>);
      case 'pictures.remove':
        return ok({ removed: removePicture(frame.params.id) } satisfies MethodResult<'pictures.remove'>);
    }
  }

  private draw({ from, ...wanted }: DrawParams): RequestOutcome {
    if (!from) return putInLine(() => this.line.draw(wanted));
    if ('picture' in from) {
      const source = readPicture(from.picture, 'full');
      if (!source) return refused('notFound', GONE);
      return putInLine(() => this.line.draw({ ...wanted, source, from: from.picture }));
    }
    const source = Buffer.from(from.image, 'base64');
    if (!imageMime(source)) return refused('invalid', NOT_A_PICTURE);
    return putInLine(() => this.line.draw({ ...wanted, source }));
  }

  private list(): MethodResult<'pictures.list'> {
    const missing = missingParts(this.parts.config.images);
    const rest = { jobs: this.jobs(), missing, folder: tildify(picturesDir()) };
    const all = listPictures();
    const pictures = thoseThatFit(all, withShortPrompt, MOST_BYTES - bytesOf(rest));
    return { pictures, ...rest, ...(pictures.length < all.length && { more: true }) };
  }

  /** The jobs as a page gets them, in the order of the line: the oldest that ended are the first to have no room. */
  private jobs(): PictureJobView[] {
    return thoseThatFit(this.line.jobs(), jobView, JOBS_BYTES);
  }

  private sendFrame(): void {
    if (this.parts.isHeard()) this.parts.tell({ kind: 'pictures', jobs: this.jobs() });
  }
}

// What one frame has room for

const MOST_BYTES = MAX_FRAME_BYTES - REPLY_OVERHEAD_BYTES;
/** What the jobs may take of it, so that a list with many long ones still has pictures. */
const JOBS_BYTES = MOST_BYTES / 2;
/** The most characters of a preview. It is some kilobytes, but another program makes it. */
const MOST_PREVIEW_CHARS = 256 * 1024;

/** With the comma behind it. */
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value)) + 1;

/** The views of `rows` from the first on, as many as `room` bytes hold. */
function thoseThatFit<Row, View>(rows: readonly Row[], viewOf: (row: Row) => View, room: number): View[] {
  const views: View[] = [];
  let left = room;
  for (const row of rows) {
    const view = viewOf(row);
    left -= bytesOf(view);
    if (left < 0) break;
    views.push(view);
  }
  return views;
}

/** The words of a tool or a command in the terminal can be longer than a frame. Such a picture is still listed. */
function withShortPrompt<T extends { prompt: string }>(one: T): T & { promptCut?: true } {
  if (one.prompt.length <= PICTURE_LIMITS.promptChars) return one;
  return { ...one, prompt: wholeCharacters(one.prompt, PICTURE_LIMITS.promptChars), promptCut: true };
}

function withSmallPreview({ preview, ...progress }: Progress): Progress {
  const isSmall = preview !== undefined && preview.length <= MOST_PREVIEW_CHARS;
  return isSmall ? { ...progress, preview } : progress;
}

/** The line has progress, and so a preview, only for the one that is drawn. */
const jobView = ({ progress, picture, ...job }: Job): PictureJobView => ({
  ...withShortPrompt(job),
  ...(progress && { progress: withSmallPreview(progress) }),
  ...(picture && { picture: withShortPrompt(picture) }),
});
