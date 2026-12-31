import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { findPicture, listPictures, picturePath, readPicture, removePicture, savePicture } from '../src/images/library';
import { type Job, Pictures, picturesOf, type Wanted } from '../src/images/pictures';
import { type Ask, pictureSize } from '../src/images/request';
import type { ImageServer } from '../src/images/server';
import { picturesDir } from '../src/paths';
import { DRAWING, DRAWN, ENDLESS, FakeSd, fakeImageServer } from './fake-sd';
import { tempDir } from './helpers';
import { greyJpeg, png, pngSize } from './picture-files';

const PROMPT = '--x "é"\n🦉 @no';
const ask = (over: Partial<Ask> = {}): Ask => ({ prompt: PROMPT, shape: 'square', quality: 'quick', seed: 7, ...over });
const drawn = (bytes = DRAWN) => ({ bytes, size: { width: 8, height: 6 }, ms: 1234 });
const files = () => (existsSync(picturesDir()) ? readdirSync(picturesDir()).sort() : []);

beforeEach(() => vi.stubEnv('QUAIL_DATA_DIR', join(tempDir('pictures'), 'data')));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('the library', () => {
  it('keeps a picture with what it was made from, for the owner alone', async () => {
    const source = greyJpeg(40, 24);
    const first = await savePicture(drawn(), ask());
    const picture = await savePicture(drawn(), ask({ source, quality: 'best', shape: 'portrait' }), first.id);
    expect(picture).toEqual({
      id: expect.stringMatching(/^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/),
      prompt: PROMPT,
      shape: 'portrait',
      quality: 'best',
      width: 8,
      height: 6,
      seed: 7,
      at: expect.any(Number),
      ms: 1234,
      from: first.id,
      hasSource: true,
    });
    expect(listPictures()).toHaveLength(2);
    expect(listPictures()).toEqual(expect.arrayContaining([first, picture]));
    expect(findPicture(picture.id)).toEqual(picture);
    expect(readPicture(picture.id, 'full')?.equals(DRAWN)).toBe(true);
    expect(readPicture(picture.id, 'source')?.equals(source)).toBe(true);
    expect(readPicture(first.id, 'source')).toBeUndefined();
    expect(picturePath(picture.id)).toBe(join(picturesDir(), `${picture.id}.png`));

    expect(statSync(picturesDir()).mode & 0o777).toBe(0o700);
    for (const file of files()) expect(statSync(join(picturesDir(), file)).mode & 0o777, file).toBe(0o600);

    expect(removePicture(picture.id)).toBe(true);
    expect(files().filter((file) => file.startsWith(picture.id))).toEqual([]);
    expect(removePicture(picture.id)).toBe(false);
    expect(listPictures()).toEqual([first]);
  });

  it('lists the newest first', async () => {
    const now = vi.spyOn(Date, 'now');
    const saved = [];
    for (const at of [2_000_000, 3_000_000, 1_000_000]) {
      now.mockReturnValue(at);
      saved.push(await savePicture(drawn(), ask()));
    }
    expect(listPictures().map(({ at }) => at)).toEqual([3_000_000, 2_000_000, 1_000_000]);
  });

  it('gives a small copy, or the whole picture where there is none', async () => {
    const { id } = await savePicture(drawn(png(1024, 768)), ask());
    const thumb = join(picturesDir(), `${id}.thumb.jpg`);
    if (process.platform === 'darwin') {
      expect(readPicture(id, 'thumb')?.equals(readFileSync(thumb))).toBe(true);
      expect(pictureSize(readFileSync(thumb))).toEqual({ width: 512, height: 384 });
    }
    rmSync(thumb, { force: true });
    expect(pngSize(readPicture(id, 'thumb') ?? Buffer.alloc(24))).toEqual([1024, 768]);
  });

  it('holds the words in one place, the prompt of the sidecar', async () => {
    const { id, ...rest } = await savePicture(drawn(), ask({ prompt: 'a teapot' }));
    const { prompt, ...others } = JSON.parse(readFileSync(join(picturesDir(), `${id}.json`), 'utf8'));
    expect(prompt).toBe('a teapot');
    expect(JSON.stringify(others)).not.toContain('teapot');
    expect(rest.prompt).toBe('a teapot');
    for (const file of files()) {
      expect(file).not.toContain('teapot');
      if (!file.endsWith('.json')) expect(readFileSync(join(picturesDir(), file)).includes('teapot'), file).toBe(false);
    }
  });

  it('reads and removes nothing by an id of another form', async () => {
    const { id } = await savePicture(drawn(), ask());
    writeFileSync(join(picturesDir(), '..', 'other.png'), 'mine');
    writeFileSync(join(picturesDir(), 'notes.png'), 'mine');
    const before = files();
    for (const other of [
      '../other',
      'notes',
      '',
      `./${id}`,
      `${id}/`,
      `${id}\n`,
      id.toUpperCase().replace('-', '/'),
      '..',
    ]) {
      expect(findPicture(other), other).toBeUndefined();
      expect(readPicture(other, 'full'), other).toBeUndefined();
      expect(picturePath(other), other).toBeUndefined();
      expect(removePicture(other), other).toBe(false);
    }
    expect(files()).toEqual(before);
    expect(existsSync(join(picturesDir(), '..', 'other.png'))).toBe(true);
  });

  it('follows no link in its folder', async () => {
    const { id } = await savePicture(drawn(), ask());
    const secret = join(tempDir('secret'), 'secret.png');
    writeFileSync(secret, DRAWN);
    const path = join(picturesDir(), `${id}.png`);
    rmSync(path);
    symlinkSync(secret, path);
    expect(readPicture(id, 'full')).toBeUndefined();
    expect(picturePath(id)).toBeUndefined();
    expect(listPictures()).toEqual([]);
    removePicture(id);
    expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(secret).equals(DRAWN)).toBe(true);
  });

  it("passes by a sidecar it can't read, and a picture that is gone", async () => {
    const good = await savePicture(drawn(), ask());
    const bad = await savePicture(drawn(), ask());
    const other = await savePicture(drawn(), ask());
    const gone = await savePicture(drawn(), ask());
    writeFileSync(join(picturesDir(), `${bad.id}.json`), '{"id":');
    writeFileSync(join(picturesDir(), `${other.id}.json`), JSON.stringify(good));
    rmSync(join(picturesDir(), `${gone.id}.png`));
    writeFileSync(join(picturesDir(), 'notes.json'), '{}');
    expect(listPictures()).toEqual([good]);
  });

  it('clears away what a quit in the middle of a save left, once it is an hour old', async () => {
    const kept = await savePicture(drawn(), ask());
    const broken = await savePicture(drawn(), ask());
    writeFileSync(join(picturesDir(), `${broken.id}.json`), '{"id":');
    const whole = files();
    const write = (name: string, minutesOld: number) => {
      const path = join(picturesDir(), name);
      const at = Date.now() / 1000 - minutesOld * 60;
      writeFileSync(path, DRAWN);
      utimesSync(path, at, at);
    };
    for (const file of whole) utimesSync(join(picturesDir(), file), 1, 1);
    for (const ending of ['.png', '.source.png', '.thumb.jpg.tmp']) write(`2026-12-29-0a1b2c3d${ending}`, 61);
    write('.2026-12-29-0a1b2c3d.json.4711.0a1b2c3d.tmp', 61);
    write('2026-12-29-11111111.png', 59);
    write('my own.png', 600);
    vi.resetModules(); // the library of a quail that was just started
    const library = await import('../src/images/library');
    expect(library.listPictures()).toEqual([kept]);
    expect(files()).toEqual([...whole, '2026-12-29-11111111.png', 'my own.png'].sort());
  });

  it('is empty before the first picture', () => {
    expect(listPictures()).toEqual([]);
    expect(existsSync(picturesDir())).toBe(false);
  });
});

describe('the line', () => {
  let sd: FakeSd;
  let server: ImageServer;
  let pictures: Pictures;

  beforeEach(() => {
    sd = new FakeSd();
    server = fakeImageServer(sd);
    pictures = new Pictures({ config: DEFAULTS, server });
  });
  afterEach(() => pictures.close());

  const wanted = (prompt: string, over: Partial<Wanted> = {}): Wanted => ({
    prompt,
    shape: 'square',
    quality: 'quick',
    ...over,
  });
  const states = () => pictures.jobs().map(({ prompt, state }) => `${prompt}: ${state}`);
  /** Stops job `id` as soon as `isTime` says so of it. */
  const stopWhen = (isTime: (job: Job) => boolean) => {
    const unwatch = pictures.watch(() => {
      const job = pictures.jobs().find(isTime);
      if (!job) return;
      unwatch();
      pictures.stop(job.id);
    });
  };

  it('draws one at a time, in the order they were asked for', async () => {
    const drawing = new Set<string>();
    let most = 0;
    pictures.watch(() => {
      const now = pictures.jobs().filter(({ state }) => state === 'drawing');
      most = Math.max(most, now.length);
      for (const { prompt } of now) drawing.add(prompt);
    });
    const asked = ['a', 'b', 'c'].map((prompt) => pictures.draw(wanted(prompt)));
    expect(asked.map(({ job }) => job.state)).toEqual(['waiting', 'waiting', 'waiting']);
    expect(states()).toEqual(['a: drawing', 'b: waiting', 'c: waiting']);
    const saved = await Promise.all(asked.map(({ done }) => done));
    expect(saved.map(({ prompt }) => prompt)).toEqual(['a', 'b', 'c']);
    expect([...drawing]).toEqual(['a', 'b', 'c']);
    expect(most).toBe(1);
    expect(sd.bodies.map(({ prompt }) => prompt)).toEqual(['a', 'b', 'c']);
    expect(listPictures()).toHaveLength(3);
    const job = pictures.jobs().find(({ prompt }) => prompt === 'a');
    expect(job).toMatchObject({ state: 'done', picture: saved[0] });
    expect(job).not.toHaveProperty('progress');
  });

  it('shows how far the drawing is', async () => {
    const steps: (number | undefined)[] = [];
    pictures.watch(() => steps.push(pictures.jobs()[0].progress?.step));
    await pictures.draw(wanted('a')).done;
    expect(steps).toEqual(expect.arrayContaining([1, 2, 3, 7]));
  });

  it('stops one that waits, and the next is drawn', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((prompt) => pictures.draw(wanted(prompt)));
    expect(pictures.stop(b.job.id)).toBe(true);
    expect(states()).toEqual(['a: drawing', 'c: waiting', 'b: stopped']);
    await expect(b.done).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.all([a.done, c.done]);
    expect(sd.bodies.map(({ prompt }) => prompt)).toEqual(['a', 'c']);
    expect(pictures.stop(b.job.id)).toBe(false);
    expect(pictures.stop(a.job.id)).toBe(false);
    expect(pictures.stop('no such job')).toBe(false);
  });

  it('stops the one that is drawn, keeps nothing of it, and draws the next', async () => {
    sd.drawings = [ENDLESS, DRAWING];
    stopWhen(({ progress }) => progress?.step === 3);
    const [a, b] = ['a', 'b'].map((prompt) => pictures.draw(wanted(prompt)));
    await expect(a.done).rejects.toMatchObject({ name: 'AbortError' });
    const { id } = await b.done;
    expect(files().every((file) => file.startsWith(id))).toBe(true);
    expect(states()).toEqual(['b: done', 'a: stopped']);
  });

  it('stops one just as it is saved, keeps nothing of it, and draws the next', async () => {
    const [a, b] = ['a', 'b'].map((prompt) => pictures.draw(wanted(prompt)));
    // The picture is on the disk before its sidecar, and that is when Stop is pressed.
    await vi.waitFor(() => expect(files().some((file) => file.endsWith('.png'))).toBe(true), { interval: 1 });
    expect(pictures.stop(a.job.id)).toBe(true);
    await expect(a.done).rejects.toMatchObject({ name: 'AbortError' });
    const { id } = await b.done;
    expect(files().every((file) => file.startsWith(id))).toBe(true);
    expect(listPictures().map(({ prompt }) => prompt)).toEqual(['b']);
  });

  it('goes on after one that failed, and says why it did', async () => {
    sd.drawings = [[{ status: 'failed', stage: 'sampling', error: 'no more memory' }], DRAWING];
    const [a, b] = ['a', 'b'].map((prompt) => pictures.draw(wanted(prompt)));
    await b.done;
    const failed = pictures.jobs().find(({ id }) => id === a.job.id);
    expect(failed).toMatchObject({ state: 'failed', error: expect.stringContaining('no more memory') });
    await expect(a.done).rejects.toThrow(failed?.error);
  });

  it('fails without an unhandled rejection when nobody waits for the picture', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    sd.drawings = [[{ status: 'failed', stage: 'sampling' }]];
    pictures.draw(wanted('a'));
    pictures.stop(pictures.draw(wanted('b')).job.id);
    await vi.waitFor(() => expect(states()).toEqual(expect.arrayContaining(['a: failed', 'b: stopped'])));
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('draws again with the same words and source, and a new seed', async () => {
    const source = png(40, 24);
    const { id: from } = await pictures.draw(wanted('a')).done;
    const edit = await pictures.draw(
      wanted(PROMPT, { source, from, quality: 'best', megapixels: 2, shape: 'landscape', seed: 5 }),
    ).done;
    const again = await pictures.again(edit.id).done;
    expect(again).toMatchObject({
      prompt: PROMPT,
      from,
      quality: 'best',
      megapixels: 2,
      shape: 'landscape',
      hasSource: true,
    });
    expect(again.id).not.toBe(edit.id);
    expect(again.seed).not.toBe(5);
    const { seed: _, ...same } = sd.bodies[1];
    expect(sd.bodies[2]).toMatchObject(same);
    expect(sd.bodies[2].ref_images).toEqual([source.toString('base64')]);
    expect(readPicture(again.id, 'source')?.equals(source)).toBe(true);

    rmSync(join(picturesDir(), `${edit.id}.source.png`));
    expect(() => pictures.again(edit.id)).toThrow('edited from is no longer in the library');
    removePicture(edit.id);
    expect(() => pictures.again(edit.id)).toThrow('That picture is no longer in the library.');
  });

  it('fails when the picture to edit is none, and asks the server for nothing', async () => {
    const { done } = pictures.draw(wanted('a', { source: Buffer.from('a letter') }));
    await expect(done).rejects.toThrow('That file is not a picture quail can read.');
    expect(sd.starts).toEqual([]);
  });

  it('takes no `from` that names no picture, before anything is drawn', () => {
    const edit = wanted('a', { source: png(4, 4), from: '../other' });
    expect(() => pictures.draw(edit)).toThrow('The picture to edit is not from the library. Choose it again.');
    expect(pictures.jobs()).toEqual([]);
    expect(sd.starts).toEqual([]);
  });

  it('goes on when whoever watches it throws', async () => {
    const seen = vi.fn();
    pictures.watch(() => {
      throw new Error('the page is gone');
    });
    const unwatch = pictures.watch(seen);
    await pictures.draw(wanted('a')).done;
    expect(seen).toHaveBeenCalled();
    unwatch();
    seen.mockClear();
    await pictures.draw(wanted('b')).done;
    expect(seen).not.toHaveBeenCalled();
  });

  it('draws nothing without words, and leaves the spaces of those there are', async () => {
    for (const prompt of ['', ' \n\t']) expect(() => pictures.draw(wanted(prompt))).toThrow('Say what to draw.');
    expect(pictures.jobs()).toEqual([]);
    await pictures.draw(wanted('  a teapot \n')).done;
    expect(sd.bodies[0].prompt).toBe('  a teapot \n');
  });

  it('forgets a job an hour after it ended', async () => {
    await pictures.draw(wanted('a')).done;
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 59 * 60_000);
    expect(pictures.jobs()).toHaveLength(1);
    now.mockReturnValue(Date.now() + 2 * 60_000);
    expect(pictures.jobs()).toEqual([]);
  });

  it('ends every job and the server when it is closed', async () => {
    sd.drawings = [ENDLESS];
    const asked = ['a', 'b'].map((prompt) => pictures.draw(wanted(prompt)));
    await vi.waitFor(() => expect(pictures.jobs()[0].progress?.step).toBe(3));
    pictures.close();
    for (const { done } of asked) await expect(done).rejects.toMatchObject({ name: 'AbortError' });
    expect(sd.child.isGone).toBe(true);
    expect(sd.starts).toHaveLength(1);
    expect(files()).toEqual([]);
  });

  it('is one for the whole process', () => {
    expect(picturesOf(DEFAULTS)).toBe(picturesOf({ ...DEFAULTS }));
  });
});
