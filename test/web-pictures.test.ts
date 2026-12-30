import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PictureJobView, PictureView } from '../src/engine/protocol/frames';
import { RequestError } from '../web/src/connection';
import {
  columnsFor,
  drawnPart,
  isShown,
  jobSize,
  madeAt,
  nextSaid,
  type PicturesLink,
  PicturesStore,
  pictureFileName,
  pngSize,
  shownWords,
  statusWords,
  timeLeft,
  wallOf,
} from '../web/src/pictures';
import { drawing, FakePictures, job, picture, settled } from './fake-pictures';
import { png } from './picture-files';

describe('what is said of a drawing', () => {
  it('says how far it is, and about how long it takes', () => {
    expect(statusWords(job('a'))).toBe('Waiting for the one before it');
    expect(statusWords(drawing({ stage: 'starting' }))).toBe('Starting the image model');
    expect(statusWords(drawing({ stage: 'reading' }))).toBe('Reading your description');
    expect(statusWords(drawing({ stage: 'drawing', step: 1, steps: 8 }))).toBe('Step 1 of 8');
    expect(statusWords(drawing({ stage: 'drawing', step: 3, steps: 8, secondsLeft: 41 }))).toBe(
      'Step 3 of 8, about 40 seconds left',
    );
    expect(statusWords(drawing({ stage: 'finishing' }))).toBe('Finishing');
  });

  it('gives the time left in fives of seconds, then in minutes', () => {
    const said = [1, 4, 8, 41, 57, 60, 80, 100, 330].map(timeLeft);
    expect(said).toEqual([
      'about 5 seconds left',
      'about 5 seconds left',
      'about 10 seconds left',
      'about 40 seconds left',
      'about 1 minute left',
      'about 1 minute left',
      'about 1 minute left',
      'about 2 minutes left',
      'about 6 minutes left',
    ]);
  });

  it('fills the bar by the steps, and has none before the first', () => {
    expect(drawnPart(job('a'))).toBeUndefined();
    expect(drawnPart(drawing({ stage: 'reading' }))).toBeUndefined();
    expect(drawnPart(drawing({ stage: 'drawing', step: 2, steps: 8 }))).toBe(0.25);
    expect(drawnPart(drawing({ stage: 'finishing' }))).toBe(1);
  });

  it('tells a screen reader of the start, the half and the end, and of no other step', () => {
    let said = nextSaid(undefined, [drawing({ stage: 'starting' })]);
    expect(said?.words).toBe('Drawing the picture.');
    const heard = [said];
    for (let step = 1; step <= 8; step++) {
      said = nextSaid(said, [drawing({ stage: 'drawing', step, steps: 8, secondsLeft: 60 - step })]);
      if (said !== heard.at(-1)) heard.push(said);
    }
    heard.push(nextSaid(said, [job('a', { state: 'done', picture: picture(1) })]));
    expect(heard.map((s) => s?.words)).toEqual([
      'Drawing the picture.',
      'Half of the picture is drawn.',
      'The picture is drawn.',
    ]);
  });

  it('says why one failed, and that the next one is drawn now, and nothing of those that ended before', () => {
    const ended = [job('old', { state: 'done', picture: picture(1) })];
    expect(nextSaid(undefined, ended)).toBeUndefined();
    const first = nextSaid(undefined, [drawing({ stage: 'starting' }), ...ended]);
    const failed = job('a', { state: 'failed', error: 'There was not enough memory. Try again.' });
    expect(nextSaid(first, [failed])?.words).toBe('There was not enough memory. Try again.');
    const both = nextSaid(first, [
      drawing({ stage: 'starting' }, 'b'),
      job('a', { state: 'done', picture: picture(1) }),
    ]);
    expect(both?.words).toBe('The picture is drawn. Drawing the next one.');
    expect(nextSaid(first, [job('a', { state: 'stopped' })])?.words).toBe('The drawing is stopped.');
  });
});

describe('a picture’s words', () => {
  it('names the file by the first six, without what a file name can’t hold', () => {
    expect(pictureFileName('A small wooden sailing boat on a calm lake')).toBe('A small wooden sailing boat on.png');
    expect(pictureFileName('an owl / a cat: "both"?')).toBe('an owl a cat both.png');
    expect(pictureFileName('../../etc/passwd')).toBe('etc passwd.png');
    expect(pictureFileName('  \n --wide, 🦉')).toBe('wide, 🦉.png');
    expect(pictureFileName('???')).toBe('Picture.png');
    expect(pictureFileName('x'.repeat(500)).length).toBeLessThanOrEqual(84);
  });

  it('marks words that are only the start of them', () => {
    expect(shownWords({ prompt: 'an owl' })).toBe('an owl');
    expect(shownWords({ prompt: 'an owl', promptCut: true })).toBe('an owl…');
  });

  it('says today of today', () => {
    const now = new Date(2026, 11, 29, 20, 0).getTime();
    expect(madeAt(new Date(2026, 11, 29, 18, 27).getTime(), now, 'en-GB')).toBe('Today, 18:27');
    expect(madeAt(new Date(2026, 11, 28, 18, 27).getTime(), now, 'en-GB')).toBe('28 Dec, 18:27');
  });
});

describe('the wall of pictures', () => {
  const square = { width: 100, height: 100 };
  const tall = { width: 100, height: 150 };

  it('puts the next picture where there is most room, so the newest are at the top in the order they are read', () => {
    const { tiles, height } = wallOf([tall, square, square, square], { width: 320, columns: 3, gap: 10 });
    expect(tiles).toEqual([
      { left: 0, top: 0, width: 100, height: 150 },
      { left: 110, top: 0, width: 100, height: 100 },
      { left: 220, top: 0, width: 100, height: 100 },
      { left: 110, top: 110, width: 100, height: 100 },
    ]);
    expect(height).toBe(210);
  });

  it('is empty for no pictures, and has fewer columns on a narrow page', () => {
    expect(wallOf([], { width: 320, columns: 3, gap: 10 })).toEqual({ tiles: [], height: 0 });
    expect([343, 600, 1088].map(columnsFor)).toEqual([1, 2, 3]);
  });
});

describe('the size a drawing will have', () => {
  it('is that of its preview, for one that edits a picture of any size, and its shape’s before that', () => {
    const preview = png(74, 56).toString('base64');
    expect(pngSize(preview)).toEqual({ width: 74, height: 56 });
    expect(pngSize('bm90IGEgcGljdHVyZQ==')).toBeUndefined();
    expect(jobSize(drawing({ stage: 'drawing', preview }))).toEqual({ width: 74, height: 56 });
    expect(jobSize(job('a', { shape: 'portrait' }))).toEqual({ width: 832, height: 1248 });
    expect(jobSize(job('a', { state: 'done', picture: picture(1, { width: 1184, height: 896 }) }))).toMatchObject({
      width: 1184,
      height: 896,
    });
  });
});

describe('the pictures the page holds', () => {
  let link: FakePictures;
  let store: PicturesStore;
  let library: PictureView[];
  let jobs: PictureJobView[];
  const ids = () => store.get().pictures?.map((p) => p.id);

  beforeEach(() => {
    link = new FakePictures();
    library = [picture(2), picture(1)];
    jobs = [];
    link.answers['pictures.list'] = () => ({ pictures: library, jobs, missing: [] });
    store = new PicturesStore(link);
    let made = 0;
    vi.stubGlobal('URL', { createObjectURL: () => `blob:${++made}`, revokeObjectURL: vi.fn() });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('asks for them once somebody looks, and not where none are drawn', async () => {
    await settled();
    expect(link.asked).toEqual([]);
    link.offered = false;
    store.subscribe(() => {})();
    await settled();
    expect(link.asked).toEqual([]);
    link.offered = true;
    store.subscribe(() => {});
    await settled();
    expect(ids()).toEqual([picture(2).id, picture(1).id]);
  });

  it('shows a picture as soon as its drawing is done, with its last preview, and reads the list again', async () => {
    store.subscribe(() => {});
    await settled();
    link.frame(drawing({ stage: 'drawing', step: 7, steps: 8, preview: 'UFJF' }));
    expect(link.times('pictures.list')).toBe(1);
    library = [picture(3), ...library];
    jobs = [job('a', { state: 'done', picture: picture(3) })];
    link.frame(job('a', { state: 'done', picture: picture(3) }));
    expect(ids()).toEqual([3, 2, 1].map((n) => picture(n).id));
    expect(store.get().previews.get(picture(3).id)).toBe('UFJF');
    await settled();
    expect(link.times('pictures.list')).toBe(2);
    link.frame(job('a', { state: 'done', picture: picture(3) }));
    await settled();
    expect(link.times('pictures.list')).toBe(2);
    expect(ids()).toEqual([3, 2, 1].map((n) => picture(n).id));
  });

  it('reads the list again after the connection was lost, and when it is told to', async () => {
    store.subscribe(() => {});
    await settled();
    link.state('offline');
    link.state('ready');
    await settled();
    expect(link.times('pictures.list')).toBe(2);
    library = [];
    store.refresh();
    await settled();
    expect(ids()).toEqual([]);
  });

  it('waits for the connection when it drops under the list, and says any other refusal', async () => {
    let fails = 1;
    link.answers['pictures.list'] = () => {
      if (fails-- > 0) throw new RequestError('offline', 'dropped');
      return { pictures: library, jobs, missing: ['/models/a.gguf'] };
    };
    store.subscribe(() => {});
    await settled();
    expect(store.get()).toMatchObject({ missing: ['/models/a.gguf'], error: undefined });
    link.answers['pictures.list'] = () => {
      throw new RequestError('unavailable', 'No.');
    };
    store.refresh();
    await settled();
    expect(store.get()).toMatchObject({ error: 'No.', pictures: library });
  });

  it('drops a deleted picture, also from a list that was on its way', async () => {
    store.subscribe(() => {});
    await settled();
    link.answers['pictures.remove'] = () => ({ removed: true });
    const late = library;
    let answer = (_: unknown) => {};
    link.answers['pictures.list'] = () => new Promise((resolve) => (answer = resolve));
    store.refresh();
    await store.remove(picture(2).id);
    expect(ids()).toEqual([picture(1).id]);
    answer({ pictures: late, jobs: [], missing: [] });
    await settled();
    expect(ids()).toEqual([picture(1).id]);
  });

  it('sends the words as they are, and draws one that failed again in its place', async () => {
    store.subscribe(() => {});
    await settled();
    let n = 0;
    link.answers['pictures.draw'] = () => ({ jobId: `job-${++n}` });
    const words = '--wide "a barn owl"\n\n  in flight 🦉 ';
    const wanted = { prompt: words, shape: 'square', quality: 'quick', from: { picture: picture(1).id } } as const;
    await store.draw(wanted);
    expect(link.asked.at(-1)).toEqual({ method: 'pictures.draw', params: wanted });
    const failed = job('job-1', { state: 'failed', error: 'No.', isEdit: true });
    link.frame(failed);
    expect(store.canRetry(failed)).toBe(true);
    await store.retry(failed);
    expect(link.asked.at(-1)).toEqual({ method: 'pictures.draw', params: wanted });
    expect(store.get().follows.get('job-1')).toEqual(['job-2']);
    expect(isShown(failed, store.get())).toBe(false);
  });

  it('draws one that was asked for elsewhere again only from whole words that make a picture alone', () => {
    const failed = (more: Partial<PictureJobView> = {}) => job('x', { state: 'failed', error: 'No.', ...more });
    expect(store.canRetry(failed())).toBe(true);
    expect(store.canRetry(failed({ promptCut: true }))).toBe(false);
    expect(store.canRetry(failed({ isEdit: true }))).toBe(false);
  });

  it('keeps on the page what waits, is drawn or failed, until that is put away', () => {
    const [waits, fails, stops] = [job('w'), job('f', { state: 'failed' }), job('s', { state: 'stopped' })];
    link.frame(waits, fails, stops);
    const shown = () => store.get().jobs.filter((j) => isShown(j, store.get()));
    expect(shown()).toEqual([waits, fails]);
    store.dismiss('f');
    expect(shown()).toEqual([waits]);
  });

  it('reads a small picture once, and again when that failed', async () => {
    const id = picture(1).id;
    const read = link.requestBinary;
    link.requestBinary = (async () => {
      throw new RequestError('notFound', 'gone');
    }) as unknown as PicturesLink['requestBinary'];
    await expect(store.thumb(id)).rejects.toThrow();
    link.requestBinary = read;
    const [first, second] = await Promise.all([store.thumb(id), store.thumb(id)]);
    expect([first, second, store.thumbNow(id)]).toEqual(['blob:1', 'blob:1', 'blob:1']);
    expect(link.reads).toEqual([`thumb ${id}`]);
  });
});
