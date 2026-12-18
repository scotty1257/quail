import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { NO_PANE_ANSWER, PICTURE_TIMEOUT_MS, UNREADABLE_PICTURE } from '../src/engine/mockuplink';
import type { Frame } from '../src/engine/protocol/frames';
import { pictureSize, sizeFromPicture } from '../src/mockup/picture';
import { IMAGE_REMOVED, MAX_IMAGES, pruneImages } from '../src/tools/images';
import { MOCKUP_TOOL, NOT_DRAWN } from '../src/tools/mockup';
import { FakeMockupPane, type FakeMockupPaneOptions, PICTURE_OUTLINE, PICTURE_PNG } from './fake-mockup-pane';
import { FakeOllama } from './fake-ollama';
import { pngOf } from './fake-viewer';

type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;

const fake = new FakeOllama();
const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
let hub: SessionHub;
let project = '';
let nextRequest = 0;

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-mockpic-config-'));
  const data = temp('quail-mockpic-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  project = temp('quail-mockpic-proj-');
  hub = new SessionHub({ config: config(), roots: [project] });
});
afterEach(async () => {
  vi.useRealTimers();
  await hub.closeAll();
  vi.unstubAllEnvs();
});

function config(): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    memory: { capture: 'off', remote: '' },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', ask: 'small', fast: 'small', agent: 'small' },
  };
}

/** The owner's own client, which opens the conversation and starts turns; it draws nothing. */
function owner() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  async function result(method: string, params: Record<string, unknown>) {
    nextRequest += 1;
    const requestId = `o${nextRequest}`;
    await conn.handle({ kind: 'request', requestId, method, params } as Extract<Frame, { kind: 'request' }>);
    const reply = frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === requestId);
    if (!reply?.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
    return reply.result;
  }
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  return { frames, result, events, conn };
}

async function waitFor<T>(pick: () => T | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const found = pick();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A conversation followed by a fake pane that behaves as `o` says. */
async function conversation(o: FakeMockupPaneOptions = {}) {
  const me = owner();
  const sessionId = (await me.result('session.open', { cwd: project, mode: 'chat' })).sessionId as string;
  const pane = new FakeMockupPane(hub, o);
  await pane.attach(sessionId);
  return { me, pane, sessionId };
}

const call = (args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name: MOCKUP_TOOL, arguments: args } }],
});
const showCall = (extra: Record<string, unknown> = {}) =>
  call({ action: 'show', name: 'login form', html: '<button>Sign in</button>', ...extra });

/**
 * Starts a turn in which the model makes these calls; `finished` resolves to the tool results and the last tool
 * message the model was sent.
 */
async function start(c: Awaited<ReturnType<typeof conversation>>, ...calls: object[]) {
  fake.script = [...calls, { content: 'ok' }];
  const before = c.me.events().length;
  await c.me.result('turn.submit', { sessionId: c.sessionId, text: 'show me' });
  const finished = (async () => {
    await waitFor(
      () =>
        c.me
          .events()
          .slice(before)
          .some((f) => f.controller?.kind === 'turn.ended'),
      'the turn to end',
    );
    const results = c.me
      .events()
      .slice(before)
      .flatMap((f) => (f.event?.type === 'tool_end' ? [f.event as Extract<AgentEvent, { type: 'tool_end' }>] : []));
    const sent = fake.requests.at(-1)!.messages.filter((m) => m.role === 'tool') as Message[];
    return { results, sent: sent.at(-1)!, all: sent };
  })();
  return { finished };
}

const count = (within: string, text: string) => within.split(text).length - 1;

describe('pictureSize', () => {
  it('pictureSize: 1280×800 → 1024×640; 390×3000 → drawn 390×2000, sent 200×1024, cut; 820×600 → 820×600', () => {
    expect(pictureSize(1280, 800)).toEqual({
      drawnWidth: 1280,
      drawnHeight: 800,
      width: 1024,
      height: 640,
      scale: 0.8,
      cut: false,
    });
    expect(pictureSize(390, 3000)).toMatchObject({ drawnWidth: 390, drawnHeight: 2000, width: 200, height: 1024 });
    expect(pictureSize(390, 3000).cut).toBe(true);
    expect(pictureSize(820, 600)).toMatchObject({ width: 820, height: 600, scale: 1, cut: false });
    // The second, smaller try.
    expect(pictureSize(1280, 800, 0.75)).toMatchObject({ width: 768, height: 480 });
  });

  it('sizeFromPicture reads the drawn size back from the PNG size, and refuses a size no page of that width draws to', () => {
    expect(sizeFromPicture(1280, 1024, 640)).toMatchObject({ drawnWidth: 1280, drawnHeight: 800, cut: false });
    expect(sizeFromPicture(1280, 768, 480)).toMatchObject({ drawnHeight: 800 });
    expect(sizeFromPicture(390, 200, 1024)).toMatchObject({ drawnHeight: 2000, cut: true });
    expect(sizeFromPicture(820, 820, 600)).toMatchObject({ drawnHeight: 600, scale: 1 });
    expect(sizeFromPicture(1280, 1280, 975)).toBeUndefined();
    expect(sizeFromPicture(1280, 1000, 640)).toBeUndefined();
    expect(sizeFromPicture(390, 1024, 640)).toBeUndefined();
  });
});

describe('pictures through a pane', () => {
  it('show returns the outline and the picture as an image when the model sees images', async () => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    const c = await conversation();
    const { sent, results } = await (await start(c, showCall())).finished;
    expect(c.pane.requests).toEqual([{ pictureId: expect.any(String), set: 'login form', letter: 'A' }]);
    expect(sent.images).toEqual([PICTURE_PNG]);
    expect(sent.content).toBe(
      [
        'Showed login form A, 1 of 1, at desktop width (1280 px).',
        'Outline (as the mockup page reports it):',
        PICTURE_OUTLINE,
        'The picture is 1024x640 pixels, scaled from 1280x800.',
      ].join('\n'),
    );
    expect(results[0].result.isError).toBeFalsy();
    expect(c.pane.answerReplies.map((r) => r.ok)).toEqual([true]);
  });

  it('show returns the outline only when the model cannot see images', async () => {
    fake.capabilities = ['completion', 'tools'];
    const c = await conversation();
    const { sent } = await (await start(c, showCall())).finished;
    expect(sent.images).toBeUndefined();
    expect(sent.content).toContain(PICTURE_OUTLINE);
    expect(sent.content).toContain('The picture is 1024x640 pixels');
  });

  it('a tall phone page says the picture shows its top 2000 px', async () => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    const c = await conversation({ png: pngOf(200, 1024) });
    const { sent } = await (await start(c, showCall({ width: 'phone' }))).finished;
    expect(sent.content).toContain('The picture is 200x1024 pixels, scaled from 390x2000.');
    expect(sent.content).toContain('The page is taller than 2000 px; the picture shows the top 2000 px.');
  });

  it('a pane that never answers gives NO_PANE_ANSWER once after 15 s, and the version stays saved', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const c = await conversation({ behaviour: 'never' });
    const { finished } = await start(c, showCall());
    await waitFor(() => c.pane.requests.length > 0, 'the picture request');
    vi.advanceTimersByTime(PICTURE_TIMEOUT_MS);
    const { sent, results } = await finished;
    expect(results[0].result.isError).toBeFalsy();
    expect(count(sent.content, NO_PANE_ANSWER)).toBe(1);
    expect(sent.content).toBe(`Showed login form A, 1 of 1, at desktop width (1280 px).\n${NO_PANE_ANSWER}`);
    expect(sent.images).toBeUndefined();
    const html = await c.pane.mockup('mockup.html', { set: 'login form', letter: 'A' });
    expect(html.ok && html.result.html).toBe('<button>Sign in</button>');
  });

  it('a pane that disconnects mid-picture gives the same error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const c = await conversation({ behaviour: 'disconnect' });
    const { finished } = await start(c, showCall());
    await waitFor(() => c.pane.requests.length > 0, 'the picture request');
    vi.advanceTimersByTime(PICTURE_TIMEOUT_MS);
    const { sent } = await finished;
    expect(count(sent.content, NO_PANE_ANSWER)).toBe(1);
  });

  it('a late answer and a second answer to the same pictureId are stale', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const late = await conversation({ behaviour: 'late', lateMs: PICTURE_TIMEOUT_MS + 5_000 });
    const { finished } = await start(late, showCall());
    await waitFor(() => late.pane.requests.length > 0, 'the picture request');
    vi.advanceTimersByTime(PICTURE_TIMEOUT_MS);
    expect(count((await finished).sent.content, NO_PANE_ANSWER)).toBe(1);
    vi.advanceTimersByTime(5_000);
    const stale = await waitFor(() => late.pane.answerReplies[0], 'the late answer');
    expect(!stale.ok && stale.error.code).toBe('stale');
    vi.useRealTimers();

    const twice = await conversation({ behaviour: 'twice' });
    const second = await (await start(twice, showCall({ name: 'signup' }))).finished;
    expect(second.sent.content).toContain(PICTURE_OUTLINE);
    await waitFor(() => twice.pane.answerReplies.length === 2, 'both answers');
    const [first, again] = twice.pane.answerReplies;
    expect(first.ok).toBe(true);
    expect(!again.ok && again.error.code).toBe('stale');
    const unknown = await twice.pane.answer('not-an-id');
    expect(!unknown.ok && unknown.error.code).toBe('stale');
  });

  it('two panes answer: the first valid one wins, the other is stale', async () => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    const c = await conversation({ outline: 'first pane' });
    const other = new FakeMockupPane(hub, { outline: 'second pane' });
    await other.attach(c.sessionId);
    const { sent } = await (await start(c, showCall())).finished;
    await waitFor(() => c.pane.answerReplies.length + other.answerReplies.length === 2, 'both answers');
    const replies = [...c.pane.answerReplies, ...other.answerReplies];
    expect(replies.filter((r) => r.ok)).toHaveLength(1);
    expect(replies.filter((r) => !r.ok && r.error.code === 'stale')).toHaveLength(1);
    const winner = c.pane.answerReplies[0].ok ? 'first pane' : 'second pane';
    expect(sent.content).toContain(winner);
    expect(sent.images).toEqual([PICTURE_PNG]);
  });

  it('an unscaled 1280x975 PNG or a non-PNG is refused with an invalid reply and never reaches the model', async () => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    for (const behaviour of ['unscaled', 'notPng'] as const) {
      const c = await conversation({ behaviour });
      const { sent, results } = await (await start(c, showCall({ name: behaviour }))).finished;
      expect(results[0].result.isError).toBeFalsy();
      expect(sent.content).toContain(UNREADABLE_PICTURE);
      expect(sent.content).not.toContain(PICTURE_OUTLINE);
      expect(sent.images).toBeUndefined();
      const reply = await waitFor(() => c.pane.answerReplies[0], 'the answer reply');
      expect(!reply.ok && reply.error.code).toBe('invalid');
    }
    expect(UNREADABLE_PICTURE).toBe(
      "The Mockups pane sent a picture quail couldn't read. Reload the pane, then look again.",
    );
  });

  it('a PNG of another width than the version is refused too', async () => {
    // 1024×640 is a desktop page's picture; a phone page is never that size.
    const c = await conversation();
    const { sent } = await (await start(c, showCall({ width: 'phone' }))).finished;
    expect(sent.content).toContain(UNREADABLE_PICTURE);
  });

  it('an error answer is reported in words, with the outline', async () => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    const c = await conversation({ behaviour: 'error', error: 'this browser does not let quail read the picture.' });
    const { sent, results } = await (await start(c, showCall(), call({ action: 'look', name: 'login form' }))).finished;
    expect(results[0].result.isError).toBeFalsy();
    expect(results[1].result.isError).toBeFalsy();
    expect(sent.content).toContain(PICTURE_OUTLINE);
    expect(sent.content).toContain(
      'No picture was possible: this browser does not let quail read the picture. Use the outline.',
    );
    expect(sent.images).toBeUndefined();
  });

  it('look draws a version shown earlier', async () => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    const c = await conversation();
    await (await start(c, showCall(), showCall({ html: '<b>B</b>' }))).finished;
    const { sent, results } = await (await start(c, call({ action: 'look', name: 'login form', version: 'a' })))
      .finished;
    expect(c.pane.requests.at(-1)).toEqual({ pictureId: expect.any(String), set: 'login form', letter: 'A' });
    expect(results[0].result.isError).toBeFalsy();
    expect(sent.content).toMatch(/^login form A, at desktop width \(1280 px\)\.\nOutline/);
    expect(sent.images).toEqual([PICTURE_PNG]);
  });

  it('look with a pane that never answers is an error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const c = await conversation({ behaviour: 'never' });
    const { finished } = await start(c, showCall(), call({ action: 'look', name: 'login form' }));
    await waitFor(() => c.pane.requests.length > 0, 'the first request');
    vi.advanceTimersByTime(PICTURE_TIMEOUT_MS);
    await waitFor(() => c.pane.requests.length > 1, 'the second request');
    vi.advanceTimersByTime(PICTURE_TIMEOUT_MS);
    const { results } = await finished;
    expect(results.map((r) => !!r.result.isError)).toEqual([false, true]);
  });

  it('pruneImages keeps the newest picture once more than MAX_IMAGES mockup pictures are held', async () => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    const c = await conversation();
    const shows = Array.from({ length: MAX_IMAGES + 1 }, (_, i) => showCall({ name: `set ${i}` }));
    const { all } = await (await start(c, ...shows)).finished;
    expect(all).toHaveLength(MAX_IMAGES + 1);
    expect(all.filter((m) => m.images?.length)).toHaveLength(1);
    expect(all.at(-1)?.images).toEqual([PICTURE_PNG]);
    expect(all[0].content).toContain(IMAGE_REMOVED);
    // pruneImages itself treats a mockup's picture as any other tool's.
    const messages: Message[] = all.map((m) => ({ ...m, images: [PICTURE_PNG] }));
    expect(pruneImages(messages)).toBe(true);
  });

  it('a picture request is not replayed to a pane that attaches after it was sent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const c = await conversation({ behaviour: 'never' });
    const { finished } = await start(c, showCall());
    await waitFor(() => c.pane.requests.length > 0, 'the picture request');
    const second = new FakeMockupPane(hub, { behaviour: 'never' });
    await second.attach(c.sessionId);
    expect(second.requests).toEqual([]);
    vi.advanceTimersByTime(PICTURE_TIMEOUT_MS);
    expect(count((await finished).sent.content, NO_PANE_ANSWER)).toBe(1);
  });
});

describe('no pane at all', () => {
  it('show in a session no client follows says NOT_DRAWN at once and keeps the version', async () => {
    const { createSession } = await import('../src/modes');
    const { MockupBridge } = await import('../src/engine/mockuplink');
    const s = await createSession({ config: config(), mode: 'chat', cwd: project, model: 'small' });
    const bridge = new MockupBridge({ emit: () => {}, viewers: () => 0 });
    bridge.follow(s.mockups);
    fake.script = [showCall(), { content: 'ok' }];
    const started = Date.now();
    for await (const _ of s.run('show me', { signal: new AbortController().signal, approve: async () => 'yes' })) {
      // drain
    }
    expect(Date.now() - started).toBeLessThan(5_000);
    const sent = fake.requests.at(-1)!.messages.at(-1) as Message;
    expect(sent.content).toBe(`Showed login form A, 1 of 1, at desktop width (1280 px).\n${NOT_DRAWN}`);
    expect(s.mockups?.html('login form', 'A')?.html).toBe('<button>Sign in</button>');
  });
});
