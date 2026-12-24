import { copyFileSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { PICTURE_TIMEOUT_MS } from '../src/engine/mockuplink';
import { CAPABILITIES, decodeFrame, MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol';
import { SNAPSHOT_TIMEOUT_MS } from '../src/engine/viewerlink';
import type { Scene } from '../src/model3d/scene';
import * as store from '../src/store/db';
import { Connection, type EventFrame, RequestError, type WebSocketLike } from '../web/src/connection';
import { PICTURE_WAIT_MS } from '../web/src/pictureanswer';
import { Conversations } from '../web/src/store';
import { heldSnapshots, sessionViewerSource, type ViewerConnection } from '../web/src/viewer/link';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
let hub: SessionHub;
let root = '';
const fixture = (name: string) => join(__dirname, 'fixtures', 'model3d', name);

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.close());

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models,
    memory: { capture: 'off', remote: '' },
  };
}

beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-viewer-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-viewer-root-')));
  hub = new SessionHub({ config: testConfig(), roots: [root] });
});
afterEach(() => hub.closeAll());

/**
 * A socket wired into the hub as src/web/wschannel.ts wires a browser's: text frames both ways, and binary from the
 * hub delivered as an ArrayBuffer, as a WebSocket with binaryType 'arraybuffer' (or Electron's port) hands it over.
 */
class BinarySocket implements WebSocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];
  binaries = 0;
  private conn = hub.attach({
    send: (f) => this.deliver(JSON.stringify(f)),
    sendBinary: (bytes) => {
      this.binaries += 1;
      this.deliver(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    },
    maxBinaryBytes: 64 << 20,
  });

  constructor() {
    setTimeout(() => this.onopen?.(), 0);
  }

  send(text: string): void {
    this.sent.push(text);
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

function connect() {
  const sockets: BinarySocket[] = [];
  const connection = new Connection({
    url: 'wss://quail.example/ws',
    socket: () => {
      const s = new BinarySocket();
      sockets.push(s);
      return s;
    },
  });
  connection.connect();
  return { connection, sockets };
}

/** Gives up under vitest's own 5 s, so a test that waits for what never comes says what that was. */
async function waitFor<T>(pick: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 4000;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A project folder holding the fixtures, and a conversation open in it. */
async function conversationWithParts(conversations: Conversations): Promise<string> {
  const dir = join(root, `p${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir);
  copyFileSync(fixture('cube.stl'), join(dir, 'cube.stl'));
  copyFileSync(fixture('plate-hole.stl'), join(dir, 'plate-hole.stl'));
  return conversations.open({ cwd: dir, mode: 'chat' });
}

describe('the scene and part through the connection', () => {
  it('Conversations keeps the scene per session, from viewer.scene and from the attach reply', async () => {
    const { connection } = connect();
    const conversations = new Conversations(connection);
    const sessionId = await conversationWithParts(conversations);
    expect(conversations.get(sessionId)?.viewer).toBeUndefined();
    await connection.request('command.invoke', { sessionId, line: '/view3d cube.stl' });
    const shown = await waitFor(() => conversations.get(sessionId)?.viewer?.scene ?? undefined, 'the scene');
    expect(shown.file.path.endsWith('cube.stl')).toBe(true);

    // A second page attaching later takes the scene from the attach reply: viewer.scene is never replayed.
    const later = new Conversations(connect().connection);
    await later.attach(sessionId);
    expect(later.get(sessionId)?.viewer?.scene?.file.path).toBe(shown.file.path);
    expect(later.get(sessionId)?.viewer?.meshId).toBe(conversations.get(sessionId)?.viewer?.meshId);
  });

  it('requestBinary resolves with the reply and the binary message that follows it', async () => {
    const { connection } = connect();
    const conversations = new Conversations(connection);
    const sessionId = await conversationWithParts(conversations);
    await connection.request('command.invoke', { sessionId, line: '/view3d cube.stl' });
    const { result, bytes } = await connection.requestBinary('viewer.mesh', { sessionId });
    expect(bytes).toBeInstanceOf(ArrayBuffer);
    expect(result.bytes).toBe(bytes.byteLength);
  });

  it('requestBinary rejects on an error reply and waits for no binary', async () => {
    const { connection } = connect();
    const conversations = new Conversations(connection);
    const sessionId = await conversationWithParts(conversations);
    await expect(connection.requestBinary('viewer.mesh', { sessionId })).rejects.toMatchObject({
      code: 'notFound',
    });
  });

  it('sessionViewerSource refetches the part only when meshId changes', async () => {
    const { connection, sockets } = connect();
    const conversations = new Conversations(connection);
    const sessionId = await conversationWithParts(conversations);
    const source = sessionViewerSource(connection, sessionId, conversations);
    const seen: (Scene | undefined)[] = [];
    source.onScene((scene) => seen.push(scene));
    await connection.request('command.invoke', { sessionId, line: '/view3d cube.stl' });
    await waitFor(() => seen.at(-1), 'the cube scene');

    const cube = await source.fetchPart();
    expect(cube.faces).toHaveLength(6);
    expect(await source.fetchPart()).toBe(cube);
    expect(sockets[0].binaries).toBe(1);

    // The owner turns the view: a new scene, the same mesh.
    const camera = { ...seen.at(-1)!.camera, azimuth: 80 };
    source.sendCamera(camera);
    await waitFor(() => (seen.at(-1)?.camera.azimuth === 80 ? 1 : undefined), 'the echo');
    expect(await source.fetchPart()).toBe(cube);

    // The owner cuts the part in the pane: the engine's scene takes the clip, so a snapshot shows it too.
    await source.sendClip({ axis: 'x', position: 0.4, flip: true });
    await waitFor(() => (seen.at(-1)?.clip?.position === 0.4 ? 1 : undefined), 'the clip echo');
    await source.sendClip(null);
    await waitFor(() => (seen.at(-1)?.clip === undefined ? 1 : undefined), 'the clip cleared');
    expect(sockets[0].binaries).toBe(1);

    await connection.request('command.invoke', { sessionId, line: '/view3d plate-hole.stl' });
    await waitFor(() => (seen.at(-1)?.file.path.endsWith('plate-hole.stl') ? 1 : undefined), 'the plate scene');
    const plate = await source.fetchPart();
    expect(plate.meshId).not.toBe(cube.meshId);
    expect(sockets[0].binaries).toBe(2);
  });

  it('never sends binary to the engine', async () => {
    const { connection, sockets } = connect();
    const conversations = new Conversations(connection);
    const sessionId = await conversationWithParts(conversations);
    const source = sessionViewerSource(connection, sessionId, conversations);
    await connection.request('command.invoke', { sessionId, line: '/view3d cube.stl' });
    await waitFor(() => conversations.get(sessionId)?.viewer?.scene ?? undefined, 'the scene');
    await source.fetchPart();
    source.sendSelection(['f1']);
    await waitFor(() => (conversations.get(sessionId)?.viewer?.scene?.selection[0] === 'f1' ? 1 : undefined), 'select');
    expect(sockets[0].sent.every((s) => typeof s === 'string')).toBe(true);
  });
});

/** A connection that records requests, answers them as `answer` says, and lets a test send it events. */
function fakeConnection(answer: () => Promise<Record<string, unknown>> = async () => ({})) {
  const listeners = new Set<(f: EventFrame) => void>();
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  let seq = 0;
  const connection: ViewerConnection = {
    request: (async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      return answer();
    }) as ViewerConnection['request'],
    requestBinary: (async () => {
      throw new Error('no part here');
    }) as ViewerConnection['requestBinary'],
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

describe('a part asked for as the connection drops', () => {
  it('is asked for again on the next connection, and fails only when the engine says so', async () => {
    const { connection, emit } = fakeConnection();
    const answers = [
      new RequestError('offline', 'The connection dropped.'),
      new RequestError('offline', 'The connection dropped.'),
      new RequestError('notFound', 'No 3D part is open.'),
    ];
    let asked = 0;
    connection.requestBinary = (async () => {
      throw answers[asked++];
    }) as ViewerConnection['requestBinary'];
    const source = sessionViewerSource(connection, 's1');
    emit('s1', { kind: 'viewer.scene', scene: {}, meshId: 'm1' } as never);
    await expect(source.fetchPart()).rejects.toThrow('No 3D part is open.');
    expect(asked).toBe(3);
  });
});

describe('snapshot requests', () => {
  const request = (snapshotId: string) =>
    ({ kind: 'viewer.snapshot.requested', snapshotId, numbers: 'faces' }) as NonNullable<EventFrame['controller']>;

  it('sessionViewerSource answers a snapshot request once and ignores one for another session', () => {
    const { connection, requests, emit } = fakeConnection();
    const source = sessionViewerSource(connection, 's1');
    const asked: string[] = [];
    source.onSnapshotRequest((id, numbers) => {
      asked.push(`${id}:${numbers}`);
      source.answerSnapshot({ snapshotId: id, png: 'AAAA', visible: [{ name: 'f1', share: 0.5 }], hiddenFlags: [] });
      source.answerSnapshot({ snapshotId: id, png: 'AAAA', visible: [], hiddenFlags: [] });
    });
    emit('s2', request('other'));
    emit('s1', request('a'));
    emit('s1', request('a'));
    expect(asked).toEqual(['a:faces']);
    expect(requests).toEqual([
      {
        method: 'viewer.snapshot',
        params: {
          sessionId: 's1',
          snapshotId: 'a',
          png: 'AAAA',
          visible: [{ name: 'f1', share: 0.5 }],
          hiddenFlags: [],
        },
      },
    ]);
  });

  it('passes on the new scene before a request that comes while the store is still catching up', async () => {
    const { connection, emit } = fakeConnection();
    const sceneOf = (name: string) => ({ file: { path: `/p/${name}.stl` } }) as Scene;
    // Attached again after a drop: the scene comes with the reply, and what ends the catch-up is still on its way.
    const reconnected = {
      ...connection,
      follow: () => {},
      onState: () => () => {},
      onSaved: () => () => {},
      request: (method: string) =>
        method === 'session.snapshot'
          ? new Promise(() => {})
          : Promise.resolve({ viewer: { scene: sceneOf('old'), meshId: 'mesh-1' } }),
    } as unknown as Connection;
    const conversations = new Conversations(reconnected);
    await conversations.attach('s1');
    const source = sessionViewerSource(connection, 's1', conversations);
    const heard: (string | undefined)[] = [];
    source.onScene((_, meshId) => heard.push(meshId));
    source.onSnapshotRequest((id) => heard.push(id));
    emit('s1', { kind: 'viewer.scene', scene: sceneOf('new'), meshId: 'mesh-2' });
    emit('s1', request('a'));
    expect(conversations.caughtUp('s1')).toBe(false);
    expect(heard).toEqual(['mesh-1', 'mesh-2', 'a']);
  });

  it('sends an error answer with empty lists and no picture', () => {
    const { connection, requests } = fakeConnection();
    const source = sessionViewerSource(connection, 's1');
    source.answerSnapshot({
      snapshotId: 'b',
      png: 'AAAA',
      visible: [{ name: 'f1', share: 1 }],
      hiddenFlags: [3],
      error: 'too large',
    });
    expect(requests[0].params).toEqual({
      sessionId: 's1',
      snapshotId: 'b',
      visible: [],
      hiddenFlags: [],
      error: 'too large',
    });
  });

  const picture = { snapshotId: 'a', png: 'AAAA', visible: [], hiddenFlags: [] };

  it('sends an answer again when the connection dropped before the engine had it', async () => {
    let drops = 2;
    const { connection, requests } = fakeConnection(async () => {
      if (drops-- > 0) throw new RequestError('offline', 'The connection dropped.');
      return { accepted: true };
    });
    sessionViewerSource(connection, 's1').answerSnapshot(picture);
    await new Promise((r) => setTimeout(r, 0));
    expect(requests.map((r) => [r.method, r.params.png])).toEqual(Array(3).fill(['viewer.snapshot', 'AAAA']));
  });

  it('is sent again for as long as the engine waits for it', () => {
    expect([PICTURE_WAIT_MS, PICTURE_WAIT_MS]).toEqual([SNAPSHOT_TIMEOUT_MS, PICTURE_TIMEOUT_MS]);
  });

  it('sends an answer once when the engine refuses it, and stops once the engine no longer waits', async () => {
    const refused = fakeConnection(async () => {
      throw new RequestError('stale', 'That snapshot was already answered.');
    });
    sessionViewerSource(refused.connection, 's1').answerSnapshot(picture);
    await new Promise((r) => setTimeout(r, 0));
    expect(refused.requests).toHaveLength(1);

    // A line so slow that every connection drops with the picture half sent, four seconds in.
    vi.useFakeTimers();
    try {
      const slow = fakeConnection(async () => {
        vi.setSystemTime(Date.now() + 4000);
        throw new RequestError('offline', 'The connection dropped.');
      });
      sessionViewerSource(slow.connection, 's1').answerSnapshot(picture);
      await vi.advanceTimersByTimeAsync(0);
      expect(slow.requests).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops passing requests on once the listener is removed', () => {
    const { connection, emit } = fakeConnection();
    const source = sessionViewerSource(connection, 's1');
    const asked: string[] = [];
    const off = source.onSnapshotRequest((id) => asked.push(id));
    off();
    emit('s1', request('c'));
    expect(asked).toEqual([]);
  });

  it('sends the owner actions under its session', () => {
    const { connection, requests } = fakeConnection();
    const source = sessionViewerSource(connection, 's1');
    source.sendSelection(['f1', 'e2']);
    source.sendFlag({ target: 'f1', text: 'here' });
    void source.sendClip({ axis: 'y', position: 0.5, flip: false });
    expect(requests).toEqual([
      { method: 'viewer.select', params: { sessionId: 's1', selection: ['f1', 'e2'] } },
      { method: 'viewer.flag', params: { sessionId: 's1', target: 'f1', text: 'here' } },
      { method: 'viewer.clip', params: { sessionId: 's1', clip: { axis: 'y', position: 0.5, flip: false } } },
    ]);
  });
});

describe('heldSnapshots', () => {
  const request = (snapshotId: string) =>
    ({ kind: 'viewer.snapshot.requested', snapshotId, numbers: 'faces' }) as NonNullable<EventFrame['controller']>;

  /** A source whose part arrives when the test says, as a page that has only just connected fetches it. */
  function loading() {
    const { connection, emit } = fakeConnection();
    const inner = sessionViewerSource(connection, 's1');
    let arrive: () => void = () => {};
    const part = new Promise<never>((resolve) => {
      arrive = () => resolve({ meshId: 'm' } as never);
    });
    return { source: heldSnapshots({ ...inner, fetchPart: () => part }), emit, arrive: () => arrive() };
  }

  it('asks again, once the part has arrived, for a snapshot the pane could not draw yet', async () => {
    const { source, emit, arrive } = loading();
    const asked: string[] = [];
    source.onSnapshotRequest((id) => asked.push(id));
    void source.fetchPart();
    emit('s1', request('a'));
    expect(asked).toEqual(['a']);
    arrive();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(asked).toEqual(['a', 'a']);
  });

  it('does not ask again for a snapshot the pane answered', async () => {
    const { source, emit, arrive } = loading();
    const asked: string[] = [];
    source.onSnapshotRequest((id) => {
      asked.push(id);
      source.answerSnapshot({ snapshotId: id, png: 'AAAA', visible: [], hiddenFlags: [] });
    });
    void source.fetchPart();
    emit('s1', request('a'));
    arrive();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(asked).toEqual(['a']);
  });
});
