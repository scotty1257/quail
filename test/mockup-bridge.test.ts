import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHost } from '../src/engine/host';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { MAX_FRAME_BYTES } from '../src/engine/protocol/version';
import { MAX_VERSION_BYTES } from '../src/mockup/store';
import { MOCKUP_TOOL } from '../src/tools/mockup';
import { FakeMockupPane } from './fake-mockup-pane';
import { FakeOllama, type FakeRequest } from './fake-ollama';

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
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-mockbridge-config-'));
  const data = temp('quail-mockbridge-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  project = temp('quail-mockbridge-proj-');
  hub = new SessionHub({ config: config(), roots: [project] });
});
afterEach(async () => {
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

/** The owner's own client, which opens the conversation and starts turns. */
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
  return { frames, result, events };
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

const show = (name: string, html: string, extra: Record<string, unknown> = {}) => ({
  tool_calls: [{ function: { name: MOCKUP_TOOL, arguments: { action: 'show', name, html, ...extra } } }],
});

/** Runs one turn to its end; the model's script is `steps`, then a plain answer. */
async function turn(me: ReturnType<typeof owner>, sessionId: string, text: string, ...steps: object[]) {
  fake.script = [...steps, { content: 'ok' }];
  const before = me.events().length;
  await me.result('turn.submit', { sessionId, text });
  await waitFor(
    () =>
      me
        .events()
        .slice(before)
        .some((f) => f.controller?.kind === 'turn.ended'),
    'the turn to end',
  );
}

/** The last user message the model was sent, with its <context> block. */
const lastUser = (r: FakeRequest | undefined) => r?.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';

/** A conversation where the model has shown login form A and B, followed by a fake pane. */
async function withLoginForm() {
  const me = owner();
  const sessionId = (await me.result('session.open', { cwd: project, mode: 'chat' })).sessionId as string;
  const pane = new FakeMockupPane(hub);
  await pane.attach(sessionId);
  await turn(
    me,
    sessionId,
    'two login forms',
    show('login form', '<button>A</button>'),
    show('login form', '<b>B</b>'),
  );
  return { me, pane, sessionId };
}

describe('the mockups bridge', () => {
  it('a client attaching late gets the summary in its snapshot, with no html in it', async () => {
    const { sessionId } = await withLoginForm();
    const late = new FakeMockupPane(hub);
    const attached = await late.attach(sessionId);
    expect(attached.mockups).toEqual({
      sets: [
        {
          name: 'login form',
          versions: [
            { letter: 'A', width: 'desktop', changedAt: expect.any(Number) },
            { letter: 'B', width: 'desktop', changedAt: expect.any(Number) },
          ],
          pick: null,
        },
      ],
      open: { set: 'login form', letter: 'B' },
    });
    expect(JSON.stringify(attached)).not.toContain('<button>');
  });

  it('every follower is told mockups.changed when the model shows a version, and not twice for the same summary', async () => {
    const { pane, sessionId, me } = await withLoginForm();
    const changes = pane.changes();
    expect(changes.map((c) => c.mockups.sets[0]?.versions.map((v) => v.letter))).toEqual([['A'], ['A', 'B']]);
    expect(me.events().filter((f) => f.controller?.kind === 'mockups.changed')).toHaveLength(2);
    // Opening the version already open changes nothing, so nothing is sent.
    await pane.mockup('mockup.open', { set: 'login form', letter: 'B' });
    expect(pane.changes()).toHaveLength(2);
    // /mockup lists them and changes nothing either.
    await me.result('command.invoke', { sessionId, line: '/mockup' });
    expect(pane.changes()).toHaveLength(2);
  });

  it("mockup.html answers the version's html and width to a follower only", async () => {
    const { pane, sessionId } = await withLoginForm();
    const reply = await pane.mockup('mockup.html', { set: 'Login Form', letter: 'A' });
    expect(reply.ok && reply.result).toEqual({ html: '<button>A</button>', width: 'desktop' });

    const stranger = new FakeMockupPane(hub);
    const refused = await stranger.call('mockup.html', { sessionId, set: 'login form', letter: 'A' });
    expect(refused.ok === false && refused.error.code).toBe('notFound');

    const missing = await pane.mockup('mockup.html', { set: 'login form', letter: 'C' });
    expect(missing.ok === false && missing.error).toEqual({
      code: 'notFound',
      message: 'login form has A and B, not C.',
    });
    const noSet = await pane.mockup('mockup.html', { set: 'signup', letter: 'A' });
    expect(noSet.ok === false && noSet.error.message).toBe('There is no set called signup. The sets are: login form.');
  });

  it('mockup.html for 256 KiB of quotes fits one reply frame', async () => {
    const me = owner();
    const sessionId = (await me.result('session.open', { cwd: project, mode: 'chat' })).sessionId as string;
    const pane = new FakeMockupPane(hub);
    await pane.attach(sessionId);
    // JSON writes each quote as two bytes, plus the string's own two quotes: exactly the cap.
    const html = '"'.repeat((MAX_VERSION_BYTES - 2) / 2);
    await turn(me, sessionId, 'quotes', show('quotes', html));
    const reply = await pane.mockup('mockup.html', { set: 'quotes', letter: 'A' });
    expect(reply.ok && reply.result.html).toBe(html);
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  });

  it('mockup.pick sets the pick, announces it, and the next turn\'s <context> says "The user picked login form B" once', async () => {
    const { me, pane, sessionId } = await withLoginForm();
    const picked = await pane.mockup('mockup.pick', { set: 'login form', letter: 'B' });
    expect(picked.ok && picked.result).toEqual({});
    expect(pane.changes().at(-1)?.mockups.sets[0].pick).toBe('B');

    await turn(me, sessionId, 'go on');
    expect(lastUser(fake.requests.at(-1))).toContain('The user picked login form B');
    await turn(me, sessionId, 'and again');
    expect(lastUser(fake.requests.at(-1))).not.toContain('The user picked');
  });

  it("a client following one session can't pick, point or open in another", async () => {
    const { me, pane, sessionId } = await withLoginForm();
    const other = (await me.result('session.open', { cwd: project, mode: 'chat' })).sessionId as string;
    const elsewhere = new FakeMockupPane(hub);
    await elsewhere.attach(other);
    const before = pane.changes().length;

    const at = { sessionId, set: 'login form', letter: 'A' };
    const tries = [
      await elsewhere.call('mockup.pick', at),
      await elsewhere.call('mockup.open', at),
      await elsewhere.call('mockup.point', { ...at, tag: 'button', text: 'A', path: 'button' }),
    ];
    for (const reply of tries) expect(reply.ok === false && reply.error.code).toBe('notFound');
    expect(pane.changes()).toHaveLength(before);

    await turn(me, sessionId, 'go on');
    expect(lastUser(fake.requests.at(-1))).not.toMatch(/The user (picked|pointed)/);
  });

  it('mockup.point with an unknown letter is invalid and changes nothing', async () => {
    const { me, pane, sessionId } = await withLoginForm();
    const before = pane.changes().length;
    const reply = await pane.mockup('mockup.point', {
      set: 'login form',
      letter: 'C',
      tag: 'button',
      text: 'Sign in',
      path: 'form > button',
    });
    expect(reply.ok === false && reply.error).toEqual({ code: 'invalid', message: 'login form has A and B, not C.' });
    const pick = await pane.mockup('mockup.pick', { set: 'nope', letter: 'A' });
    expect(pick.ok === false && pick.error.code).toBe('invalid');
    expect(pane.changes()).toHaveLength(before);
    await turn(me, sessionId, 'go on');
    expect(lastUser(fake.requests.at(-1))).not.toContain('pointed at');
    expect(lastUser(fake.requests.at(-1))).not.toContain('picked');
  });

  it('mockup.point goes to <context> as the mockup page reports it, once', async () => {
    const { me, pane, sessionId } = await withLoginForm();
    const reply = await pane.mockup('mockup.point', {
      set: 'login form',
      letter: 'A',
      tag: 'BUTTON',
      text: 'Sign\nin',
      path: 'form > button',
    });
    expect(reply.ok).toBe(true);
    await turn(me, sessionId, 'make it bigger');
    expect(lastUser(fake.requests.at(-1))).toContain(
      'In login form A the user pointed at: button "Sign in" at "form > button", as the mockup page reports it',
    );
    await turn(me, sessionId, 'and again');
    expect(lastUser(fake.requests.at(-1))).not.toContain('pointed at');
  });

  it('mockup.open changes the open version and <context> says so', async () => {
    const { me, pane, sessionId } = await withLoginForm();
    const reply = await pane.mockup('mockup.open', { set: 'login form', letter: 'A' });
    expect(reply.ok).toBe(true);
    expect(pane.changes().at(-1)?.mockups.open).toEqual({ set: 'login form', letter: 'A' });
    await turn(me, sessionId, 'this one');
    expect(lastUser(fake.requests.at(-1))).toContain('Mockup open in the Mockups pane: login form A');
  });

  it('mockup.keep is unavailable for now', async () => {
    const { pane } = await withLoginForm();
    const reply = await pane.mockup('mockup.keep', { set: 'login form', letter: 'A', path: 'mockups/a.html' });
    expect(reply.ok === false && reply.error).toEqual({
      code: 'unavailable',
      message: 'Keep comes in a later version of quail.',
    });
  });

  it('mockup.picture with no picture waiting is stale', async () => {
    const { pane } = await withLoginForm();
    const reply = await pane.mockup('mockup.picture', { pictureId: 'p1', outline: 'page' });
    expect(reply.ok === false && reply.error.code).toBe('stale');
  });

  it('mockups.changed and mockup.picture.requested are not replayed', async () => {
    const { sessionId } = await withLoginForm();
    const late = new FakeMockupPane(hub);
    await late.attach(sessionId);
    expect(late.changes()).toEqual([]);
  });

  it('the stdio helper refuses mockup methods', async () => {
    const frames: Frame[] = [];
    const host = new SessionHost({ config: config(), send: (f) => frames.push(f) });
    const ask = async (method: string, params: Record<string, unknown>) => {
      nextRequest += 1;
      const requestId = `h${nextRequest}`;
      await host.handle({ kind: 'request', requestId, method, params } as Extract<Frame, { kind: 'request' }>);
      return frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === requestId);
    };
    const opened = await ask('session.open', { cwd: project, mode: 'chat' });
    const sessionId = (opened?.ok && opened.result.sessionId) as string;
    const at = { sessionId, set: 'login form', letter: 'A' };
    for (const [method, params] of [
      ['mockup.html', at],
      ['mockup.open', at],
      ['mockup.pick', at],
      ['mockup.point', { ...at, tag: 'b', text: '', path: '' }],
      ['mockup.keep', { ...at, path: 'a.html' }],
      ['mockup.picture', { sessionId, pictureId: 'p', outline: '' }],
    ] as const) {
      const reply = await ask(method, params);
      expect(reply?.ok === false && reply.error.code, method).toBe('unavailable');
    }
    const snapshot = await ask('session.snapshot', { sessionId });
    expect(snapshot?.ok && 'mockups' in snapshot.result).toBe(false);
    await host.closeAll();
  });
});
