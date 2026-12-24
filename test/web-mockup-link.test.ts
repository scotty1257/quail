import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { CAPABILITIES, decodeFrame, MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol';
import type { MockupSummary } from '../src/mockup/limits';
import { MOCKUP_TOOL } from '../src/tools/mockup';
import { Connection, type EventFrame, RequestError, type WebSocketLike } from '../web/src/connection';
import { type MockupConnection, sessionMockupSource } from '../web/src/mockup/link';
import { Conversations } from '../web/src/store';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
let hub: SessionHub;
let root = '';

beforeAll(() => fake.start());
afterAll(() => fake.close());

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    models,
    memory: { capture: 'off', remote: '' },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
  };
}

beforeEach(() => {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'quail-mocklink-')));
  vi.stubEnv('QUAIL_CONFIG_DIR', realpathSync(mkdtempSync(join(tmpdir(), 'quail-mocklink-config-'))));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-mocklink-root-')));
  hub = new SessionHub({ config: testConfig(), roots: [root] });
});
afterEach(async () => {
  await hub.closeAll();
  vi.unstubAllEnvs();
});

/** A socket wired into the hub as src/web/wschannel.ts wires a browser's. */
class HubSocket implements WebSocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  private conn = hub.attach({ send: (f) => this.deliver(JSON.stringify(f)) });

  constructor() {
    setTimeout(() => this.onopen?.(), 0);
  }

  send(text: string): void {
    const decoded = decodeFrame(text);
    if (!decoded.ok) throw new Error(decoded.message);
    const frame = decoded.frame;
    if (frame.kind === 'hello')
      this.deliver(
        JSON.stringify({
          kind: 'ready',
          protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
          engine: { version: 'test' },
          capabilities: [...CAPABILITIES],
          limits: { maxFrameBytes: MAX_FRAME_BYTES },
        }),
      );
    else if (frame.kind === 'request') void this.conn.handle(frame);
  }

  close(): void {
    this.conn.detach();
  }

  private deliver(data: unknown): void {
    setTimeout(() => this.onmessage?.({ data }), 0);
  }
}

function connect(): Connection {
  const connection = new Connection({ url: 'wss://quail.example/ws', socket: () => new HubSocket() });
  connection.connect();
  return connection;
}

async function waitFor<T>(pick: () => T | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = pick();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('the mockups through the connection', () => {
  it('Conversations keeps the summary per session, from mockups.changed and from the attach reply', async () => {
    const connection = connect();
    const conversations = new Conversations(connection);
    const sessionId = await conversations.open({ cwd: root, mode: 'chat' });
    // A new conversation has none, and the engine says nothing until it has some.
    expect(conversations.get(sessionId)?.mockups).toBeUndefined();
    fake.script = [
      {
        tool_calls: [
          { function: { name: MOCKUP_TOOL, arguments: { action: 'show', name: 'toggle row', html: '<p>A</p>' } } },
        ],
      },
      { content: 'ok' },
    ];
    await conversations.submit(sessionId, 'a toggle row');
    const shown = await waitFor(() => conversations.get(sessionId)?.mockups?.sets[0], 'the set');
    expect(shown.name).toBe('toggle row');

    // A second page attaching later takes the summary from the attach reply: mockups.changed is never replayed.
    const later = new Conversations(connect());
    await later.attach(sessionId);
    expect(later.get(sessionId)?.mockups).toEqual(conversations.get(sessionId)?.mockups);

    // And the page fetches the version's page by its set and letter.
    const source = sessionMockupSource(connection, sessionId, conversations);
    expect(await source.fetchHtml('toggle row', 'A', shown.versions[0].changedAt)).toEqual({
      html: '<p>A</p>',
      width: 'desktop',
    });
    source.close();
  });
});

/** A connection that records requests, answers them as `answer` says, and lets a test send it events. */
function fakeConnection(answer: (method: string) => Promise<Record<string, unknown>> = async () => ({})) {
  const listeners = new Set<(f: EventFrame) => void>();
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  let seq = 0;
  const connection: MockupConnection = {
    request: (async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      return answer(method);
    }) as MockupConnection['request'],
    onEvent: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const emit = (sessionId: string, controller: NonNullable<EventFrame['controller']>) => {
    seq += 1;
    const frame = { kind: 'event', sessionId, seq, controller } as EventFrame;
    for (const fn of listeners) fn(frame);
  };
  return { connection, requests, emit };
}

const summary = (changedAt: number): MockupSummary => ({
  sets: [{ name: 'login form', versions: [{ letter: 'A', width: 'phone', changedAt }], pick: null }],
  open: { set: 'login form', letter: 'A' },
});

describe('sessionMockupSource', () => {
  it('follows mockups.changed for its own session when it has no store', () => {
    const { connection, emit } = fakeConnection();
    const source = sessionMockupSource(connection, 's1');
    const seen: (MockupSummary | undefined)[] = [];
    source.onMockups((m) => seen.push(m));
    emit('s2', { kind: 'mockups.changed', mockups: summary(2) });
    emit('s1', { kind: 'mockups.changed', mockups: summary(1) });
    expect(seen).toEqual([summary(1)]);
  });

  it('fetchHtml asks once per set, letter and changedAt, and again after a change', async () => {
    const { connection, requests } = fakeConnection(async () => ({ html: '<p>x</p>', width: 'phone' }));
    const source = sessionMockupSource(connection, 's1');
    await source.fetchHtml('login form', 'A', 1);
    await source.fetchHtml('login form', 'A', 1);
    expect(requests).toEqual([{ method: 'mockup.html', params: { sessionId: 's1', set: 'login form', letter: 'A' } }]);
    await source.fetchHtml('login form', 'B', 1);
    await source.fetchHtml('login form', 'A', 2);
    expect(requests).toHaveLength(3);
  });

  it('a failed fetchHtml is not kept', async () => {
    let fail = true;
    const { connection, requests } = fakeConnection(async () => {
      if (fail) throw new Error('gone');
      return { html: '<p>x</p>', width: 'phone' };
    });
    const source = sessionMockupSource(connection, 's1');
    await expect(source.fetchHtml('login form', 'A', 1)).rejects.toThrow('gone');
    fail = false;
    expect(await source.fetchHtml('login form', 'A', 1)).toEqual({ html: '<p>x</p>', width: 'phone' });
    expect(requests).toHaveLength(2);
  });

  it('fetchHtml gets the page once the connection is back when it dropped before the answer', async () => {
    let drops = 2;
    const { connection, requests } = fakeConnection(async () => {
      if (drops-- > 0) throw new RequestError('offline', 'The connection dropped.');
      return { html: '<p>x</p>', width: 'phone' };
    });
    const source = sessionMockupSource(connection, 's1');
    expect(await source.fetchHtml('login form', 'A', 1)).toEqual({ html: '<p>x</p>', width: 'phone' });
    expect(requests).toHaveLength(3);
  });

  it("onPictureRequest passes each pictureId once and ignores another session's", () => {
    const { connection, emit } = fakeConnection();
    const source = sessionMockupSource(connection, 's1');
    const asked: string[] = [];
    source.onPictureRequest((r) => asked.push(`${r.pictureId}:${r.set}:${r.letter}`));
    const request = (pictureId: string) =>
      ({ kind: 'mockup.picture.requested', pictureId, set: 'login form', letter: 'B' }) as const;
    emit('s2', request('other'));
    emit('s1', request('p1'));
    emit('s1', request('p1'));
    expect(asked).toEqual(['p1:login form:B']);
  });

  it('passes on the new summary before a request that comes while the store is still catching up', async () => {
    const { connection, emit } = fakeConnection();
    // Attached again after a drop: the summary comes with the reply, and what ends the catch-up is still on its way.
    const reconnected = {
      ...connection,
      follow: () => {},
      onState: () => () => {},
      onSaved: () => () => {},
      request: (method: string) =>
        method === 'session.snapshot' ? new Promise(() => {}) : Promise.resolve({ mockups: summary(1) }),
    } as unknown as Connection;
    const conversations = new Conversations(reconnected);
    await conversations.attach('s1');
    const source = sessionMockupSource(connection, 's1', conversations);
    const heard: unknown[] = [];
    source.onMockups((m) => heard.push(m?.sets[0].versions[0].changedAt));
    source.onPictureRequest((r) => heard.push(r.pictureId));
    // The version is replaced, then its picture is asked for: a page fetched for changedAt 1 would be the old one.
    emit('s1', { kind: 'mockups.changed', mockups: summary(2) });
    emit('s1', { kind: 'mockup.picture.requested', pictureId: 'p1', set: 'login form', letter: 'A' });
    expect(conversations.caughtUp('s1')).toBe(false);
    expect(heard).toEqual([1, 2, 'p1']);
  });

  it('answerPicture sends once per pictureId', () => {
    const { connection, requests } = fakeConnection();
    const source = sessionMockupSource(connection, 's1');
    source.answerPicture({ pictureId: 'p1', png: 'AAAA', contentHeight: 800, outline: 'page' });
    source.answerPicture({ pictureId: 'p1', png: 'AAAA', contentHeight: 800, outline: 'page' });
    source.answerPicture({ pictureId: 'p2', png: 'AAAA', contentHeight: 800, outline: 'page', error: 'no canvas' });
    expect(requests).toEqual([
      {
        method: 'mockup.picture',
        params: { sessionId: 's1', pictureId: 'p1', png: 'AAAA', contentHeight: 800, outline: 'page' },
      },
      {
        method: 'mockup.picture',
        params: { sessionId: 's1', pictureId: 'p2', outline: 'page', error: 'no canvas' },
      },
    ]);
  });

  it('sends a picture again when the connection dropped before the engine had it', async () => {
    let drops = 2;
    const { connection, requests } = fakeConnection(async () => {
      if (drops-- > 0) throw new RequestError('offline', 'The connection dropped.');
      return { accepted: true };
    });
    const source = sessionMockupSource(connection, 's1');
    source.answerPicture({ pictureId: 'p1', png: 'AAAA', contentHeight: 800, outline: 'page' });
    await new Promise((r) => setTimeout(r, 0));
    expect(requests.map((r) => [r.method, r.params.png])).toEqual(Array(3).fill(['mockup.picture', 'AAAA']));
  });

  it('open, pick and point send their methods under the session id', () => {
    const { connection, requests } = fakeConnection();
    const source = sessionMockupSource(connection, 's1');
    source.open('login form', 'B');
    source.pick('login form', 'B');
    source.point('login form', 'B', { tag: 'button', text: 'Sign in', path: 'form > button' });
    void source.keep('login form', 'B', 'mockups/login-form-b.html');
    expect(requests).toEqual([
      { method: 'mockup.open', params: { sessionId: 's1', set: 'login form', letter: 'B' } },
      { method: 'mockup.pick', params: { sessionId: 's1', set: 'login form', letter: 'B' } },
      {
        method: 'mockup.point',
        params: {
          sessionId: 's1',
          set: 'login form',
          letter: 'B',
          tag: 'button',
          text: 'Sign in',
          path: 'form > button',
        },
      },
      {
        method: 'mockup.keep',
        params: { sessionId: 's1', set: 'login form', letter: 'B', path: 'mockups/login-form-b.html' },
      },
    ]);
  });

  it('stops passing anything on once closed', () => {
    const { connection, emit } = fakeConnection();
    const source = sessionMockupSource(connection, 's1');
    const seen: unknown[] = [];
    source.onMockups((m) => seen.push(m));
    source.onPictureRequest((r) => seen.push(r));
    source.close();
    emit('s1', { kind: 'mockups.changed', mockups: summary(1) });
    emit('s1', { kind: 'mockup.picture.requested', pictureId: 'p', set: 'login form', letter: 'A' });
    expect(seen).toEqual([]);
  });
});
