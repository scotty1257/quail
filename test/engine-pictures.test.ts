import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { type FramePort, serveChannel } from '../src/engine/channel';
import { type HubClientOptions, SessionHub } from '../src/engine/hub';
import { PICTURE_FRAME_EVERY_MS } from '../src/engine/pictures';
import { type Frame, frameSchema, type Method, methodSchemas } from '../src/engine/protocol';
import type { MethodResult } from '../src/engine/protocol/results';
import { MAX_FRAME_BYTES, PICTURE_LIMITS } from '../src/engine/protocol/version';
import { listPictures, type Picture } from '../src/images/library';
import { type Job, Pictures } from '../src/images/pictures';
import { picturesDir } from '../src/paths';
import { tildify } from '../src/util/format';
import { DRAWN, ENDLESS, FakeSd, fakeImageServer, imageParts, PREVIEW } from './fake-sd';
import { realTempDir, tempDir } from './helpers';
import { png } from './picture-files';

/*
 * The pictures' methods and their frame over the real hub, with a line of its own whose image server is a fake: who may
 * ask, by the connection alone, and what a page of the Quail app hears.
 */

const PROMPT = '--x "é"\n🦉 @no';

let sd: FakeSd;
let config: Config;
let hub: SessionHub;
const realPlatform = process.platform;
const onPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });

/** A hub over a line of pictures, a real one unless the test has its own. */
function start(pictures: ConstructorParameters<typeof SessionHub>[0]['pictures'] = realLine()): SessionHub {
  hub = new SessionHub({ config, roots: [realTempDir('pictures-root')], voice: false, pictures });
  return hub;
}
const realLine = () => new Pictures({ config, server: fakeImageServer(sd, config.images) });

beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', join(tempDir('engine-pictures'), 'data'));
  onPlatform('darwin');
  sd = new FakeSd();
  config = { ...structuredClone(DEFAULTS), images: imageParts() };
  start();
});
afterEach(async () => {
  await hub.closeAll();
  onPlatform(realPlatform);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

type Reply = Extract<Frame, { kind: 'reply' }>;
type PicturesFrame = Extract<Frame, { kind: 'pictures' }>;
type PicturesMethod = Extract<Method, `pictures.${string}`>;

const APP: HubClientOptions = { operator: true };
const BROWSER: HubClientOptions = { signIn: 'the laptop', fresh: () => false };
/** A browser within five minutes of a passkey check. */
const CONFIRMED: HubClientOptions = { signIn: 'the laptop', fresh: () => true };

let asked = 0;
function connect(o: HubClientOptions, { maxBinaryBytes = 64 * 1024 * 1024, takesBinary = true } = {}) {
  /** What the client was sent, in order. */
  const got: (Frame | Uint8Array)[] = [];
  const connection = hub.attach(
    {
      send: (frame) => void got.push(frame),
      ...(takesBinary && { sendBinary: (bytes: Uint8Array) => void got.push(bytes), maxBinaryBytes }),
    },
    o,
  );
  const frames = () => got.filter((g): g is Frame => !(g instanceof Uint8Array));
  const askFor = async (method: Method, params: unknown, requestId = `r${++asked}`): Promise<Reply> => {
    const parsed = methodSchemas[method].parse(params);
    await connection.handle({ kind: 'request', requestId, method, params: parsed } as never);
    const reply = frames().findLast((f): f is Reply => f.kind === 'reply' && f.requestId === requestId);
    if (!reply) throw new Error(`no reply to ${method}`);
    return reply;
  };
  /** The result of a request that must not be refused. */
  const want = async <M extends PicturesMethod>(method: M, params: unknown, requestId?: string) => {
    const reply = await askFor(method, params, requestId);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result as unknown as MethodResult<M>;
  };
  const told = () => frames().filter((f): f is PicturesFrame => f.kind === 'pictures');
  return { askFor, want, told, got, frames, detach: connection.detach };
}
type Page = ReturnType<typeof connect>;

const SQUARE = { shape: 'square', quality: 'quick' } as const;
const wanted = (prompt = PROMPT, more: object = {}) => ({ prompt, ...SQUARE, ...more });
const refusal = (reply: Reply) => (reply.ok ? 'ok' : reply.error);
const jobOf = async (page: Page, jobId: string) =>
  (await page.want('pictures.list', {})).jobs.find((j) => j.id === jobId);
const drawnBy = async (page: Page, params = wanted()): Promise<string> => {
  const { jobId } = await page.want('pictures.draw', params);
  return vi.waitFor(async () => {
    const id = (await jobOf(page, jobId))?.picture?.id;
    if (!id) throw new Error('not drawn yet');
    return id;
  });
};
const bytesIn = (frame: Frame) => Buffer.byteLength(JSON.stringify(frame));

describe('who may ask for pictures', () => {
  const ID = '2026-12-29-0123abcd';
  /** Something to ask for with each method. That the table has them all is checked below. */
  const PARAMS: Record<PicturesMethod, unknown> = {
    'pictures.list': {},
    'pictures.draw': wanted(),
    'pictures.again': { id: ID },
    'pictures.stop': { jobId: 'a-job' },
    'pictures.remove': { id: ID },
    'pictures.read': { id: ID, which: 'full' },
  };
  const all = Object.keys(PARAMS) as PicturesMethod[];

  it('has a row here for every method', () => {
    expect([...all].sort()).toEqual(
      Object.keys(methodSchemas)
        .filter((m) => m.startsWith('pictures.'))
        .sort(),
    );
  });

  it.each(all)('%s is for a window of the Quail app alone', async (method) => {
    expect(refusal(await connect(APP).askFor(method, PARAMS[method]))).not.toMatchObject({ code: 'untrusted' });
    // Also on quail web that runs on the owner's Mac, with a passkey check or without.
    for (const browser of [{}, BROWSER, CONFIRMED])
      expect(refusal(await connect(browser).askFor(method, PARAMS[method]))).toEqual({
        code: 'untrusted',
        message: 'Pictures are drawn in the Quail app or the terminal, on the Mac.',
      });
  });

  it('does nothing of what it refuses, and tells a browser of no picture', async () => {
    const app = connect(APP);
    const browsers = [connect({}), connect(BROWSER), connect(CONFIRMED)];
    const id = await drawnBy(app);
    for (const browser of browsers) {
      await browser.askFor('pictures.draw', wanted('another'));
      await browser.askFor('pictures.again', { id });
      await browser.askFor('pictures.remove', { id });
      await browser.askFor('pictures.read', { id, which: 'full' });
    }
    await vi.waitFor(() => expect(app.told().at(-1)?.jobs[0].state).toBe('done'));
    expect(sd.bodies.map(({ prompt }) => prompt)).toEqual([PROMPT]);
    expect(listPictures().map((p) => p.id)).toEqual([id]);
    for (const browser of browsers) {
      expect(browser.told()).toEqual([]);
      expect(browser.got.some((g) => g instanceof Uint8Array)).toBe(false);
      expect(JSON.stringify(browser.got)).not.toContain(id);
    }
  });
});

describe('where pictures are drawn', () => {
  /** What the ready frame of a client offers. */
  function offeredTo(operator: boolean): string[] {
    const posted: Frame[] = [];
    let say: (text: string) => void = () => {};
    const port: FramePort = {
      post: (text) => void posted.push(JSON.parse(text)),
      onMessage: (fn) => {
        say = fn;
      },
      onClose: () => {},
      close: () => {},
    };
    serveChannel(port, hub, { operator });
    const hello = {
      kind: 'hello',
      protocol: { major: 1, minor: 35 },
      client: { name: 't', version: '1' },
      requires: [],
    };
    say(JSON.stringify(hello));
    const [ready] = posted;
    return ready.kind === 'ready' ? ready.capabilities : [];
  }

  it('offers them in the app on a Mac', () => {
    expect(offeredTo(true)).toContain('pictures');
    expect(offeredTo(false)).not.toContain('pictures');
    expect(offeredTo(false)).toContain('assistant');
    expect(hub.capabilities()).not.toContain('pictures');
  });

  it('offers and draws none with the setting off, or on another system', async () => {
    config.images.local = false;
    expect(offeredTo(true)).not.toContain('pictures');
    config.images.local = true;
    onPlatform('linux');
    expect(offeredTo(true)).not.toContain('pictures');
    const app = connect(APP);
    for (const reply of [
      await app.askFor('pictures.draw', wanted()),
      await app.askFor('pictures.again', { id: '2026-12-29-0123abcd' }),
    ])
      expect(refusal(reply)).toMatchObject({
        code: 'unavailable',
        message: expect.stringContaining('Draw pictures on this Mac'),
      });
    expect(sd.starts).toEqual([]);
  });

  it('names the files that are missing', async () => {
    const app = connect(APP);
    expect((await app.want('pictures.list', {})).missing).toEqual([]);
    config.images.model = '/no/such/folder';
    expect((await app.want('pictures.list', {})).missing).toContain('/no/such/folder/vae.safetensors');
  });
});

describe('drawing', () => {
  it('draws from the words as they were typed, and keeps the picture', async () => {
    const app = connect(APP);
    const id = await drawnBy(app, wanted(PROMPT, { shape: 'landscape', quality: 'best' }));
    expect(sd.bodies[0]).toMatchObject({ prompt: PROMPT, width: 1248, height: 832 });
    const list = await app.want('pictures.list', {});
    expect(list).toEqual({
      pictures: listPictures(),
      jobs: [expect.objectContaining({ state: 'done', prompt: PROMPT, picture: listPictures()[0] })],
      missing: [],
      folder: tildify(picturesDir()),
    });
    expect(list.pictures[0]).toMatchObject({ id, shape: 'landscape', quality: 'best' });
  });

  it('draws once for one request id, however often that comes', async () => {
    const app = connect(APP);
    const first = await app.askFor('pictures.draw', wanted(), 'page-1');
    const second = await app.askFor('pictures.draw', wanted(), 'page-1');
    expect(second).toEqual(first);
    const { jobs } = await app.want('pictures.list', {});
    expect(jobs).toHaveLength(1);
    const outcome = await app.askFor('request.outcome', { asked: 'page-1' });
    expect(outcome).toMatchObject({ ok: true, result: { reply: { ok: true, result: { jobId: jobs[0].id } } } });
  });

  it('edits a picture of the library, and names it', async () => {
    const app = connect(APP);
    const from = await drawnBy(app);
    const id = await drawnBy(app, wanted('at night', { from: { picture: from } }));
    expect(sd.bodies[1].ref_images).toEqual([DRAWN.toString('base64')]);
    expect(listPictures().find((p) => p.id === id)).toMatchObject({ from, hasSource: true });
    const gone = await app.askFor('pictures.draw', wanted('x', { from: { picture: '2026-01-01-00000000' } }));
    expect(refusal(gone)).toEqual({ code: 'notFound', message: 'That picture is no longer in the library.' });
  });

  it('edits a picture the page sends, when it is one by its bytes', async () => {
    const app = connect(APP);
    const image = png(40, 24).toString('base64');
    const id = await drawnBy(app, wanted('at night', { from: { image } }));
    expect(sd.bodies[0].ref_images).toEqual([image]);
    const kept = listPictures().find((p) => p.id === id);
    expect(kept).toMatchObject({ hasSource: true });
    expect(kept).not.toHaveProperty('from');
    // The page must not draw one that failed again from its words alone.
    expect((await app.want('pictures.list', {})).jobs[0]).toMatchObject({ isEdit: true });

    const letter = Buffer.from('Dear Ana,').toString('base64');
    expect(refusal(await app.askFor('pictures.draw', wanted('x', { from: { image: letter } })))).toEqual({
      code: 'invalid',
      message: 'That file is not a picture quail can read.',
    });
    expect((await app.want('pictures.list', {})).jobs).toHaveLength(1);
  });

  it('says so when there are no words', async () => {
    const reply = await connect(APP).askFor('pictures.draw', wanted(' \n'));
    expect(refusal(reply)).toEqual({ code: 'invalid', message: 'Say what to draw.' });
  });

  it('draws a picture of the library again, with a new seed', async () => {
    const app = connect(APP);
    const id = await drawnBy(app);
    const { jobId } = await app.want('pictures.again', { id });
    await vi.waitFor(async () => expect((await jobOf(app, jobId))?.state).toBe('done'));
    expect(sd.bodies[1].prompt).toBe(PROMPT);
    expect(sd.bodies[1].seed).not.toBe(sd.bodies[0].seed);
    const gone = await app.askFor('pictures.again', { id: '2026-01-01-00000000' });
    expect(refusal(gone)).toEqual({ code: 'notFound', message: 'That picture is no longer in the library.' });
  });

  it('goes on when the page goes away, and the page that comes back finds it', async () => {
    sd.drawings = [ENDLESS];
    const first = connect(APP);
    const { jobId } = await first.want('pictures.draw', wanted());
    first.detach();
    const second = connect(APP);
    await vi.waitFor(async () => expect((await jobOf(second, jobId))?.progress?.step).toBe(3));
    expect(await jobOf(second, jobId)).toMatchObject({
      state: 'drawing',
      progress: { stage: 'drawing', steps: 8, preview: PREVIEW.toString('base64') },
    });
    expect(await second.want('pictures.stop', { jobId })).toEqual({ stopped: true });
    await vi.waitFor(async () => expect((await jobOf(second, jobId))?.state).toBe('stopped'));
    expect(await second.want('pictures.stop', { jobId })).toEqual({ stopped: false });
    expect(await second.want('pictures.stop', { jobId: 'no such job' })).toEqual({ stopped: false });
    expect(listPictures()).toEqual([]);
  });

  it('removes a picture', async () => {
    const app = connect(APP);
    const id = await drawnBy(app);
    expect(await app.want('pictures.remove', { id })).toEqual({ removed: true });
    expect(await app.want('pictures.remove', { id })).toEqual({ removed: false });
    expect((await app.want('pictures.list', {})).pictures).toEqual([]);
  });

  it('ends with the hub, and tells nobody any more', async () => {
    sd.drawings = [ENDLESS];
    const app = connect(APP);
    await app.want('pictures.draw', wanted());
    await vi.waitFor(() => expect(app.told().at(-1)?.jobs[0].state).toBe('drawing'));
    const before = app.told().length;
    await hub.closeAll();
    expect(sd.child.isGone).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, PICTURE_FRAME_EVERY_MS + 100));
    expect(app.told()).toHaveLength(before);
    expect(refusal(await app.askFor('pictures.draw', wanted()))).toMatchObject({ code: 'unavailable' });
  });
});

describe('reading a picture', () => {
  it('sends the reply and then the bytes, to the one who asked', async () => {
    const [app, other] = [connect(APP), connect(APP)];
    const id = await drawnBy(app);
    for (const which of ['full', 'thumb'] as const) {
      const { imageId, bytes, mime } = await app.want('pictures.read', { id, which });
      const picture = app.got.at(-1);
      expect(app.got.at(-2)).toMatchObject({ kind: 'reply', ok: true, result: { imageId, bytes, mime } });
      expect(picture).toBeInstanceOf(Uint8Array);
      expect((picture as Uint8Array).byteLength).toBe(bytes);
      expect(imageId).toMatch(/^[0-9a-f]{32}$/);
      if (which === 'full') expect([mime, DRAWN.equals(picture as Uint8Array)]).toEqual(['image/png', true]);
    }
    expect(other.got.some((g) => g instanceof Uint8Array)).toBe(false);
  });

  it('says why there is none', async () => {
    const app = connect(APP);
    const id = await drawnBy(app);
    const gone = { id: '2026-01-01-00000000', which: 'full' };
    expect(refusal(await app.askFor('pictures.read', gone))).toMatchObject({ code: 'notFound' });
    const small = connect(APP, { maxBinaryBytes: 10 });
    expect(refusal(await small.askFor('pictures.read', { id, which: 'full' }))).toMatchObject({ code: 'tooLarge' });
    const none = connect(APP, { takesBinary: false });
    expect(refusal(await none.askFor('pictures.read', { id, which: 'full' }))).toMatchObject({ code: 'unavailable' });
  });
});

/** A line that holds what the test puts in it. */
function heldLine(jobs: Job[]) {
  const watchers = new Set<() => void>();
  const line = {
    jobs: vi.fn(() => jobs),
    watch: (fn: () => void) => {
      watchers.add(fn);
      return () => void watchers.delete(fn);
    },
    draw: vi.fn(),
    again: vi.fn(),
    stop: vi.fn(),
    close: vi.fn(),
  };
  const now = (...next: Job[]) => {
    jobs = next;
    for (const fn of watchers) fn();
  };
  return { line, now };
}
const job = (over: Partial<Job> = {}): Job => ({ id: 'j1', prompt: 'a', ...SQUARE, state: 'waiting', ...over });
const picture = (n: number, prompt: string): Picture => ({
  ...{ id: `2026-12-29-${n.toString(16).padStart(8, '0')}`, prompt, ...SQUARE },
  ...{ width: 1024, height: 1024, seed: n, at: n, ms: 60_000 },
});

describe('the frame', () => {
  it('goes out twice a second at most, and always at the end of a job', async () => {
    vi.useFakeTimers();
    const { line, now } = heldLine([]);
    await hub.closeAll();
    start(line);
    const app = connect(APP);
    for (let step = 1; step <= 20; step++) {
      now(job({ state: 'drawing', progress: { stage: 'drawing', step, steps: 21 } }));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(app.told().length).toBeGreaterThan(2);
    expect(app.told().length).toBeLessThanOrEqual(5);
    now(job({ state: 'done', picture: picture(1, 'a') }));
    await vi.advanceTimersByTimeAsync(PICTURE_FRAME_EVERY_MS);
    expect(app.told().at(-1)?.jobs).toEqual([job({ state: 'done', picture: picture(1, 'a') })]);
    const count = app.told().length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(app.told()).toHaveLength(count);
    for (const frame of app.told()) expect(frameSchema.parse(frame)).toEqual(frame);
  });

  it('is not made when no window of the app is there to hear it', async () => {
    vi.useFakeTimers();
    const { line, now } = heldLine([]);
    await hub.closeAll();
    start(line);
    connect(BROWSER);
    const app = connect(APP);
    app.detach();
    now(job());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(line.jobs).not.toHaveBeenCalled();
    expect(app.told()).toEqual([]);
  });

  it('shows a picture that a conversation of this process has drawn', async () => {
    const line = realLine();
    await hub.closeAll();
    start(line);
    const app = connect(APP);
    // What generate_image and /image do.
    await line.draw(wanted('from a conversation')).done;
    await vi.waitFor(() =>
      expect(app.told().at(-1)?.jobs).toMatchObject([{ state: 'done', prompt: 'from a conversation' }]),
    );
  });
});

describe('what one frame has room for', () => {
  /** Characters that take the most bytes: six for each in JSON. */
  const LONGEST = '\u0001'.repeat(PICTURE_LIMITS.promptChars);
  const TOO_LONG = '\u0001'.repeat(2_000_000);

  /** Puts pictures in the library without drawing them. */
  function fill(count: number, prompt: string): void {
    mkdirSync(picturesDir(), { recursive: true });
    for (let n = 0; n < count; n++) {
      const one = picture(n, prompt);
      writeFileSync(join(picturesDir(), `${one.id}.png`), '');
      writeFileSync(join(picturesDir(), `${one.id}.json`), JSON.stringify(one));
    }
  }
  const ats = (pictures: { at: number }[]) => pictures.map(({ at }) => at);

  it('holds the newest of 2,000 pictures, and says that there are more', async () => {
    fill(2000, 'a barn owl '.repeat(100));
    const app = connect(APP);
    const list = await app.want('pictures.list', {});
    expect(bytesIn(app.frames().at(-1) as Frame)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(list.more).toBe(true);
    expect(list.pictures.length).toBeGreaterThan(500);
    expect(ats(list.pictures)).toEqual(list.pictures.map((_, i) => 1999 - i));
  });

  it('holds all of them when there is room, and then says nothing of more', async () => {
    fill(20, 'a barn owl');
    const list = await connect(APP).want('pictures.list', {});
    expect(list.pictures).toHaveLength(20);
    expect(list).not.toHaveProperty('more');
  });

  it('holds the drawing and those that wait before those that ended, however long their words are', async () => {
    const preview = 'iVBORw0KGgo'.repeat(5000);
    const ended = Array.from({ length: 50 }, (_, n) =>
      job({ id: `ended-${n}`, prompt: LONGEST, state: 'done', picture: picture(n, LONGEST) }),
    );
    const drawing = job({ id: 'now', prompt: LONGEST, state: 'drawing', progress: { stage: 'drawing', preview } });
    const { line, now } = heldLine([]);
    await hub.closeAll();
    start(line);
    const app = connect(APP);
    fill(50, LONGEST);
    now(drawing, job({ id: 'next', prompt: LONGEST }), ...ended);
    await vi.waitFor(() => expect(app.told()).toHaveLength(1));
    const [frame] = app.told();
    expect(bytesIn(frame)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(frame.jobs.slice(0, 3).map(({ id }) => id)).toEqual(['now', 'next', 'ended-0']);
    expect(frame.jobs[0].progress?.preview).toBe(preview);
    expect(frame.jobs[0]).not.toHaveProperty('promptCut');

    const list = await app.want('pictures.list', {});
    expect(list.jobs).toEqual(frame.jobs);
    expect(list.more).toBe(true);
    expect(ats(list.pictures)[0]).toBe(49);
    expect(bytesIn(app.frames().at(-1) as Frame)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  });

  it('cuts words that no frame could hold, and says so', async () => {
    const { line, now } = heldLine([]);
    await hub.closeAll();
    start(line);
    const app = connect(APP);
    fill(1, TOO_LONG);
    now(job({ state: 'done', prompt: TOO_LONG, picture: picture(0, TOO_LONG) }));
    const { jobs, pictures } = await app.want('pictures.list', {});
    for (const one of [jobs[0], jobs[0].picture, pictures[0]])
      expect(one).toMatchObject({ prompt: LONGEST, promptCut: true });
    expect(bytesIn(app.frames().at(-1) as Frame)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  });

  it('leaves out a preview that is no small one', async () => {
    const { line, now } = heldLine([]);
    await hub.closeAll();
    start(line);
    const app = connect(APP);
    now(
      job({
        state: 'drawing',
        progress: { stage: 'drawing', step: 1, steps: 8, preview: 'A'.repeat(MAX_FRAME_BYTES) },
      }),
    );
    const { jobs } = await app.want('pictures.list', {});
    expect(jobs[0].progress).toEqual({ stage: 'drawing', step: 1, steps: 8 });
  });
});

describe('the shapes', () => {
  it('are those of the line and the library', () => {
    type Listed = MethodResult<'pictures.list'>;
    expectTypeOf<Picture>().toExtend<Listed['pictures'][number]>();
    expectTypeOf<Job>().toExtend<Listed['jobs'][number]>();
    expectTypeOf<PicturesFrame['jobs']>().toEqualTypeOf<Listed['jobs']>();
  });
});
