import type { PictureJobView, PictureView } from '../../src/engine/protocol/frames';
import { PICTURE_LIMITS } from '../../src/engine/protocol/version';
import { duration } from '../../src/util/duration';
import type { Size } from './annotate';
import { base64Bytes, sniffMime } from './attachment';
import {
  type Connection,
  type ConnectionState,
  type MethodParams,
  type PicturesFrame,
  untilAnswered,
} from './connection';
import { messageTime } from './time';

/*
 * The pictures drawn on this Mac, as the page holds them: the library, what is being drawn, and the words and sizes the
 * Pictures page and a conversation show for them. Only the Mac app has any of it.
 */

export type { PictureJobView, PictureView };

export type PictureShape = PictureView['shape'];
export type PictureQuality = PictureView['quality'];

export const SHAPES: readonly { value: PictureShape; label: string }[] = [
  { value: 'square', label: 'Square' },
  { value: 'portrait', label: 'Portrait' },
  { value: 'landscape', label: 'Landscape' },
];

/** The times are measured (docs/superpowers/specs/2026-12-29-local-pictures-design.md). */
export const QUALITIES: readonly { value: PictureQuality; label: string }[] = [
  { value: 'quick', label: 'Quick, about 1 minute' },
  { value: 'best', label: 'Best, about 6 minutes' },
];

// What is said of a drawing

/** An estimate of the time left. It moves with every step, so it is told in fives of seconds, and from a minute in minutes. */
export function timeLeft(seconds: number): string {
  if (seconds < 55) return `about ${Math.max(5, Math.round(seconds / 5) * 5)} seconds left`;
  const minutes = Math.max(1, Math.round(seconds / 60));
  return `about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} left`;
}

/** What a drawing that hasn't ended is doing. */
export function statusWords({ state, progress }: Pick<PictureJobView, 'state' | 'progress'>): string {
  if (state === 'waiting') return 'Waiting for the one before it';
  switch (progress?.stage) {
    case 'reading':
      return 'Reading your description';
    case 'finishing':
      return 'Finishing';
    case 'drawing': {
      const { step, steps, secondsLeft } = progress;
      if (step === undefined || steps === undefined) return 'Drawing';
      return `Step ${step} of ${steps}${secondsLeft === undefined ? '' : `, ${timeLeft(secondsLeft)}`}`;
    }
    default:
      return 'Starting the image model';
  }
}

/** How much of a picture is drawn, from 0 to 1; undefined while that can't be told, before its first step. */
export function drawnPart({ progress }: Pick<PictureJobView, 'progress'>): number | undefined {
  if (progress?.stage === 'finishing') return 1;
  if (progress?.stage !== 'drawing' || progress.step === undefined || !progress.steps) return undefined;
  return Math.min(1, progress.step / progress.steps);
}

/** What a screen reader was last told of the drawings. */
export interface Said {
  job: string;
  part: 'start' | 'half' | 'end';
  words: string;
}

const endWords = ({ state, error }: PictureJobView): string => {
  if (state === 'done') return 'The picture is drawn.';
  return state === 'failed' ? (error ?? 'The picture could not be drawn.') : 'The drawing is stopped.';
};

/**
 * What to tell a screen reader next: that a picture is being drawn, that half of it is, and how it ended. The steps
 * between are left out, since they would talk over everything else for a minute. The same object comes back while there
 * is nothing new, and nothing is said of drawings that had ended before anyone looked.
 */
export function nextSaid(last: Said | undefined, jobs: readonly PictureJobView[]): Said | undefined {
  const now = jobs.find((job) => job.state === 'drawing');
  const before = last && last.part !== 'end' ? jobs.find((job) => job.id === last.job) : undefined;
  if (!now) {
    if (!before || before.state === 'waiting') return last;
    return { job: before.id, part: 'end', words: endWords(before) };
  }
  const part = (drawnPart(now) ?? 0) >= 0.5 ? 'half' : 'start';
  if (last?.job === now.id && (last.part === part || last.part === 'half')) return last;
  if (part === 'half') return { job: now.id, part, words: 'Half of the picture is drawn.' };
  const isNext = before !== undefined && before.id !== now.id;
  return { job: now.id, part, words: isNext ? `${endWords(before)} Drawing the next one.` : 'Drawing the picture.' };
}

// A picture's words, name and time

/** The words of a picture or a drawing. The engine cuts very long ones, and what is shown must not pass for all of them. */
export const shownWords = ({ prompt, promptCut }: Pick<PictureView, 'prompt' | 'promptCut'>): string =>
  promptCut ? `${prompt}…` : prompt;

const NAME_WORDS = 6;
const NAME_CHARS = 80;
/** What a file name can't hold on a Mac or in a mail, and marks that turn the reading direction round. */
const NOT_IN_A_NAME = /[/\\:*?"<>|\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu;

/** The name Save as… offers: the first words of the description. */
export function pictureFileName(prompt: string): string {
  const words = prompt
    .replace(NOT_IN_A_NAME, ' ')
    .split(/\s+/)
    .filter((word) => /[^\p{P}]/u.test(word));
  // A name that starts with a dot is hidden, and one with a dash reads as an option.
  const name = words
    .slice(0, NAME_WORDS)
    .join(' ')
    .replace(/^[.-]+/, '');
  return `${Array.from(name).slice(0, NAME_CHARS).join('').trim() || 'Picture'}.png`;
}

/** When a picture was drawn, with Today said of today. */
export function madeAt(at: number, now: number, locale?: string): string {
  const { text } = messageTime(at, now, locale) ?? { text: '' };
  return new Date(at).toDateString() === new Date(now).toDateString() ? `Today, ${text}` : text;
}

/** How long a picture took to draw. */
export function tookWords(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : duration(seconds, 'spaced');
}

// Sizes

/** What the image model draws for each shape (src/images/request.ts). */
const SHAPE_SIZES: Record<PictureShape, Size> = {
  square: { width: 1024, height: 1024 },
  portrait: { width: 832, height: 1248 },
  landscape: { width: 1248, height: 832 },
};

/** The base64 characters that hold a PNG's first 24 bytes, which end with its size. */
const PNG_HEAD_CHARS = 32;

/** The size of a PNG in base64, read from its header, so that a box can have it before the picture is decoded. */
export function pngSize(base64: string): Size | undefined {
  const head = base64.slice(0, PNG_HEAD_CHARS);
  if (head.length < PNG_HEAD_CHARS || sniffMime(head) !== 'image/png') return undefined;
  const bytes = new DataView(base64Bytes(head).buffer);
  const size = { width: bytes.getUint32(16), height: bytes.getUint32(20) };
  return size.width && size.height ? size : undefined;
}

/** The proportions a drawing is shown in. An edit has those of the picture it changes, which only its preview tells. */
export function jobSize({ picture, progress, shape }: Pick<PictureJobView, 'picture' | 'progress' | 'shape'>): Size {
  return picture ?? (progress?.preview ? pngSize(progress.preview) : undefined) ?? SHAPE_SIZES[shape];
}

/** Where a picture is on the wall, in CSS pixels. */
export interface Placed extends Size {
  left: number;
  top: number;
}

/** How many columns the wall has at a width: a tile needs room for its two buttons and its menu. */
export function columnsFor(width: number): number {
  if (width < 480) return 1;
  return width < 760 ? 2 : 3;
}

/**
 * Places pictures of any proportions in columns of one width, each where the wall is shortest so far. That keeps the
 * newest at the top, read from left to right, where CSS columns would fill one from top to bottom before the next.
 */
export function wallOf(
  sizes: readonly Size[],
  { width, columns, gap }: { width: number; columns: number; gap: number },
): { tiles: Placed[]; height: number } {
  const column = (width - gap * (columns - 1)) / columns;
  const ends = Array.from({ length: columns }, () => 0);
  const tiles = sizes.map((size) => {
    const at = ends.indexOf(Math.min(...ends));
    const height = Math.round((column * size.height) / size.width);
    const tile = { left: at * (column + gap), top: ends[at], width: column, height };
    ends[at] += height + gap;
    return tile;
  });
  return { tiles, height: Math.max(0, Math.max(...ends) - gap) };
}

// The pictures and the drawings

/** What the engine is asked for a new picture. */
export type DrawParams = MethodParams<'pictures.draw'>;

/** What the store needs of the connection; the tests pass their own. */
export type PicturesLink = Pick<Connection, 'request' | 'requestBinary' | 'onPictures' | 'onState' | 'offers'>;

export interface PicturesState {
  /** The library, newest first; undefined until the engine has said. */
  pictures?: readonly PictureView[];
  /** There are older ones that the list had no room for. */
  more: boolean;
  /** The files that must be there before anything can be drawn, those that are not. */
  missing: readonly string[];
  /** What is drawn, waits, and ended in the last hour, in the engine's order. */
  jobs: readonly PictureJobView[];
  /** Why the list could not be read. */
  error?: string;
  /** The last preview of a picture drawn while this page looked, by the picture's id: it stands there until the picture is read. */
  previews: ReadonlyMap<string, string>;
  /** What was asked for from a drawing, by its id: the same again, or once more after it failed. */
  follows: ReadonlyMap<string, readonly string[]>;
  /** The failed drawings that were put away. */
  dismissed: ReadonlySet<string>;
}

/** The box as it was left, so that another page looked at in between costs none of it. */
export interface PictureBoxState {
  words: string;
  shape: PictureShape;
  quality: PictureQuality;
  source?: PictureSource;
}

/** The picture to edit: one of the library by its id, or one of the owner's own, ready to send. */
export type PictureSource = { id: string } | { name: string; mime: string; data: string };

/** Whether the owner's words fit in one request. What is over is said, never cut off. */
export const wordsOver = (words: string): number => Math.max(0, words.length - PICTURE_LIMITS.promptChars);

/** Whether the page has a place for a drawing: it waits, is drawn, or failed and was neither tried again nor put away. */
export function isShown({ id, state }: PictureJobView, { follows, dismissed }: PicturesState): boolean {
  if (state === 'failed') return !follows.has(id) && !dismissed.has(id);
  return state === 'waiting' || state === 'drawing';
}

const EMPTY: PicturesState = {
  more: false,
  missing: [],
  jobs: [],
  previews: new Map(),
  follows: new Map(),
  dismissed: new Set(),
};

/** A picture's bytes could not be had: it was deleted elsewhere, or its file can't be read. */
export class PictureGone extends Error {
  constructor() {
    super('This picture is no longer in the library.');
  }
}

/** One store for the window: the Pictures page and every drawing in a conversation read the same one. */
export class PicturesStore {
  private state: PicturesState = EMPTY;
  private readonly listeners = new Set<() => void>();
  /** Nobody has read the list since it may have changed. */
  private isStale = true;
  private isLoading = false;
  /** Pictures deleted here, which a list that was on its way may still name. */
  private readonly removed = new Set<string>();
  /** What this window asked for, so that a drawing that failed can be asked for again as it was. */
  private readonly asked = new Map<string, DrawParams>();
  private readonly thumbs = new Map<string, Promise<string>>();
  private readonly thumbUrls = new Map<string, string>();

  /** What the box on the page holds. */
  box: PictureBoxState = { words: '', shape: 'square', quality: 'quick' };

  constructor(private readonly link: PicturesLink) {
    link.onPictures((frame) => this.takeJobs(frame.jobs));
    let isLost = false;
    link.onState((state: ConnectionState) => {
      if (state !== 'ready') isLost = true;
      else if (isLost || this.isStale) this.refresh();
    });
  }

  get = (): PicturesState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    if (this.isStale) this.refresh();
    return () => void this.listeners.delete(fn);
  };

  /** Reads the list again, now or as soon as someone looks at it. The terminal adds to the same library unheard. */
  refresh = (): void => {
    this.isStale = true;
    if (this.isLoading || this.listeners.size === 0 || !this.link.offers('pictures')) return;
    void this.load();
  };

  private async load(): Promise<void> {
    this.isLoading = true;
    this.isStale = false;
    try {
      const { pictures, jobs, missing, more } = await untilAnswered(() => this.link.request('pictures.list', {}));
      const kept = pictures.filter(({ id }) => !this.removed.has(id));
      this.set({ pictures: kept, jobs, missing, more: more === true, error: undefined });
    } catch (e) {
      this.set({ error: (e as Error).message });
    } finally {
      this.isLoading = false;
    }
    if (this.isStale) this.refresh();
  }

  /** Asks for a picture, and gives the id of its drawing. */
  async draw(wanted: DrawParams): Promise<string> {
    const { jobId } = await this.link.request('pictures.draw', wanted);
    this.asked.set(jobId, wanted);
    return jobId;
  }

  /** Draws a picture of the library once more, for the drawing `from` in a conversation if it is asked for there. */
  async again(id: string, from?: string): Promise<void> {
    const { jobId } = await this.link.request('pictures.again', { id });
    if (from !== undefined) this.follow(from, jobId);
  }

  /**
   * Whether a drawing that failed can be asked for as it was. One asked for elsewhere is known by its words alone, which
   * is not enough when they are cut, or when they say how to change a picture.
   */
  canRetry({ id, promptCut, isEdit }: PictureJobView): boolean {
    return this.asked.has(id) || !(promptCut || isEdit);
  }

  async retry(job: PictureJobView): Promise<void> {
    const { id, prompt, shape, quality } = job;
    if (!this.canRetry(job)) return;
    this.follow(id, await this.draw(this.asked.get(id) ?? { prompt, shape, quality }));
    this.asked.delete(id);
  }

  stop = (jobId: string): Promise<unknown> => this.link.request('pictures.stop', { jobId });

  /** Deletes a picture for good. The engine sends no frame for it, so its tile goes with the reply. */
  async remove(id: string): Promise<void> {
    await this.link.request('pictures.remove', { id });
    this.removed.add(id);
    this.set({ pictures: this.state.pictures?.filter((picture) => picture.id !== id) });
    const url = this.thumbUrls.get(id);
    if (url) URL.revokeObjectURL(url);
    this.thumbUrls.delete(id);
    this.thumbs.delete(id);
  }

  /** Puts a drawing that failed off the page. */
  dismiss(jobId: string): void {
    this.set({ dismissed: new Set([...this.state.dismissed, jobId]) });
  }

  /** The address of a picture's small copy, read once for as long as the window lives. */
  thumb(id: string): Promise<string> {
    const known = this.thumbs.get(id);
    if (known) return known;
    const read = this.read(id, 'thumb').then((blob) => {
      const url = URL.createObjectURL(blob);
      this.thumbUrls.set(id, url);
      return url;
    });
    this.thumbs.set(id, read);
    read.catch(() => this.thumbs.delete(id));
    return read;
  }

  /** The small copy's address when it was read before, so that a tile that comes back is drawn with its picture. */
  thumbNow = (id: string): string | undefined => this.thumbUrls.get(id);

  /** A picture as it was drawn, a PNG. */
  full = (id: string): Promise<Blob> => this.read(id, 'full');

  private async read(id: string, which: 'full' | 'thumb'): Promise<Blob> {
    try {
      const { result, bytes } = await untilAnswered(() => this.link.requestBinary('pictures.read', { id, which }));
      return new Blob([bytes], { type: typeof result.mime === 'string' ? result.mime : 'image/png' });
    } catch {
      throw new PictureGone();
    }
  }

  private follow(from: string, jobId: string): void {
    const { follows } = this.state;
    this.set({ follows: new Map(follows).set(from, [...(follows.get(from) ?? []), jobId]) });
  }

  /** Takes the drawings as they are now. One that is done is on the wall at once; the list is read to be sure of the rest. */
  private takeJobs(jobs: PicturesFrame['jobs']): void {
    const before = new Map(this.state.jobs.map((job) => [job.id, job]));
    const done = jobs.filter((job) => job.picture && before.get(job.id)?.state !== 'done');
    const { pictures } = this.state;
    const previews = new Map(this.state.previews);
    const added: PictureView[] = [];
    for (const { id, picture } of done) {
      if (!picture) continue;
      const preview = before.get(id)?.progress?.preview;
      if (preview) previews.set(picture.id, preview);
      if (pictures?.some((p) => p.id === picture.id) || this.removed.has(picture.id)) continue;
      added.push(picture);
    }
    this.set({
      jobs,
      ...(previews.size > this.state.previews.size && { previews }),
      ...(pictures && added.length > 0 && { pictures: [...added, ...pictures] }),
    });
    if (done.length > 0) this.refresh();
  }

  private set(change: Partial<PicturesState>): void {
    this.state = { ...this.state, ...change };
    for (const fn of [...this.listeners]) fn();
  }
}
