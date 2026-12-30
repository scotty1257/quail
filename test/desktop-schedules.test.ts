import { EventEmitter } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { type Config, DEFAULTS } from '../src/config';
import { type FramePort, serveChannel } from '../src/engine/channel';
import { type DataContext, serveData } from '../src/engine/data';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import { PROTOCOL, SCHEDULE_LIMITS } from '../src/engine/protocol/version';
import { takeLock } from '../src/schedule/files';
import { manageSchedules } from '../src/schedule/manage';
import * as store from '../src/store/db';
import { listSchedules, noteEnded, noteStarted } from '../src/store/schedules';
import { serveSocket } from '../src/web/wschannel';
import { type FakeLaunchd, fakeLaunchd } from './fake-launchd';
import { NO_LOCAL_SERVER, tempDir } from './helpers';

/*
 * The scheduled questions of the app's settings page (protocol 1.30). One makes a launchd agent that runs quail later,
 * by itself, so the engine lets only the desktop app on this Mac see or change them, whatever another client sends.
 */

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type Reply = { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } };

const ONLY_THE_APP = {
  code: 'untrusted',
  message: 'Scheduled questions can only be seen and changed in the Quail app on your Mac.',
};
/** Every method, with params that would work. */
const REQUESTS: [method: string, params: Record<string, unknown>][] = [
  ['schedules.list', {}],
  ['schedules.add', { when: 'hourly', question: 'news' }],
  ['schedules.run', { id: 1 }],
  ['schedules.remove', { id: 1 }],
];

let launchd: FakeLaunchd;
let mac: NonNullable<DataContext['mac']>;
let platform: PropertyDescriptor | undefined;
let config: Config;
let requests = 0;

beforeEach(() => {
  const data = join(tempDir('desktop-schedules'), 'quail');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  for (const key of ['TINYFISH', 'OLLAMA', 'BRAVE', 'FIRECRAWL', 'OPENROUTER']) vi.stubEnv(`${key}_API_KEY`, '');
  store.closeDb();
  launchd = fakeLaunchd();
  mac = { launchd, program: () => ['/bin/sh', '/bin/cat'] };
  config = { ...structuredClone(DEFAULTS), local: NO_LOCAL_SERVER };
  platform = Object.getOwnPropertyDescriptor(process, 'platform');
  runningOn('darwin');
});
afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  store.closeDb();
});
const runningOn = (value: string) => Object.defineProperty(process, 'platform', { value });

/** The owner made one already, so that a request let through by mistake would show or change it. */
const makeOne = () => manageSchedules(['add', 'daily 8:00', 'My secret?'], config, { ...mac, command: '/schedule' });
const agents = () => (existsSync(launchd.folder) ? readdirSync(launchd.folder) : []);
/** What a refused request must leave as it was. */
const everything = () => JSON.stringify([listSchedules(), agents(), launchd.calls, [...launchd.loaded]]);

function frameOf(method: string, params: Record<string, unknown>, requestId = `r${++requests}`): RequestFrame {
  const decoded = decodeFrame(JSON.stringify({ kind: 'request', requestId, method, params }));
  if (!decoded.ok) throw new Error(`${decoded.code}: ${decoded.message}`);
  return decoded.frame as RequestFrame;
}

/** What the engine answers one client. */
const ask = async (method: string, params: Record<string, unknown>, who: Partial<DataContext> = { operator: true }) =>
  (await serveData(
    { config, cwdOf: () => undefined, isLive: () => false, surface: () => 'web', mac, ...who },
    frameOf(method, params) as Parameters<typeof serveData>[1],
  )) as Reply;
const answer = async (...asked: Parameters<typeof ask>) => {
  const reply = await ask(...asked);
  if (!reply.ok) throw new Error(`${reply.error?.code}: ${reply.error?.message}`);
  return reply.result as Record<string, unknown>;
};
type Row = Record<string, unknown>;
const rows = async () => (await answer('schedules.list', {})).schedules as Row[];

describe.each(REQUESTS)('%s is the desktop app’s alone', (method, params) => {
  beforeEach(() => void makeOne());

  it.each([
    ['another client', { operator: false }],
    ['a client whose transport said nothing', {}],
    // Only `true` itself is the app: anything else a careless caller puts there is not.
    ['one with something else for an answer', { operator: 'true' as never }],
  ])('refuses %s, and does nothing', async (_, who) => {
    const before = everything();
    expect(await ask(method, params, who)).toEqual({ ok: false, error: ONLY_THE_APP });
    expect(everything()).toBe(before);
  });

  it('refuses a browser on `quail web` running on this Mac, however it asks', async () => {
    const hub = new SessionHub({ config, roots: [], voice: false, mac });
    const ws = fakeSocket();
    serveSocket(ws as unknown as WebSocket, hub);
    // A page can call itself what it likes.
    ws.say({ ...HELLO, client: { name: 'quail-desktop', version: '1' } });
    const before = everything();
    ws.say({ kind: 'request', requestId: 'plain', method, params });
    expect(await ws.reply('plain')).toMatchObject({ ok: false, error: ONLY_THE_APP });
    // Neither a frame nor its params have a place to claim it.
    for (const [requestId, extra] of [
      ['frame', { operator: true }],
      ['params', { params: { ...params, operator: true } }],
    ] as const) {
      ws.say({ kind: 'request', requestId, method, params, ...extra });
      expect(await ws.reply(requestId)).toMatchObject({ ok: false, error: { code: 'invalid' } });
    }
    expect(everything()).toBe(before);
    expect(JSON.stringify(ws.sent)).not.toContain('My secret?');
    await hub.closeAll();
  });

  it('answers the app’s own window', async () => {
    const hub = new SessionHub({ config, roots: [], voice: false, mac });
    const app = memoryPort();
    serveChannel(app.port, hub, { operator: true });
    app.say(HELLO);
    app.say({ kind: 'request', requestId: 'r', method, params });
    expect(await app.reply('r')).toMatchObject({ ok: true });
    await hub.closeAll();
  });
});

describe('on a computer without launchd', () => {
  it('says that there are none, so the page offers no section, and refuses the rest', async () => {
    runningOn('linux');
    expect(await answer('schedules.list', {})).toEqual({ schedules: null, examples: [] });
    for (const [method, params] of REQUESTS.slice(1)) {
      expect(await ask(method, params)).toMatchObject({
        ok: false,
        error: { code: 'unavailable', message: expect.stringMatching(/^Schedules run on a Mac/) },
      });
    }
    expect(listSchedules()).toEqual([]);
    expect(launchd.calls).toEqual([]);
  });
});

describe('the page’s list', () => {
  const add = (when: string, question: string) => answer('schedules.add', { when, question });

  it('has what each question is, when it runs next and how the last run went', async () => {
    await add('weekdays 8:00', 'What is\ndue?');
    expect(await answer('schedules.list', {})).toEqual({
      schedules: [
        {
          id: 1,
          timing: 'weekdays 8:00',
          prompt: 'What is due?',
          next: expect.stringMatching(/^next /),
          last: 'not run yet',
          wrong: false,
        },
      ],
      examples: ['hourly', 'daily 8:00', 'weekdays 8:00', 'weekends 9:30', 'mon,thu 18:00'],
    });
  });

  it('leads to the last answer while its conversation is saved, and not after', async () => {
    await add('hourly', 'a');
    const messages = [{ role: 'user' as const, content: 'a' }];
    store.saveSession({ id: 'kept', mode: 'chat', model: 'm', title: 'a', cwd: '/' }, messages);
    noteStarted(1);
    noteEnded(1, { session: 'kept' });
    expect((await rows())[0]).toMatchObject({ session: 'kept', last: expect.stringMatching(/^answered /) });
    store.deleteSessionsById(['kept']);
    expect((await rows())[0]).not.toHaveProperty('session');
  });

  it('says while a run is going on, and which one, so the page knows when to look again', async () => {
    await add('hourly', 'a');
    expect((await rows())[0]).not.toHaveProperty('started');
    noteStarted(1, 5_000);
    const lock = takeLock(1);
    expect((await rows())[0]).toMatchObject({ running: true, started: 5_000 });
    lock?.release();
    noteEnded(1, { failure: 'llama-server is not installed.' });
    const [row] = await rows();
    expect(row).toMatchObject({ started: 5_000, wrong: true, last: expect.stringContaining('is not installed.') });
    expect(row).not.toHaveProperty('running');
  });

  it('sends no more of a question from the terminal than the form takes, so that the list always fits a frame', async () => {
    const long = 'word '.repeat(SCHEDULE_LIMITS.questionChars);
    manageSchedules(['add', 'hourly', long], config, { ...mac, command: 'quail schedule' });
    const { prompt } = (await rows())[0] as { prompt: string };
    expect(prompt.length).toBeLessThanOrEqual(SCHEDULE_LIMITS.questionChars + 1);
    expect(prompt).toMatch(/…$/);
  });
});

describe('what the page changes', () => {
  it('adds, runs and removes', async () => {
    const added = await answer('schedules.add', { when: 'hourly', question: 'news' });
    expect(added).toEqual({ note: expect.stringMatching(/^The question runs hourly, next .*Press Run now to try it/) });
    expect(launchd.calls).toEqual([expect.stringMatching(/^bootstrap /)]);
    expect(await answer('schedules.run', { id: 1 })).toEqual({
      note: expect.stringMatching(/^The question has started/),
    });
    expect(await answer('schedules.remove', { id: 1 })).toEqual({
      note: expect.stringMatching(/^The question is removed/),
    });
    expect(await rows()).toEqual([]);
  });

  it('says with a run when the one before it started', async () => {
    await answer('schedules.add', { when: 'hourly', question: 'news' });
    expect(await answer('schedules.run', { id: 1 })).not.toHaveProperty('started');
    noteStarted(1, 5_000);
    noteEnded(1, {});
    expect(await answer('schedules.run', { id: 1 })).toMatchObject({ started: 5_000 });
  });

  it('answers with what is wrong beside each field, and adds nothing', async () => {
    expect(await answer('schedules.add', { when: '8am', question: ' ' })).toEqual({
      refused: { when: expect.stringMatching(/^"8am" is not a time quail knows/), question: 'Say what to ask.' },
    });
    expect(listSchedules()).toEqual([]);
  });

  it('says why something could not be done', async () => {
    // Its own code, since the page's row for it goes and can't show the sentence.
    for (const method of ['schedules.run', 'schedules.remove'])
      expect((await ask(method, { id: 9 })).error).toEqual({
        code: 'notFound',
        message: 'The question is not in the list any more.',
      });
    launchd.refuses.bootstrap = 'no';
    expect((await ask('schedules.add', { when: 'hourly', question: 'a' })).error?.message).toMatch(
      /^The question was not added\. macOS would not take the schedule/,
    );
  });

  it('takes no more than the page lets the owner type', () => {
    const { whenChars, questionChars } = SCHEDULE_LIMITS;
    const refusal = (params: Record<string, unknown>) => {
      const decoded = decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r', method: 'schedules.add', params }));
      return decoded.ok ? undefined : decoded.message;
    };
    const fits = { when: 'x'.repeat(whenChars), question: 'x'.repeat(questionChars) };
    expect(refusal(fits)).toBeUndefined();
    expect(refusal({ ...fits, when: `${fits.when}x` })).toMatch(/can be at most 100 characters/);
    expect(refusal({ ...fits, question: `${fits.question}x` })).toMatch(/can be at most 4,000 characters/);
  });
});

describe('an add whose reply was lost with the connection', () => {
  const add = (requestId: string) => frameOf('schedules.add', { when: 'hourly', question: 'news' }, requestId);
  const outcomeOf = (asked: string) => frameOf('request.outcome', { asked });

  it('is told to the page that comes back, and not made again', async () => {
    const hub = new SessionHub({ config, roots: [], voice: false, mac });
    hub.attach({ send: () => {} }, { operator: true }).handle(add('page-1'));
    const frames: Frame[] = [];
    await hub.attach({ send: (f) => frames.push(f) }, { operator: true }).handle(outcomeOf('page-1'));
    const reply = { ok: true, result: { note: expect.stringMatching(/^The question runs hourly/) } };
    expect(frames).toEqual([expect.objectContaining({ ok: true, result: { reply } })]);
    expect(listSchedules()).toHaveLength(1);
    await hub.closeAll();
  });

  it('is refused when it arrives after its page was told it never came', async () => {
    const hub = new SessionHub({ config, roots: [], voice: false, mac });
    const frames: Frame[] = [];
    const page = hub.attach({ send: (f) => frames.push(f) }, { operator: true });
    await page.handle(outcomeOf('page-1'));
    await page.handle(add('page-1'));
    expect(frames.at(-1)).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(listSchedules()).toEqual([]);
    await hub.closeAll();
  });
});

const HELLO = {
  kind: 'hello',
  protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
  client: { name: 't', version: '0' },
  requires: [],
};

/** The reply to a request among what was sent, once it is there. */
async function replyIn(sent: readonly string[], requestId: string): Promise<Reply> {
  return vi.waitFor(() => {
    const reply = sent.map((text) => JSON.parse(text)).find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (!reply) throw new Error(`no reply to ${requestId}`);
    return reply;
  });
}

/** The desktop app's port, as electron/engine-core.ts hands it to serveChannel. */
function memoryPort() {
  const sent: string[] = [];
  let hear: (text: string) => void = () => {};
  const port: FramePort = {
    post: (text) => sent.push(text),
    onMessage: (fn) => {
      hear = fn;
    },
    onClose: () => {},
    close: () => {},
  };
  return { port, say: (f: unknown) => hear(JSON.stringify(f)), reply: (id: string) => replyIn(sent, id) };
}

/** Enough of a browser's WebSocket for serveSocket. */
function fakeSocket() {
  const sent: string[] = [];
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    send: (t: string) => sent.push(t),
    close() {},
  });
  return Object.assign(ws, {
    sent,
    say: (frame: unknown) => ws.emit('message', Buffer.from(JSON.stringify(frame)), false),
    reply: (id: string) => replyIn(sent, id),
  });
}
