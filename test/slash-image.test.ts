import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHost } from '../src/engine/host';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { listPictures, picturePath } from '../src/images/library';
import { Pictures } from '../src/images/pictures';
import { replay } from '../src/interaction/reduce';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { parseImageArgs } from '../src/interaction/slash/image';
import { createSession } from '../src/modes';
import { closeDb, loadSessionById } from '../src/store/db';
import { App, type AppProps } from '../src/ui/app';
import type * as surfaces from '../src/util/surface';
import { FakeOllama } from './fake-ollama';
import { ENDLESS, FakeSd, fakeImageServer } from './fake-sd';
import { NO_LOCAL_SERVER, realTempDir, tempDir, watchWrites } from './helpers';
import { png } from './picture-files';

/** /image, with a picture server of its own. What the parts under it do is images-draw's and images-pictures'. */
const mac = vi.hoisted(() => ({ pictures: undefined as unknown, surface: 'terminal' }));
vi.mock('../src/images/pictures', async (original) => ({
  ...(await original<typeof import('../src/images/pictures')>()),
  picturesOf: () => mac.pictures,
}));
vi.mock('../src/util/surface', async (original) => ({
  ...(await original<typeof surfaces>()),
  surface: () => mac.surface,
}));

/** Everything a prompt may have in it that something on the way could take for its own. */
const AWKWARD = '--weird "quoted" \'one\'\n> a line, `code` $HOME  two spaces\n🦉 @nobody and me@no.png — é';
const UNSEEN = 'The chat model hasn’t seen this picture or its description.';

const fake = new FakeOllama();
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
let sd: FakeSd;
let pictures: Pictures;
let cwd: string;
let config: Config;

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  const data = tempDir('slash-image');
  vi.stubEnv('QUAIL_DATA_DIR', join(data, 'data'));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(data, 'config'));
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  cwd = realTempDir('slash-image-cwd');
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  config = {
    ...structuredClone(DEFAULTS),
    ...{ host: fake.host, models, grounding: 'off', checkpoints: false, local: NO_LOCAL_SERVER },
    memory: { ...DEFAULTS.memory, capture: 'off' },
  };
  sd = new FakeSd();
  pictures = new Pictures({ config, server: fakeImageServer(sd) });
  mac.pictures = pictures;
  mac.surface = 'terminal';
});
afterEach(async () => {
  pictures.close();
  await fake.idle();
  fake.reset();
  closeDb();
  if (platform) Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
});

async function until(check: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('what /image is asked', () => {
  const PLAIN = { shape: 'square', quality: 'quick' };
  const parsed = (args: string, there: string[] = []) => parseImageArgs(args, (path) => there.includes(path));

  it('is the words as typed, less the white space around them', () => {
    expect(parsed('  a barn owl  in flight,\n\n at dusk \n')).toEqual({
      ...PLAIN,
      prompt: 'a barn owl  in flight,\n\n at dusk',
    });
    expect(parsed(AWKWARD)).toEqual({ ...PLAIN, prompt: AWKWARD });
    expect(parsed('   ')).toEqual({ ...PLAIN, prompt: '' });
  });

  it('takes options only before the first word', () => {
    expect(parsed('--best --portrait an owl')).toEqual({ quality: 'best', shape: 'portrait', prompt: 'an owl' });
    expect(parsed('--landscape\n--best an owl')).toEqual({ quality: 'best', shape: 'landscape', prompt: 'an owl' });
    expect(parsed('--portrait --square an owl')).toEqual({ ...PLAIN, prompt: 'an owl' });
    expect(parsed('an owl --best')).toEqual({ ...PLAIN, prompt: 'an owl --best' });
    expect(parsed('--bestial --best')).toEqual({ ...PLAIN, prompt: '--bestial --best' });
    expect(parsed('--wide --best an owl')).toEqual({ ...PLAIN, prompt: '--wide --best an owl' });
    expect(parsed('--best')).toEqual({ ...PLAIN, quality: 'best', prompt: '' });
  });

  it('takes a quality and a size together', () => {
    expect(parsed('--max --4mp an owl')).toEqual({ ...PLAIN, quality: 'max', megapixels: 4, prompt: 'an owl' });
    expect(parsed('--2mp --quick an owl')).toEqual({ ...PLAIN, megapixels: 2, prompt: 'an owl' });
    expect(parsed('--8mp an owl')).toEqual({ ...PLAIN, prompt: '--8mp an owl' });
  });

  it('ends the options at --', () => {
    expect(parsed('--best -- --portrait of an owl')).toEqual({
      ...{ quality: 'best', shape: 'square' },
      prompt: '--portrait of an owl',
    });
    expect(parsed('-- -- x')).toEqual({ ...PLAIN, prompt: '-- x' });
  });

  it('cuts out the first @path that is a picture, and leaves every other @ in the words', () => {
    expect(parsed('@photo.jpg make it night', ['photo.jpg'])).toEqual({
      ...{ ...PLAIN, file: 'photo.jpg' },
      prompt: 'make it night',
    });
    expect(parsed('--best make @me look like @photo.jpg, with @b.png', ['photo.jpg', 'b.png'])).toEqual({
      ...{ shape: 'square', quality: 'best', file: 'photo.jpg' },
      prompt: 'make @me look like, with @b.png',
    });
    expect(parsed('make @a.png\nblue', ['a.png']).prompt).toBe('make\nblue');
    expect(parsed('a sign for me@a.png', ['a.png'])).toEqual({ ...PLAIN, prompt: 'a sign for me@a.png' });
  });

  it('reads a path with a space in it, in quotation marks or escaped', () => {
    for (const written of ['@"a b.png"', '@a\\ b.png'])
      expect(parsed(`make ${written} blue`, ['a b.png'])).toEqual({ ...PLAIN, file: 'a b.png', prompt: 'make blue' });
    expect(parsed('say @"a b" and @"', [])).toEqual({ ...PLAIN, prompt: 'say @"a b" and @"' });
  });

  it('finds the picture whatever stands right beside its name', () => {
    const asked = (words: string) => parsed(words, ['photo.png']);
    const changed = (prompt: string) => ({ ...PLAIN, file: 'photo.png', prompt });
    expect(asked('make @photo.png’s sky blue')).toEqual(changed('make ’s sky blue'));
    expect(asked("make @photo.png's sky blue")).toEqual(changed("make 's sky blue"));
    expect(asked('(@photo.png) at night')).toEqual(changed('() at night'));
    expect(asked('make this (@photo.png) blue')).toEqual(changed('make this () blue'));
    // Option+space, which is easily typed by accident.
    expect(asked('@photo.png\u00a0make it night')).toEqual(changed('make it night'));
    expect(asked('make\u00a0@photo.png blue')).toEqual(changed('make blue'));
    // macOS puts such a space in a screenshot's name.
    const shot = 'Shot 3.04\u202fPM.png';
    expect(parsed('@Shot\\ 3.04\u202fPM.png make it night', [shot])).toMatchObject({
      file: shot,
      prompt: 'make it night',
    });
    // Another file, not this one with something after it.
    expect(asked('a label for @photo.png.bak')).toEqual({ ...PLAIN, prompt: 'a label for @photo.png.bak' });
  });

  it('takes the comma that the cut leaves at the start with it, and nothing else', () => {
    const words = (args: string) => parsed(args, ['photo.png']).prompt;
    expect(words('@photo.png, make it night, please')).toBe('make it night, please');
    expect(words('@photo.png , make it night')).toBe('make it night');
    expect(words('--best @photo.png: make it night')).toBe(': make it night');
    expect(words('make it night, as in @photo.png, please')).toBe('make it night, as in, please');
    expect(parsed(', make it night').prompt).toBe(', make it night');
  });

  it('says which @name looks like a picture and isn’t there', () => {
    expect(parsed('@"a b.png" at night').missing).toBe('a b.png');
    expect(parsed("make @no.png's sky blue").missing).toBe('no.png');
    expect(parsed('(@no.JPG) at night').missing).toBe('no.JPG');
    expect(parsed('make @a.png look like @no.png', ['a.png']).missing).toBe('no.png');
    expect(parsed('a sign for me@no.png and @nobody and @readme.md')).not.toHaveProperty('missing');
  });

  it('takes a dropped or pasted path for the picture only where one is written so', () => {
    const there = ['/in/a b.png', '/in/c.png', 'c.png'];
    const dropped = (args: string) => parseImageArgs(args, (path) => there.includes(path), { barePaths: true });
    for (const written of ["'/in/a b.png'", '"/in/a b.png"', '/in/a\\ b.png'])
      expect(dropped(`make ${written} blue`)).toEqual({ ...PLAIN, file: '/in/a b.png', prompt: 'make blue' });
    expect(dropped('/in/c.png, make it night')).toEqual({ ...PLAIN, file: '/in/c.png', prompt: 'make it night' });
    // A name in the words, and a path to nothing, are words.
    for (const words of ['a sign that says c.png', 'a sign that says /in/no.png'])
      expect(dropped(words)).toEqual({ ...PLAIN, prompt: words });
    expect(parsed('/in/c.png at night', there)).toEqual({ ...PLAIN, prompt: '/in/c.png at night' });
    expect(dropped('make @c.png like /in/c.png')).toEqual({ ...PLAIN, file: 'c.png', prompt: 'make like /in/c.png' });
  });
});

/** Runs /image against a front end that waits for the picture, and returns what it said. */
async function typed(args: string, over: Partial<CommandHost> = {}) {
  const said: string[] = [];
  const notices: [string, string | undefined][] = [];
  const steps: string[] = [];
  const stop = new AbortController();
  const settings = { rules: { deny: ['read_file(private/**)'], ask: [], allow: [] } };
  const host = {
    ...{ atThisMachine: true, busy: () => false },
    session: () => ({ config, cwd, settings, retrySettings: () => {} }),
    say: (text: string) => said.push(text),
    notice: (text: string, tone?: string) => notices.push([text, tone]),
    working: (_: string, run: (signal: AbortSignal, tell: (words: string) => void) => Promise<unknown>) =>
      run(stop.signal, (words) => steps.push(words)),
    ...over,
  } as unknown as CommandHost;
  const ran = runCommand(host, `/image ${args}`);
  return { ran: ran.then((how) => expect(how).toBe('ran')), stop, said, notices, steps };
}
async function done(args: string, over: Partial<CommandHost> = {}) {
  const at = await typed(args, over);
  await at.ran;
  return at;
}

describe('/image', () => {
  it('draws the words as typed, says how far it is, and where the picture is', async () => {
    const { said, notices, steps } = await done(AWKWARD);
    expect(sd.bodies.map((b) => b.prompt)).toEqual([AWKWARD]);
    expect(steps).toContain('Drawing, step 3 of 8');
    const [picture] = listPictures();
    expect(picture.prompt).toBe(AWKWARD);
    const file = pathToFileURL(picturePath(picture.id)!).href;
    expect(said).toEqual([`The picture is ready: <${file}>\n\n${UNSEEN}`]);
    expect(notices).toEqual([]);
  });

  it('edits a picture, also one that is kept secret, without a question', async () => {
    mkdirSync(join(cwd, '.ssh'));
    writeFileSync(join(cwd, '.ssh', 'a.png'), png(40, 24));
    const { notices } = await done('--landscape @.ssh/a.png make it night');
    expect(notices).toEqual([]);
    expect(sd.bodies[0]).toMatchObject({ prompt: 'make it night', ref_images: [png(40, 24).toString('base64')] });
  });

  it('refuses a picture that a deny rule covers', async () => {
    mkdirSync(join(cwd, 'private'));
    writeFileSync(join(cwd, 'private', 'a.png'), png(40, 24));
    const { notices } = await done('@private/a.png make it night');
    expect(notices).toEqual([[expect.stringMatching(/^private\/a\.png .*deny rule/), 'warn']]);
    expect(pictures.jobs()).toEqual([]);
  });

  it('says what to type when there are no words', async () => {
    writeFileSync(join(cwd, 'a.png'), png(40, 24));
    expect((await done('')).notices).toEqual([['Say what to draw: /image a barn owl in flight, at dusk', 'warn']]);
    expect((await done('--best')).notices).toEqual([[expect.stringMatching(/^Say what to draw/), 'warn']]);
    for (const none of ['@a.png', '@a.png.', '(@a.png)', '@a.png, …!'])
      expect((await done(none)).notices, none).toEqual([[expect.stringMatching(/^Say what to change/), 'warn']]);
    expect(pictures.jobs()).toEqual([]);
    await done('@a.png 🌙');
    expect(pictures.jobs()).toMatchObject([{ prompt: '🌙' }]);
  });

  it('draws nothing for an @name of a picture that isn’t there', async () => {
    const { notices } = await done('make @no.png’s sky blue');
    expect(notices).toEqual([['There is no picture at no.png. Check the name, or leave out the @.', 'warn']]);
    expect(pictures.jobs()).toEqual([]);
  });

  describe('with a picture attached', () => {
    const attached = (...pictures: Buffer[]) => pictures.map((bytes) => bytes.toString('base64'));
    const [first, second] = [png(40, 24), png(24, 40)];

    it('edits it', async () => {
      const { notices } = await done('make it night', { images: attached(first) });
      expect(notices).toEqual([]);
      expect(sd.bodies).toMatchObject([{ prompt: 'make it night', ref_images: attached(first) }]);
    });

    it('edits the first of several, and says that it takes one', async () => {
      const { notices } = await done('make it night', { images: attached(first, second) });
      expect(notices).toEqual([['/image takes one picture, so it changes the first one attached.', 'info']]);
      expect(sd.bodies).toMatchObject([{ ref_images: attached(first) }]);
    });

    it('refuses what it can’t take, to who typed it', async () => {
      writeFileSync(join(cwd, 'a.png'), png(40, 24));
      const why = async (args: string, images: string[]) => {
        const refuse = vi.fn();
        const { notices, said } = await done(args, { images, refuse, showDrawing: vi.fn() });
        expect([notices, said]).toEqual([[], []]);
        return refuse.mock.calls;
      };
      expect(await why('?', attached(first))).toEqual([
        ['Say what to change in the picture: /image make it a moonlit night'],
      ]);
      expect(await why('make it like @a.png', attached(first))).toEqual([
        ['/image takes one picture: the attached one, or the one after the @. Take one of them away.'],
      ]);
      expect(await why('make it night', attached(Buffer.from('no picture')))).toEqual([
        ['That file is not a picture quail can read.'],
      ]);
      expect(pictures.jobs()).toEqual([]);
    });
  });

  it('is refused in a browser, away from a Mac and with the setting off', async () => {
    const onTheMac = [['Pictures are drawn in the Quail app or the terminal, on the Mac.', 'warn']];
    expect((await done('an owl', { atThisMachine: false })).notices).toEqual(onTheMac);
    expect((await done('an owl', { atThisMachine: undefined })).notices).toEqual(onTheMac);
    mac.surface = 'web';
    expect((await done('an owl')).notices).toEqual(onTheMac);
    mac.surface = 'terminal';
    config.images = { ...config.images, local: false };
    expect((await done('an owl')).notices).toEqual([[expect.stringContaining('images.local'), 'warn']]);
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect((await done('an owl')).notices).toEqual([[expect.stringMatching(/Mac.*this computer is not one/), 'warn']]);
    expect(pictures.jobs()).toEqual([]);
  });

  it('waits for no turn to end where it would hold the conversation: it says so', async () => {
    const { notices } = await done('an owl', { busy: () => true });
    expect(notices).toEqual([[expect.stringMatching(/^\/image has to wait until quail is done/), 'warn']]);
    expect(pictures.jobs()).toEqual([]);
  });

  it('stops with the front end’s signal', async () => {
    sd.drawings.push(ENDLESS);
    const { ran, stop, said, notices, steps } = await typed('an owl');
    await until(() => steps.includes('Drawing, step 3 of 8'), 'the third step');
    stop.abort();
    await ran;
    expect(said).toEqual([]);
    expect(notices).toEqual([[expect.stringMatching(/^Stopped the drawing/), 'info']]);
    expect(pictures.jobs()).toMatchObject([{ state: 'stopped' }]);
    expect(listPictures()).toEqual([]);
  });

  it('says why a picture was not drawn, without its words', async () => {
    sd.drawings.push([{ status: 'failed', error: 'out of memory' }]);
    const { said, notices } = await done('a secret owl');
    expect(said).toEqual([]);
    expect(notices).toEqual([[expect.stringMatching(/out of memory/), 'error']]);
    expect(notices[0][0]).not.toContain('secret');
  });

  it('only says which drawing it is where the front end draws it itself', async () => {
    sd.drawings.push(ENDLESS);
    const showDrawing = vi.fn();
    const { said, notices } = await done('an owl', { showDrawing, busy: () => true });
    expect(showDrawing).toHaveBeenCalledExactlyOnceWith(pictures.jobs()[0].id);
    expect([said, notices]).toEqual([[], []]);
  });
});

describe('/image from a client of the engine', () => {
  type Request = Extract<Frame, { kind: 'request' }>;
  /** An engine with one chat open in it: the hub, as in the app's window (`operator`) or a browser, or the helper. */
  async function chat(kind: 'app' | 'browser' | 'helper') {
    const frames: Frame[] = [];
    const send = (f: Frame) => void frames.push(f);
    const hub = kind === 'helper' ? undefined : new SessionHub({ config, roots: [cwd] });
    const host = hub ? undefined : new SessionHost({ config, send });
    const conn = hub?.attach({ send }, { operator: kind === 'app' });
    let n = 0;
    const request = async (method: string, params: object) => {
      const requestId = `r${++n}`;
      await (conn ?? host)!.handle({ kind: 'request', requestId, method, params } as Request);
      return frames.find((f) => f.kind === 'reply' && f.requestId === requestId) as {
        ok: boolean;
        result: Record<string, unknown>;
        error?: { code: string; message: string };
      };
    };
    const { sessionId } = (await request('session.open', { cwd, mode: 'chat' })).result as { sessionId: string };
    const controllers = () => frames.flatMap((f) => (f.kind === 'event' && f.controller ? [f.controller] : []));
    const outputs = () => controllers().filter((c) => c.kind === 'command.output');
    const notices = () => frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'notice' ? [f.event] : []));
    const invoke = (line: string, images?: string[]) =>
      request('command.invoke', { sessionId, line, ...(images && { images }) });
    const say = async (text: string) => {
      const ended = () => controllers().filter((c) => c.kind === 'turn.ended').length;
      const before = ended();
      await request('turn.submit', { sessionId, text });
      await until(() => ended() > before, 'the turn');
      await fake.idle();
    };
    const close = () => (hub ?? host)!.closeAll();
    return { sessionId, frames, controllers, outputs, notices, request, invoke, say, close };
  }

  it('answers the app at once with the drawing, and leaves the conversation free and as it was', async () => {
    const at = await chat('app');
    await at.say('hello');
    const before = loadSessionById(at.sessionId);
    expect(before?.messages.length).toBeGreaterThan(0);
    sd.drawings.push(ENDLESS);
    expect((await at.invoke(`/image ${AWKWARD}`)).ok).toBe(true);
    const [job] = pictures.jobs();
    expect(job.prompt).toBe(AWKWARD);
    expect(at.outputs()).toEqual([{ kind: 'command.output', markdown: expect.any(String), drawing: job.id }]);
    expect(JSON.stringify(at.outputs())).not.toContain('weird');

    // It is still drawn while the conversation goes on, and the model hears nothing of it.
    await at.say('and now?');
    expect(['waiting', 'drawing']).toContain(pictures.jobs()[0].state);
    expect(JSON.stringify(fake.requests)).not.toContain('weird');
    const after = loadSessionById(at.sessionId);
    expect(after?.title).toBe(before?.title);
    expect(after?.messages.slice(0, before?.messages.length)).toEqual(before?.messages);
    expect(JSON.stringify(after)).not.toContain('weird');
    await at.close();
  });

  it('edits the picture that the app sends with it, which goes nowhere else', async () => {
    const at = await chat('app');
    const picture = png(40, 24).toString('base64');
    expect((await at.invoke('/image make it night', [picture])).ok).toBe(true);
    await until(() => sd.bodies.length > 0, 'the drawing');
    expect(sd.bodies).toMatchObject([{ prompt: 'make it night', ref_images: [picture] }]);
    expect(JSON.stringify(at.frames)).not.toContain(picture);
    expect(JSON.stringify(loadSessionById(at.sessionId) ?? {})).not.toContain(picture);
    await at.close();
  });

  it('is offered to the app and not to a browser, which is refused', async () => {
    const names = async (at: Awaited<ReturnType<typeof chat>>) => {
      const { commands } = (await at.request('command.list', {})).result as { commands: { name: string }[] };
      return commands.map((c) => c.name);
    };
    const app = await chat('app');
    expect(await names(app)).toContain('/image');
    await app.close();
    const page = await chat('browser');
    expect(await names(page)).not.toContain('/image');
    // As a refusal, so the page puts the words and the picture back in the box.
    for (const images of [undefined, [png(40, 24).toString('base64')]])
      expect((await page.invoke('/image an owl', images)).error).toEqual({
        code: 'invalid',
        message: 'Pictures are drawn in the Quail app or the terminal, on the Mac.',
      });
    expect(page.notices()).toEqual([]);
    expect(page.outputs()).toEqual([]);
    expect(pictures.jobs()).toEqual([]);
    await page.close();
  });

  it('says where the picture is to the helper’s client, which has no page for it, and shows quail working', async () => {
    const at = await chat('helper');
    await at.invoke('/image an owl');
    expect(at.outputs()).toEqual([{ kind: 'command.output', markdown: expect.stringContaining(UNSEEN) }]);
    const busy = at.controllers().flatMap((c) => (c.kind === 'status.changed' && 'busy' in c ? [c.busy] : []));
    expect(busy).toContain(true);
    expect(busy.at(-1)).toBe(false);
    await at.close();
  });

  it('keeps the drawing on the block a client folds the output to', () => {
    const output = (drawing?: string) =>
      replay([{ seq: 1, controller: { kind: 'command.output', markdown: 'Drawing.', ...(drawing && { drawing }) } }])
        .blocks[0];
    expect(output('job-1')).toMatchObject({ kind: 'output', markdown: 'Drawing.', drawing: 'job-1' });
    expect(output()).not.toHaveProperty('drawing');
  });
});

describe('/image in the running terminal app', { timeout: 30_000 }, () => {
  function open(more: Partial<AppProps> = {}) {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const stdout = Object.assign(new PassThrough(), { columns: 160, rows: 40 }) as unknown as NodeJS.WriteStream;
    let frame = '';
    watchWrites(stdout, (chunk) => {
      frame = chunk;
    });
    const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
    const app = render(createElement(App, { session, version: 'test', showBanner: false, ...more }), {
      ...{ stdin, stdout, debug: true, patchConsole: false, exitOnCtrlC: false },
    });
    const last = () => frame.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    const type = async (line: string) => {
      stdin.write(line);
      await until(() => last().includes(line), line);
      stdin.write('\r');
    };
    return { app, session, stdin, last, type };
  }

  it('shows the step it is at, stops on Esc, and then sends what was typed meanwhile', async () => {
    fake.responder = () => ({ content: 'Hello back.' });
    sd.drawings.push(ENDLESS);
    const { app, session, stdin, last, type } = open();
    await type('/image a snowy owl');
    await until(() => /Drawing, step 3 of 8… \(.*esc to interrupt/.test(last()), 'the third step');
    await type('hello there');
    expect(fake.requests).toEqual([]);
    stdin.write('\x1b');
    await until(() => last().includes('Stopped the drawing'), 'the stop');
    await until(() => last().includes('Hello back.'), 'the queued message');
    expect(JSON.stringify(fake.requests)).not.toContain('snowy');
    expect(JSON.stringify(session.conversation.view.messages)).not.toContain('snowy');
    app.unmount();
  });

  it('edits a picture whose path was dropped in or pasted with ctrl+v', async () => {
    writeFileSync(join(cwd, 'pasted.png'), png(40, 24));
    const { app, last, type } = open();
    await type(`/image ${join(cwd, 'pasted.png')} make it night`);
    await until(() => last().includes(UNSEEN), 'the picture');
    expect(sd.bodies).toMatchObject([{ prompt: 'make it night', ref_images: [png(40, 24).toString('base64')] }]);
    app.unmount();
  });

  it('runs as the first prompt of the command line, which the model never hears', async () => {
    const { app, session, last } = open({ initialPrompt: { text: '/image a snowy owl', own: {} } });
    await until(() => last().includes(UNSEEN), 'the picture');
    expect(sd.bodies).toMatchObject([{ prompt: 'a snowy owl' }]);
    expect(fake.requests).toEqual([]);
    expect(session.conversation.view.messages).toEqual([]);
    app.unmount();
  });

  it('ends with the file, and the conversation has nothing of it', async () => {
    const { app, session, last, type } = open();
    const { title } = session;
    await type('/image a snowy owl');
    await until(() => last().includes(UNSEEN), 'the picture');
    expect(last()).toContain(pathToFileURL(picturePath(listPictures()[0].id)!).href);
    expect(session.conversation.view.messages).toEqual([]);
    expect(session.title).toBe(title);
    expect(loadSessionById(session.id)).toBeFalsy();
    app.unmount();
  });
});
