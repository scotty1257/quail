import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { NO_PANE_ANSWER } from '../src/engine/mockuplink';
import { PROTOCOL } from '../src/engine/protocol';
import type { Frame } from '../src/engine/protocol/frames';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { Mockups } from '../src/mockup/mockups';
import type { Viewer3d } from '../src/model3d/viewer';
import { MOCKUP_TOOL } from '../src/tools/mockup';
import { startTermViewer, TERMINAL_VIEWER_SESSION, TermViewer } from '../src/web/termviewer';
import { PICTURE_OUTLINE, PICTURE_PNG } from './fake-mockup-pane';
import { FakeOllama } from './fake-ollama';
import { pngOf } from './fake-viewer';

type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;
type Controller = NonNullable<EventFrame['controller']>;

const fake = new FakeOllama();
const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const cube = join(__dirname, 'fixtures', 'model3d', 'cube.stl');
let project = '';
let staticDir = '';
const cleanups: (() => void)[] = [];

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-mtv-config-'));
  const data = temp('quail-mtv-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  project = temp('quail-mtv-proj-');
  copyFileSync(cube, join(project, 'cube.stl'));
  staticDir = temp('quail-mtv-static-');
  for (const [name, text] of Object.entries({
    'viewer.html': '<!doctype html><title>viewer</title>',
    'viewer.js': 'console.log("viewer")',
    'viewer.css': 'body{}',
    'mockup-frame.html': '<!doctype html><title>frame</title>',
  })) {
    mkdirSync(dirname(join(staticDir, name)), { recursive: true });
    writeFileSync(join(staticDir, name), text);
  }
});
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function config(deny: string[] = []): Config {
  return {
    ...structuredClone(DEFAULTS),
    permissions: { ...DEFAULTS.permissions, deny },
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    memory: { capture: 'off', remote: '' },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', ask: 'small', fast: 'small', agent: 'small' },
  };
}

async function session(deny: string[] = []): Promise<Session> {
  const { createSession } = await import('../src/modes');
  return createSession({ config: config(deny), mode: 'chat', cwd: project, model: 'small' });
}

const html = (label: string) => `<button>${label}</button>`;
const sets = (m: Mockups) => m.store.sets.map((s) => s.name);

/** A window over the session, recording each URL it opened; no test opens a real browser. */
function termWindow(s: Session, o: { open?: (url: string) => Promise<boolean> } = {}) {
  const opened: string[] = [];
  const notices: { text: string; tone: string }[] = [];
  const tv = new TermViewer({
    session: () => s,
    staticDir,
    open:
      o.open ??
      (async (url) => {
        opened.push(url);
        return true;
      }),
    notify: (text, tone) => notices.push({ text, tone }),
  });
  cleanups.push(() => tv.close());
  tv.follow(s);
  return { tv, opened, notices };
}

/** Trades a URL's token for the cookie, as the page does. */
async function trade(url: string): Promise<{ port: number; cookie: string }> {
  const at = new URL(url);
  const port = Number(at.port);
  const res = await fetch(`http://127.0.0.1:${port}/viewer/session`, {
    method: 'POST',
    headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'text/plain' },
    body: at.hash.slice(1),
  });
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  if (!res.ok || !cookie) throw new Error(`the trade was refused: ${res.status}`);
  return { port, cookie };
}

/** The viewer page as the browser runs it: one socket, hello first, requests matched to their replies. */
class FakePage {
  readonly frames: Frame[] = [];
  private next = 0;
  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data, isBinary) => {
      if (!isBinary) this.frames.push(JSON.parse(String(data)) as Frame);
    });
  }

  /** Trades the URL's token, connects and says hello. */
  static async open(url: string): Promise<FakePage> {
    const { port, cookie } = await trade(url);
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/viewer/ws`, {
        headers: { origin: `http://127.0.0.1:${port}`, cookie },
      });
      const page = new FakePage(ws);
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            kind: 'hello',
            protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
            client: { name: 'test page', version: '1' },
            requires: ['viewer3d', 'mockups'],
          }),
        );
        cleanups.push(() => ws.terminate());
        resolve(page);
      });
      ws.on('unexpected-response', (_req, res) => reject(new Error(String(res.statusCode))));
      ws.on('error', reject);
    });
  }

  controllers(): Controller[] {
    return this.frames.flatMap((f) => (f.kind === 'event' && f.controller ? [f.controller] : []));
  }

  of<K extends Controller['kind']>(kind: K): Extract<Controller, { kind: K }>[] {
    return this.controllers().filter((c): c is Extract<Controller, { kind: K }> => c.kind === kind);
  }

  async request(method: string, params: Record<string, unknown>): Promise<ReplyFrame> {
    this.next += 1;
    const requestId = `p${this.next}`;
    this.ws.send(JSON.stringify({ kind: 'request', requestId, method, params }));
    return waitFor(
      () => this.frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === requestId),
      `the reply to ${method}`,
    );
  }

  /** A mockup method under the terminal's session id. */
  mockup(method: string, params: Record<string, unknown>): Promise<ReplyFrame> {
    return this.request(method, { sessionId: TERMINAL_VIEWER_SESSION, ...params });
  }

  /** Answers a picture request as the pane does, with a 1280×800 page's picture. */
  answer(pictureId: string, extra: Record<string, unknown> = {}): Promise<ReplyFrame> {
    return this.mockup('mockup.picture', {
      pictureId,
      png: PICTURE_PNG,
      contentHeight: 800,
      outline: PICTURE_OUTLINE,
      ...extra,
    });
  }
}

async function waitFor<T>(pick: () => T | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const found = pick();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 30));

/** A session with a set of mockups already in it, and a page connected to the window. */
async function connected(deny: string[] = []) {
  const s = await session(deny);
  s.mockups?.show({ name: 'login form', html: html('Sign in'), now: 1 });
  const { tv, opened } = termWindow(s);
  const url = await tv.url();
  const page = await FakePage.open(url);
  await waitFor(() => page.of('mockups.changed')[0], 'the summary');
  return { s, tv, page, opened, mockups: s.mockups as Mockups };
}

describe('the terminal window carries the mockups', () => {
  it("the page receives mockups.changed after its hello, and fetches a version's html", async () => {
    const { page } = await connected();
    const kinds = page.frames.map((f) => (f.kind === 'event' ? f.controller?.kind : f.kind));
    expect(kinds.indexOf('ready')).toBeLessThan(kinds.indexOf('viewer.scene'));
    expect(kinds.indexOf('viewer.scene')).toBeLessThan(kinds.indexOf('mockups.changed'));
    expect(page.of('mockups.changed')[0].mockups.sets.map((s) => s.name)).toEqual(['login form']);
    const reply = await page.mockup('mockup.html', { set: 'login form', letter: 'A' });
    expect(reply.ok && reply.result).toEqual({ html: html('Sign in'), width: 'desktop' });
    const missing = await page.mockup('mockup.html', { set: 'login form', letter: 'C' });
    expect(missing.ok === false && missing.error.code).toBe('notFound');
  });

  it('tells the page each change, and takes its pick, open and point', async () => {
    const { page, mockups } = await connected();
    mockups.show({ name: 'login form', html: html('Log in'), now: 2 });
    await waitFor(() => page.of('mockups.changed')[1], 'the second summary');
    expect((await page.mockup('mockup.pick', { set: 'login form', letter: 'B' })).ok).toBe(true);
    expect((await page.mockup('mockup.open', { set: 'login form', letter: 'A' })).ok).toBe(true);
    const pointed = await page.mockup('mockup.point', {
      set: 'login form',
      letter: 'A',
      tag: 'button',
      text: 'x',
      path: 'body > button',
    });
    expect(pointed.ok).toBe(true);
    expect(mockups.takeOwnerNews().join('\n')).toMatch(/picked login form B[\s\S]*pointed at: button "x"/);
    const unknown = await page.mockup('mockup.pick', { set: 'signup', letter: 'A' });
    expect(unknown.ok).toBe(false);
  });

  it('a picture round-trips through the page and is checked as the hub checks it', async () => {
    const { page, mockups } = await connected();
    const asked = mockups.link?.picture('login form', 'A', new AbortController().signal);
    const request = await waitFor(() => page.of('mockup.picture.requested')[0], 'the picture request');
    expect(request).toMatchObject({ set: 'login form', letter: 'A' });
    expect((await page.answer(request.pictureId)).ok).toBe(true);
    await expect(asked).resolves.toMatchObject({ png: PICTURE_PNG, outline: PICTURE_OUTLINE });
    expect((await page.answer(request.pictureId)).ok === false).toBe(true);

    // An unscaled picture is refused and never reaches the model.
    const second = mockups.link?.picture('login form', 'A', new AbortController().signal);
    const fails = expect(second).rejects.toThrow(/couldn't read/);
    const again = await waitFor(() => page.of('mockup.picture.requested')[1], 'the second request');
    const bad = await page.answer(again.pictureId, { png: pngOf(1280, 975) });
    expect(bad.ok === false && bad.error.code).toBe('invalid');
    await fails;
  });

  it('a picture asked before any page connected is held and asked of the page once it does', async () => {
    const s = await session();
    s.mockups?.show({ name: 'login form', html: html('Sign in'), now: 1 });
    const { tv, opened } = termWindow(s);
    await tv.url();
    // With no page to ask, the picture opens the window (with a fresh URL) and waits for its page.
    const asked = s.mockups?.link?.picture('login form', 'A', new AbortController().signal);
    const page = await FakePage.open(await waitFor(() => opened[0], 'the browser'));
    const request = await waitFor(() => page.of('mockup.picture.requested')[0], 'the held request');
    const kinds = page.controllers().map((c) => c.kind);
    // The page knows the set before it is asked to draw it.
    expect(kinds.indexOf('mockups.changed')).toBeLessThan(kinds.indexOf('mockup.picture.requested'));
    await page.answer(request.pictureId);
    await expect(asked).resolves.toMatchObject({ png: PICTURE_PNG });
  });

  it('answers NO_PANE_ANSWER when no page connects within 15 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = await session();
    s.mockups?.show({ name: 'login form', html: html('Sign in'), now: 1 });
    const { tv } = termWindow(s);
    await tv.url();
    const asked = s.mockups?.link?.picture('login form', 'A', new AbortController().signal);
    const check = expect(asked).rejects.toThrow(NO_PANE_ANSWER);
    await vi.advanceTimersByTimeAsync(15_001);
    await check;
  });

  it("the model's first show opens the browser once, holds its picture, and the picture reaches the model", async () => {
    const s = await session();
    let page: FakePage | undefined;
    const opened: string[] = [];
    termWindow(s, {
      open: async (url) => {
        opened.push(url);
        // The browser takes a moment; then the page answers every picture it is asked for.
        setTimeout(async () => {
          page = await FakePage.open(url);
          page.ws.on('message', (data) => {
            const frame = JSON.parse(String(data)) as Frame;
            if (frame.kind === 'event' && frame.controller?.kind === 'mockup.picture.requested')
              void page?.answer(frame.controller.pictureId);
          });
        }, 50);
        return true;
      },
    });
    fake.script = [
      {
        tool_calls: [
          { function: { name: MOCKUP_TOOL, arguments: { action: 'show', name: 'login form', html: html('1') } } },
        ],
      },
      {
        tool_calls: [
          { function: { name: MOCKUP_TOOL, arguments: { action: 'show', name: 'login form', html: html('2') } } },
        ],
      },
      { content: 'done' },
    ];
    for await (const _ of s.run('two buttons', {
      signal: new AbortController().signal,
      approve: async () => 'yes',
    }) as AsyncGenerator<AgentEvent>) {
      // drain
    }
    const results = fake.requests
      .at(-1)
      ?.messages.filter((m) => m.role === 'tool' && m.tool_name === MOCKUP_TOOL)
      .map((m) => m.content);
    expect(results).toHaveLength(2);
    for (const out of results ?? []) {
      expect(out).toContain('The picture is 1024x640 pixels, scaled from 1280x800.');
      expect(out).toContain('button "Sign in"');
    }
    expect(opened).toHaveLength(1);
  });

  it("a resumed conversation's sets open nothing; a new set does, once", async () => {
    const s = await session();
    s.mockups?.show({ name: 'login form', html: html('1'), now: 1 });
    const { opened, tv } = termWindow(s);
    await settle();
    expect(opened).toEqual([]);
    s.mockups?.ownerPicked('login form', 'A');
    await settle();
    expect(opened).toEqual([]);
    s.mockups?.show({ name: 'signup', html: html('2'), now: 2 });
    await waitFor(() => opened[0], 'the browser');
    s.mockups?.show({ name: 'signup', html: html('3'), now: 3 });
    await settle();
    expect(opened).toHaveLength(1);

    // A conversation resumed into the window: its sets are not news either.
    const resumed = new Mockups();
    resumed.restoreSaved(JSON.stringify(s.mockups?.store));
    tv.follow({ mockups: resumed });
    await settle();
    expect(opened).toHaveLength(1);
    expect(sets(resumed)).toEqual(['login form', 'signup']);
  });

  it('a change the model makes to a resumed set opens the browser, once for that set', async () => {
    const s = await session();
    s.mockups?.show({ name: 'login form', html: html('1'), now: 1 });
    const { opened } = termWindow(s);
    s.mockups?.show({ name: 'login form', html: html('2'), now: 2 });
    await waitFor(() => opened[0], 'the browser');
    s.mockups?.show({ name: 'login form', html: html('3'), now: 3 });
    await settle();
    expect(opened).toHaveLength(1);
  });

  it('a new set with a page connected opens nothing more', async () => {
    const { page, opened, mockups } = await connected();
    mockups.show({ name: 'signup', html: html('1'), now: 2 });
    await waitFor(() => page.of('mockups.changed')[1], 'the new summary');
    await settle();
    expect(opened).toEqual([]);
  });

  it('a set named as one in the conversation before /clear or /resume opens the browser again', async () => {
    const s = await session();
    const { tv, opened } = termWindow(s);
    s.mockups?.show({ name: 'login form', html: html('1'), now: 1 });
    await waitFor(() => opened[0], 'the first browser');
    const next = new Mockups();
    tv.follow({ mockups: next });
    next.show({ name: 'Login form', html: html('2'), now: 2 });
    await waitFor(() => opened[1], 'the second browser');
    await settle();
    expect(opened).toHaveLength(2);
  });

  it('a picture asked after the owner closed the page opens the window again, once, and the new page answers', async () => {
    const { page, opened, mockups } = await connected();
    await new Promise((r) => {
      page.ws.once('close', r);
      page.ws.close();
    });
    await settle();
    const first = mockups.link?.picture('login form', 'A', new AbortController().signal);
    const second = mockups.link?.picture('login form', 'A', new AbortController().signal);
    const url = await waitFor(() => opened[0], 'the browser');
    const again = await FakePage.open(url);
    const requests = await waitFor(() => {
      const asked = again.of('mockup.picture.requested');
      return asked.length === 2 && asked;
    }, 'the held requests');
    for (const r of requests) expect((await again.answer(r.pictureId)).ok).toBe(true);
    await expect(first).resolves.toMatchObject({ png: PICTURE_PNG });
    await expect(second).resolves.toMatchObject({ png: PICTURE_PNG });
    expect(opened).toHaveLength(1);
  });

  it("tells the owner the URL when the model's show can't open the browser", async () => {
    const s = await session();
    const { notices } = termWindow(s, { open: async () => false });
    s.mockups?.show({ name: 'login form', html: html('1'), now: 1 });
    const notice = await waitFor(() => notices[0], 'the notice');
    expect(notice.tone).toBe('info');
    expect(notice.text).toMatch(/^Open the mockups at http:\/\/127\.0\.0\.1:\d+\/viewer\.html#[A-Za-z0-9_-]{43}$/);
  });

  it("mockup.keep through the page saves in the session's folder by write_file's rules", async () => {
    const { page, mockups } = await connected();
    const kept = await page.mockup('mockup.keep', { set: 'login form', letter: 'A', path: 'mockups/a.html' });
    expect(kept.ok && kept.result).toEqual({ kept: true, path: 'mockups/a.html' });
    expect(readFileSync(join(project, 'mockups', 'a.html'), 'utf8')).toBe(html('Sign in'));
    expect(mockups.takeOwnerNews()).toEqual(['The user kept login form A as "mockups/a.html"']);

    const again = await page.mockup('mockup.keep', { set: 'login form', letter: 'A', path: 'mockups/a.html' });
    expect(again.ok && again.result).toEqual({ exists: true, path: 'mockups/a.html' });

    const outside = await page.mockup('mockup.keep', { set: 'login form', letter: 'A', path: '../x.html' });
    expect(outside.ok === false && outside.error.code).toBe('invalid');
    expect(outside.ok === false && outside.error.message).toMatch(/^Keep saves only inside this conversation's folder/);
    expect(existsSync(join(dirname(project), 'x.html'))).toBe(false);
  });

  it('mockup.keep refuses a path a deny rule on write_file covers, and writes nothing', async () => {
    const { page } = await connected(['write_file(mockups/**)']);
    const denied = await page.mockup('mockup.keep', { set: 'login form', letter: 'A', path: 'mockups/a.html' });
    expect(denied.ok === false && denied.error.code).toBe('invalid');
    expect(denied.ok === false && denied.error.message).toMatch(/deny rule/);
    expect(existsSync(join(project, 'mockups', 'a.html'))).toBe(false);
  });

  it("serves no method but the viewer's and the mockups'", async () => {
    const { page } = await connected();
    for (const [method, params] of [
      ['turn.submit', { sessionId: TERMINAL_VIEWER_SESSION, text: 'hi' }],
      ['session.open', { mode: 'chat', cwd: project }],
      ['sessions.list', {}],
    ] as const) {
      const reply = await page.request(method, params);
      expect(reply.ok, method).toBe(false);
    }
    const other = await page.request('mockup.html', { sessionId: 'another', set: 'login form', letter: 'A' });
    expect(other.ok === false && other.error.code).toBe('notFound');
    expect(JSON.stringify(other)).not.toContain('Sign in');
  });

  it("follows the session's new Mockups on /resume: the link moves and the page is told the new summary", async () => {
    const { tv, page, mockups } = await connected();
    const next = new Mockups();
    next.show({ name: 'settings row', html: html('x'), now: 5 });
    tv.follow({ mockups: next });
    expect(mockups.link).toBeUndefined();
    expect(next.link).toBeDefined();
    const told = await waitFor(() => page.of('mockups.changed')[1], 'the new summary');
    expect(told.mockups.sets.map((s) => s.name)).toEqual(['settings row']);
    const reply = await page.mockup('mockup.html', { set: 'settings row', letter: 'A' });
    expect(reply.ok && reply.result).toMatchObject({ html: html('x') });
  });

  it('drops the picture requests of mockups it no longer follows', async () => {
    const s = await session();
    s.mockups?.show({ name: 'login form', html: html('1'), now: 1 });
    const { tv, opened } = termWindow(s);
    await tv.url();
    s.mockups?.link?.picture('login form', 'A', new AbortController().signal).catch(() => {});
    tv.follow({ mockups: new Mockups() });
    const page = await FakePage.open(await waitFor(() => opened[0], 'the browser'));
    await waitFor(() => page.of('mockups.changed')[0], 'the summary');
    await settle();
    expect(page.of('mockup.picture.requested')).toEqual([]);
  });

  it('a /view3d and a /mockup share one window: the page gets both, and neither cuts the other off', async () => {
    const { s, tv, page, opened } = await connected();
    await (s.viewer3d as Viewer3d).open(join(project, 'cube.stl'));
    const scene = await waitFor(() => page.of('viewer.scene').find((c) => c.meshId), 'the part');
    expect(scene.meshId).toBeTruthy();
    const said: string[] = [];
    const host = { ...commandHost(() => s), say: (md: string) => said.push(md), showViewer: () => tv.show() };
    await runCommand(host, '/mockup');
    expect(said.at(-1)).toMatch(/login form/);
    expect(said.at(-1)).toMatch(/The mockups are open in your browser\./);
    await runCommand(host, '/view3d');
    expect(said.at(-1)).toMatch(/The 3D viewer is open in your browser\./);
    expect(opened).toEqual([]);
    expect(page.ws.readyState).toBe(WebSocket.OPEN);
    expect((await page.mockup('mockup.html', { set: 'login form', letter: 'A' })).ok).toBe(true);
  });

  it('/mockup shows the window and says where', async () => {
    const s = await session();
    s.mockups?.show({ name: 'login form', html: html('1'), now: 1 });
    const { tv, opened } = termWindow(s);
    const said: string[] = [];
    const host = { ...commandHost(() => s), say: (md: string) => said.push(md), showViewer: () => tv.show() };
    await runCommand(host, '/mockup');
    expect(said.at(-1)).toMatch(/- login form: A \(desktop\)/);
    expect(said.at(-1)).toMatch(/The mockups opened in your browser\./);
    expect(opened).toHaveLength(1);

    const unopened = termWindow(s, { open: async () => false });
    await runCommand({ ...host, showViewer: () => unopened.tv.show() }, '/mockup');
    expect(said.at(-1)).toMatch(/Open the mockups at http:\/\/127\.0\.0\.1:\d+\/viewer\.html#/);
  });

  it('/mockup with no mockups opens nothing', async () => {
    const s = await session();
    const { tv, opened } = termWindow(s);
    const said: string[] = [];
    await runCommand(
      { ...commandHost(() => s), say: (md: string) => said.push(md), showViewer: () => tv.show() },
      '/mockup',
    );
    expect(said.at(-1)).toBe('No mockups yet.');
    expect(opened).toEqual([]);
  });

  it('/mockup without a window (a page of quail web or the app) points at the pane and its button', async () => {
    const s = await session();
    s.mockups?.show({ name: 'login form', html: html('1'), now: 1 });
    const said: string[] = [];
    await runCommand({ ...commandHost(() => s), say: (md: string) => said.push(md) }, '/mockup');
    expect(said.at(-1)).toContain('press “Show the mockups” in the corner of the conversation.');
  });

  it('startTermViewer serves a session with mockups and no part', async () => {
    const s = await session();
    s.mockups?.show({ name: 'login form', html: html('1'), now: 1 });
    const started = await startTermViewer(s, {
      session: () => s,
      staticDir,
      open: async () => true,
      notify: () => {},
    });
    cleanups.push(() => started.close());
    const page = await FakePage.open(started.url);
    const told = await waitFor(() => page.of('mockups.changed')[0], 'the summary');
    expect(told.mockups.sets).toHaveLength(1);
  });
});

/** A front end for slash commands that does nothing but hold the session. */
function commandHost(session: () => Session): CommandHost {
  const none = () => {};
  return {
    session,
    busy: () => false,
    commands: () => [],
    say: none,
    notice: none,
    pick: async () => undefined,
    confirm: async () => undefined,
    open: none,
    replaceSession: none,
    clearConversation: async () => {},
    resetTranscript: async () => {},
    refresh: none,
    submit: async () => {},
    setAuto: none,
    setPlanMode: none,
    copy: () => true,
    save: none,
    diff: none,
    working: async (_phase, run) => run(new AbortController().signal),
    leave: async () => {},
  };
}
