import type { PictureJobView, PictureView } from '../src/engine/protocol/frames';
import type { ConnectionState } from '../web/src/connection';
import type { PicturesLink } from '../web/src/pictures';

/*
 * The pictures of an engine that a test answers for, and the shapes it sends (the real one's are
 * test/engine-pictures.test.ts's).
 */

export const picture = (n: number, more: Partial<PictureView> = {}): PictureView => ({
  id: `2026-12-29-0000000${n}`,
  prompt: `picture ${n}`,
  shape: 'square',
  quality: 'quick',
  width: 1024,
  height: 1024,
  seed: n,
  at: 1000 + n,
  ms: 58_000,
  ...more,
});
export const job = (id: string, more: Partial<PictureJobView> = {}): PictureJobView => ({
  id,
  prompt: `words of ${id}`,
  shape: 'square',
  quality: 'quick',
  state: 'waiting',
  ...more,
});
export const drawing = (progress: NonNullable<PictureJobView['progress']>, id = 'a') =>
  job(id, { state: 'drawing', progress });

/** An engine that the test answers for. */
export class FakePictures implements PicturesLink {
  asked: { method: string; params: unknown }[] = [];
  answers: Record<string, (params: never) => unknown> = {};
  reads: string[] = [];
  offered = true;
  private frames = new Set<(frame: { kind: 'pictures'; jobs: PictureJobView[] }) => void>();
  private states = new Set<(state: ConnectionState) => void>();

  offers = () => this.offered;
  onPictures = (fn: (frame: { kind: 'pictures'; jobs: PictureJobView[] }) => void) => {
    this.frames.add(fn);
    return () => void this.frames.delete(fn);
  };
  onState = (fn: (state: ConnectionState) => void) => {
    this.states.add(fn);
    fn('ready');
    return () => void this.states.delete(fn);
  };
  request = (async (method: string, params: never) => {
    this.asked.push({ method, params });
    return this.answers[method]?.(params);
  }) as unknown as PicturesLink['request'];
  requestBinary = (async (_: string, { id, which }: { id: string; which: string }) => {
    this.reads.push(`${which} ${id}`);
    return { result: { mime: 'image/png' }, bytes: new Uint8Array([1, 2, 3]).buffer };
  }) as unknown as PicturesLink['requestBinary'];

  frame(...jobs: PictureJobView[]) {
    for (const fn of this.frames) fn({ kind: 'pictures', jobs });
  }
  state(state: ConnectionState) {
    for (const fn of this.states) fn(state);
  }
  times(method: string) {
    return this.asked.filter((a) => a.method === method).length;
  }
}

/** Lets the store's requests be answered. */
export const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
