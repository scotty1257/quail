import { readFile, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { imageMime, imageMimeOf, MAX_TOOL_IMAGE_BYTES } from '../tools/toolimages';
import { convertPictureAsync } from '../util/convertpicture';
import { photoTurn } from '../util/exif';
import { isWholePicture } from '../util/wholepicture';
import { plainReason } from './quotes';
import { type Ask, type Build, buildFor, pictureSize, requestBody, type Size, sizeFor } from './request';
import { type ImageServer, stopped } from './server';
import { FREE_MEMORY, Refusal } from './serverprocess';

/** One drawing from its first step to its picture. */

export interface Progress {
  /** starting: the server starts. reading: the model loads and reads the words. finishing: the picture is put together. */
  stage: 'starting' | 'reading' | 'drawing' | 'finishing';
  /** The steps that are done, and how many there are. */
  step?: number;
  steps?: number;
  /** An estimate, from the second step on. */
  secondsLeft?: number;
  /** The picture as far as it is, a small PNG in base64. */
  preview?: string;
}

export interface Drawn {
  bytes: Buffer;
  size: Size;
  /** How long it took, with the start of the server. */
  ms: number;
}

/** The fields quail reads of a job. They are another program's, so each is checked where it is used. */
interface JobView {
  status?: unknown;
  progress?: { stage?: unknown; completed?: unknown; total?: unknown; elapsed_ms?: unknown };
  preview?: { b64_json?: unknown } | null;
  result?: { images?: { b64_json?: unknown }[] } | null;
  error?: { message?: unknown } | null;
}

/** How long a server gets to stop a drawing by itself. It took 9 s by hand, and to start another takes 1 s. */
const CANCEL_MS = 1000;

const numberIn = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** The base64 of a preview, if it is the PNG that was asked for. */
function previewIn({ preview }: JobView): string | undefined {
  const base64 = preview?.b64_json;
  return typeof base64 === 'string' && imageMimeOf(base64) === 'image/png' ? base64 : undefined;
}

/**
 * Tells how far a job is from what the server says of it. It keeps when each step was done, by the job's own clock, for
 * the time that is left: the first step also loads the model, so only those after it count.
 */
function progressReader(): (job: JobView) => Progress {
  let first: { step: number; at: number } | undefined;
  let last: { step: number; at: number } | undefined;

  const secondsLeft = (steps: number, now: number): number | undefined => {
    if (!first || !last || last.step === first.step) return undefined;
    const perStep = (last.at - first.at) / (last.step - first.step);
    // To put the picture together takes about as long as one more step.
    const left = perStep * (steps - last.step + 1) - (now - last.at);
    return Math.max(1, Math.round(left / 1000));
  };

  return (job) => {
    const preview = previewIn(job);
    const picture = preview && { preview };
    // The other stages (preparing, loading, tiling and more) can come before the steps and after them.
    if (job.progress?.stage !== 'sampling') return { stage: last ? 'finishing' : 'reading', ...picture };
    const step = numberIn(job.progress.completed) ?? 0;
    const steps = numberIn(job.progress.total);
    const now = numberIn(job.progress.elapsed_ms) ?? 0;
    if (step > (last?.step ?? 0)) {
      last = { step, at: now };
      first ??= last;
    }
    const left = steps === undefined ? undefined : secondsLeft(steps, now);
    return {
      stage: 'drawing',
      step,
      ...(steps !== undefined && { steps }),
      ...(left !== undefined && { secondsLeft: left }),
      ...picture,
    };
  };
}

/** The picture of a job that is done. */
function pictureIn(job: JobView): Buffer {
  const base64 = job.result?.images?.[0]?.b64_json;
  if (typeof base64 !== 'string') throw new Error('The picture server gave no picture. Try again.');
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > MAX_TOOL_IMAGE_BYTES) throw new Error('The picture is over 20 MB, more than quail keeps.');
  if (imageMime(bytes) !== 'image/png') throw new Error('The picture server gave no picture. Try again.');
  return bytes;
}

/** Why a job ended without a picture. The server's own words may quote the prompt, and are left out when they do. */
function failure(job: JobView, prompt: string): Error {
  if (job.status === 'cancelled') return new Error('The picture server stopped the drawing. Try again.');
  const message = job.error?.message;
  const reason = typeof message === 'string' ? plainReason(message, prompt) : undefined;
  return new Error(`The picture could not be drawn${reason ? `: ${reason}` : ''}. ${FREE_MEMORY}`);
}

const hasEnded = ({ status }: JobView) => typeof status === 'string' && /^(completed|failed|cancelled)$/.test(status);

const jobPath = (id: string) => `/sdcpp/v1/jobs/${encodeURIComponent(id)}`;

/** Ends job `id`: the server is asked to, and is killed when it still draws a moment later. */
async function endJob(server: ImageServer, id: string): Promise<void> {
  const limit = AbortSignal.timeout(CANCEL_MS);
  try {
    await server.request('POST', `${jobPath(id)}/cancel`, undefined, limit);
    while (!hasEnded((await server.request('GET', jobPath(id), undefined, limit)) as JobView))
      await delay(Math.min(server.pollMs, 100), undefined, { signal: limit });
  } catch {
    server.stop();
  }
}

/** Has the server take the drawing, and gives the id of its job. */
async function submit(
  server: ImageServer,
  body: Record<string, unknown>,
  signal: AbortSignal,
  build: Build,
): Promise<string> {
  try {
    const { id } = (await server.request('POST', '/sdcpp/v1/img_gen', body, signal, build)) as { id?: unknown };
    if (typeof id === 'string' && id) return id;
    throw new Error('The picture server did not take the drawing. Try again.');
  } catch (e) {
    // It may have taken the job without quail knowing which: nobody could stop that one.
    if (!(e instanceof Refusal)) server.stop();
    throw e;
  }
}

/** How often in a row a look at a job may fail before the drawing is given up: it may be minutes of work. */
const MAX_FAILED_LOOKS = 3;

/** How job `id` is now. A look that fails is tried again as long as the server runs. */
async function look(server: ImageServer, id: string, signal: AbortSignal): Promise<JobView> {
  for (let failed = 0; ; failed++) {
    try {
      const job = (await server.request('GET', jobPath(id), undefined, signal)) as JobView | null;
      if (typeof job?.status === 'string') return job;
      throw new Error("The picture server gave an answer quail can't read. Try again.");
    } catch (e) {
      if (signal.aborted || !server.isRunning || failed === MAX_FAILED_LOOKS) throw e;
    }
    await delay(server.pollMs, undefined, { signal });
  }
}

/** Follows job `id` to its end, and gives how it ended. */
async function follow(
  server: ImageServer,
  id: string,
  { signal, onProgress }: { signal: AbortSignal; onProgress(p: Progress): void },
): Promise<JobView> {
  const progressOf = progressReader();
  for (;;) {
    const job = await look(server, id, signal);
    if (hasEnded(job)) return job;
    onProgress(progressOf(job));
    await delay(server.pollMs, undefined, { signal });
  }
}

/**
 * Draws one picture. Rejects with an AbortError within about a second once `signal` stops it, and otherwise with a
 * sentence that says what to do, which never holds the prompt.
 */
export async function drawPicture(
  server: ImageServer,
  ask: Ask,
  o: { signal: AbortSignal; onProgress(p: Progress): void },
): Promise<Drawn> {
  if (o.signal.aborted) throw stopped();
  const start = performance.now();
  o.onProgress({ stage: 'starting' });
  const size = sizeFor(ask.shape, ask.source && pictureSize(ask.source), ask.megapixels);
  const id = await submit(server, requestBody(ask, size), o.signal, buildFor(ask.quality));
  let job: JobView;
  try {
    job = await follow(server, id, o);
  } catch (e) {
    // Nobody waits for the job any more, and the next one would have to.
    await endJob(server, id);
    throw o.signal.aborted ? stopped() : e;
  }
  if (job.status !== 'completed') throw failure(job, ask.prompt);
  const bytes = pictureIn(job);
  o.onProgress({ stage: 'finishing' });
  return { bytes, size: pictureSize(bytes) ?? size, ms: Math.round(performance.now() - start) };
}

/**
 * The file at `path` as a picture to edit, `shown` in what is said of it. Throws a sentence when it can't be used; what
 * kind of file it is shows when it is made ready (readySource).
 */
export async function readSource(path: string, shown: string): Promise<Buffer> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`Image not found: ${shown}.`);
  if (info.size > MAX_TOOL_IMAGE_BYTES) throw new Error(`${shown} is over 20 MB, more than quail can edit.`);
  return readFile(path);
}

/** Whether the model can take a picture as it is: a PNG or JPEG that is all there and stands upright. */
const isReady = (bytes: Buffer) => pictureSize(bytes) !== undefined && photoTurn(bytes) === 1 && isWholePicture(bytes);

export const NOT_A_PICTURE = 'That file is not a picture quail can read.';

/**
 * A picture to edit as the model has to get it: an upright PNG or JPEG. A phone's photo is often a HEIC, or a JPEG whose
 * points lie on their side, and the image server reads neither as it is meant. Throws a sentence when it can't be made.
 */
export async function readySource(bytes: Buffer, signal: AbortSignal): Promise<Buffer> {
  if (isReady(bytes)) return bytes;
  // macOS makes a whole picture of half a file, and fills in the rest.
  const made = isWholePicture(bytes) ? await convertPictureAsync(bytes, signal) : undefined;
  if (!made || !isReady(made)) throw new Error(NOT_A_PICTURE);
  return made;
}
