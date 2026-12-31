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
  RequestError,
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
export type PictureMegapixels = NonNullable<PictureView['megapixels']>;

export const SHAPES: readonly { value: PictureShape; label: string }[] = [
  { value: 'square', label: 'Square' },
  { value: 'portrait', label: 'Portrait' },
  { value: 'landscape', label: 'Landscape' },
];

export const QUALITIES: readonly { value: PictureQuality; label: string }[] = [
  { value: 'quick', label: 'Quick' },
  { value: 'best', label: 'Best' },
  { value: 'max', label: 'Max' },
];

export const MEGAPIXELS: readonly { value: PictureMegapixels; label: string }[] = [
  { value: 1, label: '1 MP' },
  { value: 2, label: '2 MP' },
  { value: 4, label: '4 MP' },
];

/**
 * Minutes on the author's Mac. Quick at 1 and 4 and Best at 1 are measured, and the rest is worked out from the time
 * of a step at that size. Max was never timed: it has the steps of Best on a build twice as large.
 */
const MINUTES: Record<Exclude<PictureQuality, 'max'>, Record<PictureMegapixels, number>> = {
  quick: { 1: 1, 2: 2, 4: 8 },
  best: { 1: 6, 2: 17, 4: 60 },
};

/** How long a drawing takes, for who chooses. */
export function drawingTime(quality: PictureQuality, megapixels: PictureMegapixels): string {
  const minutes = MINUTES[quality === 'max' ? 'best' : quality][megapixels];
  const time = minutes === 60 ? '1 hour' : `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  return quality === 'max' ? `${time} or more` : `About ${time}`;
}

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
  /** Where they are kept, as the owner would write it. */
  folder?: string;
  /** What is drawn, waits, and ended in the last hour, in the engine's order. */
  jobs: readonly PictureJobView[];
  /**
   * How each drawing ended that this window has seen, by its id. The engine lists one for an hour and forgets it when
   * it starts again; a conversation shows it for as long as the window is open.
   */
  ended: ReadonlyMap<string, PictureJobView>;
  /** Pictures deleted here, which a list that was on its way may still name. */
  removed: ReadonlySet<string>;
  /** Why the list could not be read. */
  error?: string;
  /**
   * The last preview of the pictures that were drawn last, by the picture's id: it stands there until the picture is
   * read. Earlier ones are let go of.
   */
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
  /** Left out, it is 1. */
  megapixels?: PictureMegapixels;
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

/** A drawing of a conversation: as the engine has it, or how it ended; undefined for one that nobody knows any more. */
export const jobOf = ({ jobs, ended }: PicturesState, id: string): PictureJobView | undefined =>
  jobs.find((job) => job.id === id) ?? ended.get(id);

/** Whether anything can be drawn: the engine has said what it has, and no file is missing. */
export const canDrawNow = ({ pictures, missing }: PicturesState): boolean =>
  pictures !== undefined && missing.length === 0;

/** Whether a picture is known to be deleted. A list with no room for the older ones can't tell of one it lacks. */
export function isDeleted(id: string, { pictures, more, removed }: PicturesState): boolean {
  return removed.has(id) || (pictures !== undefined && !more && !pictures.some((picture) => picture.id === id));
}

/** The drawings `ids` with all that were asked for from them (PicturesState.follows). */
export function withFollows(ids: readonly string[], follows: PicturesState['follows']): string[] {
  return ids.flatMap((id) => [id, ...withFollows(follows.get(id) ?? [], follows)]);
}

const hasEnded = ({ state }: PictureJobView): boolean => state !== 'waiting' && state !== 'drawing';

/** A drawing that ended needs no progress, and its preview is some kilobytes. */
function withoutProgress({ progress: _, ...job }: PictureJobView): PictureJobView {
  return job;
}

/** A drawing with the preview it had, when its progress comes without one, as `finishing` does. */
function withLastPreview(job: PictureJobView, before: PictureJobView | undefined): PictureJobView {
  const preview = before?.progress?.preview;
  if (!job.progress || job.progress.preview || !preview) return job;
  return { ...job, progress: { ...job.progress, preview } };
}

const EMPTY: PicturesState = {
  more: false,
  missing: [],
  jobs: [],
  ended: new Map(),
  removed: new Set(),
  previews: new Map(),
  follows: new Map(),
  dismissed: new Set(),
};

/** A picture is not in the library any more. Any other failed read says nothing of that, and can be tried again. */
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
  /**
   * What this window asked for, so that a drawing that failed can be asked for again as it was. An entry may hold a
   * picture's bytes, so it goes as soon as it is of no more use (letGo).
   */
  private readonly asked = new Map<string, DrawParams>();
  private readonly thumbs = new Map<string, Promise<string>>();
  private readonly thumbUrls = new Map<string, string>();
  /** What was asked for once more and has no reply yet. */
  private readonly asking = new Map<string, Promise<void>>();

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

  /** Whoever looks first has the list read again: the terminal may have drawn while nobody looked. */
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    if (this.isStale || this.listeners.size === 1) this.refresh();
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
      const list = await untilAnswered(() => this.link.request('pictures.list', {}));
      const { missing, folder, more } = list;
      const pictures = list.pictures.filter(({ id }) => !this.state.removed.has(id));
      this.set({ pictures, missing, folder, more: more === true, error: undefined, ...this.jobsNow(list.jobs) });
      this.letGo();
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

  /**
   * Draws a picture of the library once more, for the drawing `from` in a conversation if it is asked for there. A
   * second press before the reply is the same one.
   */
  again(id: string, from?: string): Promise<void> {
    return this.once(`again ${id} ${from ?? ''}`, async () => {
      const { jobId } = await this.link.request('pictures.again', { id });
      if (from !== undefined) this.follow(from, jobId);
    });
  }

  /**
   * Whether a drawing that failed can be asked for as it was. One asked for elsewhere is known by its words alone, which
   * is not enough when they are cut, or when they say how to change a picture.
   */
  canRetry({ id, promptCut, isEdit }: PictureJobView): boolean {
    return this.asked.has(id) || !(promptCut || isEdit);
  }

  /** Asks for a drawing that failed once more. A second press before the reply is the same one. */
  async retry(job: PictureJobView): Promise<void> {
    const { id, prompt, shape, quality, megapixels } = job;
    const wanted = { prompt, shape, quality, ...(megapixels && { megapixels }) };
    if (!this.canRetry(job)) return;
    await this.once(`retry ${id}`, async () => {
      this.follow(id, await this.draw(this.asked.get(id) ?? wanted));
      this.asked.delete(id);
    });
  }

  /** Runs `ask` unless the same one, by its `key`, still waits for its reply: both then have that reply. */
  private once(key: string, ask: () => Promise<void>): Promise<void> {
    const waits = this.asking.get(key);
    if (waits) return waits;
    const asked = ask().finally(() => this.asking.delete(key));
    this.asking.set(key, asked);
    return asked;
  }

  stop = (jobId: string): Promise<unknown> => this.link.request('pictures.stop', { jobId });

  /** Deletes a picture for good. The engine sends no frame for it, so its tile goes with the reply. */
  async remove(id: string): Promise<void> {
    await this.link.request('pictures.remove', { id });
    const { pictures, removed } = this.state;
    this.set({
      pictures: pictures?.filter((picture) => picture.id !== id),
      removed: new Set([...removed, id]),
    });
    const url = this.thumbUrls.get(id);
    if (url) URL.revokeObjectURL(url);
    this.thumbUrls.delete(id);
    this.thumbs.delete(id);
  }

  /** Puts a drawing that failed off the page. */
  dismiss(jobId: string): void {
    this.set({ dismissed: new Set([...this.state.dismissed, jobId]) });
    this.letGo();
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

  /** A picture as it was drawn, a PNG. It rejects with PictureGone only when the engine says that there is none. */
  full = (id: string): Promise<Blob> => this.read(id, 'full');

  private async read(id: string, which: 'full' | 'thumb'): Promise<Blob> {
    try {
      const { result, bytes } = await untilAnswered(() => this.link.requestBinary('pictures.read', { id, which }));
      return new Blob([bytes], { type: typeof result.mime === 'string' ? result.mime : 'image/png' });
    } catch (e) {
      throw e instanceof RequestError && e.code === 'notFound' ? new PictureGone() : e;
    }
  }

  private follow(from: string, jobId: string): void {
    const { follows } = this.state;
    this.set({ follows: new Map(follows).set(from, [...(follows.get(from) ?? []), jobId]) });
  }

  /** Takes the drawings as they are now. One that is done is on the wall at once; the list is read to be sure of the rest. */
  private takeJobs(jobs: PicturesFrame['jobs']): void {
    const done = this.newlyDone(jobs);
    const { pictures, removed } = this.state;
    const known = new Set([...removed, ...(pictures ?? []).map(({ id }) => id)]);
    const added = done.flatMap(({ picture }) => (picture && !known.has(picture.id) ? [picture] : []));
    this.set({ ...this.jobsNow(jobs), ...(pictures && added.length > 0 && { pictures: [...added, ...pictures] }) });
    this.letGo();
    if (done.length > 0) this.refresh();
  }

  /** Those of `jobs` that are done and were not when the engine last told of them. */
  private newlyDone(jobs: readonly PictureJobView[]): PictureJobView[] {
    const wasDone = new Set(this.state.jobs.flatMap(({ id, state }) => (state === 'done' ? [id] : [])));
    return jobs.filter(({ id, state }) => state === 'done' && !wasDone.has(id));
  }

  /** What the page holds of the drawings once the engine has told of `jobs`. */
  private jobsNow(jobs: readonly PictureJobView[]): Pick<PicturesState, 'jobs' | 'ended' | 'previews'> {
    const before = new Map(this.state.jobs.map((job) => [job.id, job]));
    const now = jobs.map((job) => (hasEnded(job) ? withoutProgress(job) : withLastPreview(job, before.get(job.id))));
    const previews = this.newlyDone(jobs).flatMap(({ id, picture }): [string, string][] => {
      const preview = before.get(id)?.progress?.preview;
      return picture && preview ? [[picture.id, preview]] : [];
    });
    return {
      jobs: now,
      ended: new Map([...this.state.ended, ...now.filter(hasEnded).map((job) => [job.id, job] as const)]),
      previews: previews.length > 0 ? new Map(previews) : this.state.previews,
    };
  }

  /** Lets go of what was asked for a drawing, unless it can still fail or be tried again. */
  private letGo(): void {
    for (const id of this.asked.keys()) {
      const job = jobOf(this.state, id);
      const isOfUse = job && job.state !== 'done' && job.state !== 'stopped' && !this.state.dismissed.has(id);
      if (!isOfUse) this.asked.delete(id);
    }
  }

  private set(change: Partial<PicturesState>): void {
    this.state = { ...this.state, ...change };
    for (const fn of [...this.listeners]) fn();
  }
}
