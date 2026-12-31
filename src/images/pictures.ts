import { randomInt, randomUUID } from 'node:crypto';
import type { Config } from '../config';
import { drawPicture, type Progress, readySource } from './draw';
import { findPicture, isPictureId, type Picture, readPicture, removePicture, savePicture } from './library';
import type { Ask, Megapixels, Quality, Shape } from './request';
import { ImageServer, stopped } from './server';

/** The pictures a quail draws: one at a time, in the order they were asked for, whoever asked. */

export interface Wanted {
  /** Drawn from exactly as it is. */
  prompt: string;
  shape: Shape;
  quality: Quality;
  /** Left out, it is 1. */
  megapixels?: Megapixels;
  /** A picture to edit, of any kind macOS reads. */
  source?: Buffer;
  /** The id of the picture in the library that `source` is. */
  from?: string;
  /** Left out, it is a new one: the same words with the same seed give the same picture. */
  seed?: number;
}

export interface Job {
  id: string;
  prompt: string;
  quality: Quality;
  shape: Shape;
  megapixels?: Megapixels;
  /** It changes a picture that was given with it: its words alone would draw something else. */
  isEdit?: true;
  state: 'waiting' | 'drawing' | 'done' | 'failed' | 'stopped';
  /** While it is drawn. */
  progress?: Progress;
  /** Why it failed, and what to do. */
  error?: string;
  picture?: Picture;
}

/** A job as it was when it was asked for (`Pictures.jobs` has it as it is now), and its picture. */
export interface Asked {
  job: Job;
  /** Rejects with the sentence of `Job.error`, or with an AbortError when the job was stopped. */
  done: Promise<Picture>;
}

/** A job with what is needed to do it. */
interface Entry {
  job: Job;
  /** Let go once the job has ended: a source can be large, and ended jobs are kept a while. */
  wanted?: Wanted;
  stop: AbortController;
  endedAt?: number;
  resolve(picture: Picture): void;
  reject(error: Error): void;
}

/** How long a job that has ended is still listed. */
const LISTED_MS = 60 * 60_000;
/** The server takes a seed from 0 up to here; a negative one means "any", which nobody could draw again. */
const SEEDS = 2 ** 31;

export class Pictures {
  private readonly server: ImageServer;
  /** In the order they were asked for. */
  private entries: Entry[] = [];
  private readonly watchers = new Set<() => void>();

  constructor({ config, server }: { config: Config; server?: ImageServer }) {
    this.server = server ?? new ImageServer({ images: () => config.images });
  }

  /** Puts a picture in the line. Throws a sentence when there is nothing to draw. */
  draw(wanted: Wanted): Asked {
    const { prompt, quality, shape, megapixels, source, from } = wanted;
    if (!prompt.trim()) throw new Error('Say what to draw.');
    // The library would keep the picture and never list it.
    if (from !== undefined && !isPictureId(from))
      throw new Error('The picture to edit is not from the library. Choose it again.');
    const about = {
      ...{ prompt, quality, shape },
      ...(megapixels && { megapixels }),
      ...(source && { isEdit: true as const }),
    };
    const job: Job = { id: randomUUID(), ...about, state: 'waiting' };
    const done = new Promise<Picture>((resolve, reject) => {
      this.entries.push({ job, wanted, stop: new AbortController(), resolve, reject });
    });
    done.catch(() => {}); // the job says it too, so nobody has to wait for this
    this.changed();
    this.startNext();
    return { job, done };
  }

  /** Draws the picture `id` of the library once more: the same words, source and size with a new seed. */
  again(id: string): Asked {
    const picture = findPicture(id);
    if (!picture) throw new Error('That picture is no longer in the library.');
    const { prompt, shape, quality, megapixels, from, hasSource } = picture;
    const wanted = { prompt, shape, quality, ...(megapixels && { megapixels }) };
    if (!hasSource) return this.draw(wanted);
    const source = readPicture(id, 'source');
    // Without it the words would be drawn as a new picture, which is not what was asked for.
    if (!source) throw new Error('The picture that this one was edited from is no longer in the library.');
    return this.draw({ ...wanted, source, from });
  }

  /** Stops a job that waits or is drawn, and says whether there was one. One that is drawn ends a moment later. */
  stop(jobId: string): boolean {
    const entry = this.entries.find(({ job }) => job.id === jobId);
    if (!entry || entry.endedAt !== undefined) return false;
    entry.stop.abort();
    if (entry.job.state === 'waiting') this.endWithout(entry, stopped());
    return true;
  }

  /** The one that is drawn, those that wait, and those that ended in the last hour, the latest first. */
  jobs(): Job[] {
    const since = Date.now() - LISTED_MS;
    this.entries = this.entries.filter(({ endedAt }) => endedAt === undefined || endedAt > since);
    const inState = (state: Job['state']) => this.entries.filter(({ job }) => job.state === state);
    const ended = this.entries.filter(({ endedAt }) => endedAt !== undefined);
    ended.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    return [...inState('drawing'), ...inState('waiting'), ...ended].map(({ job }) => job);
  }

  /** Calls `fn` after each change of the jobs, until the function it returns is called. */
  watch(fn: () => void): () => void {
    this.watchers.add(fn);
    return () => void this.watchers.delete(fn);
  }

  /** Stops every job, and ends the server. */
  close(): void {
    for (const { job } of [...this.entries]) this.stop(job.id);
    this.server.stop();
  }

  private startNext(): void {
    if (this.entries.some(({ job }) => job.state === 'drawing')) return;
    const entry = this.entries.find(({ job }) => job.state === 'waiting');
    if (entry) void this.run(entry);
  }

  private async run(entry: Entry): Promise<void> {
    this.update(entry, { state: 'drawing', progress: { stage: 'starting' } });
    try {
      const picture = await this.drawAndKeep(entry);
      this.end(entry, { state: 'done', picture });
      entry.resolve(picture);
    } catch (e) {
      this.endWithout(entry, entry.stop.signal.aborted ? stopped() : e);
    }
    this.startNext();
  }

  private async drawAndKeep(entry: Entry): Promise<Picture> {
    const { signal } = entry.stop;
    if (!entry.wanted) throw stopped();
    const { source, from, seed = randomInt(SEEDS), ...wanted } = entry.wanted;
    const ask: Ask = { ...wanted, seed, ...(source && { source: await readySource(source, signal) }) };
    const onProgress = (progress: Progress) => this.update(entry, { progress });
    const drawn = await drawPicture(this.server, ask, { signal, onProgress });
    if (signal.aborted) throw stopped();
    const picture = await savePicture(drawn, ask, from);
    if (!signal.aborted) return picture;
    removePicture(picture.id);
    throw stopped();
  }

  /** Ends a job that has no picture. */
  private endWithout(entry: Entry, reason: unknown): void {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    const isStopped = entry.stop.signal.aborted;
    this.end(entry, isStopped ? { state: 'stopped' } : { state: 'failed', error: error.message });
    entry.reject(error);
  }

  private end(entry: Entry, how: Pick<Job, 'state' | 'error' | 'picture'>): void {
    entry.endedAt = Date.now();
    entry.wanted = undefined;
    const { progress: _, ...job } = entry.job;
    entry.job = job;
    this.update(entry, how);
  }

  /** A changed job is a new object, so that one that was handed out stays as it was. */
  private update(entry: Entry, change: Partial<Job>): void {
    entry.job = { ...entry.job, ...change };
    this.changed();
  }

  private changed(): void {
    for (const watcher of [...this.watchers])
      try {
        watcher();
      } catch {} // whoever looks on doesn't stop a drawing
  }
}

let shared: Pictures | undefined;

/** The one line of this process: two drawings at once would not fit in memory. It goes by the first `config` it gets. */
export function picturesOf(config: Config): Pictures {
  shared ??= new Pictures({ config });
  return shared;
}
