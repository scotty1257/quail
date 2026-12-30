import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { CAPABILITIES, decodeFrame, type Frame, MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol';
import * as store from '../src/store/db';
import { assistantClient } from '../web/src/assistantclient';
import {
  type AssistantFrame,
  Connection,
  type ConnectionState,
  type PicturesFrame,
  readSignedIn,
  type WebSocketLike,
} from '../web/src/connection';
import { liveActivity } from '../web/src/live';
import { stopWorks } from '../web/src/phase';
import {
  applyFrame,
  type ConversationState,
  Conversations,
  emptyConversation,
  MAX_CARD_OUTPUT_CHARS,
  trimOutputs,
} from '../web/src/store';
import { FakeOllama, held } from './fake-ollama';
import { NO_LOCAL_SERVER } from './helpers';

type EventFrame = Extract<Frame, { kind: 'event' }>;

const fake = new FakeOllama();
let hub: SessionHub;
let root = '';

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
    local: NO_LOCAL_SERVER,
    models,
    memory: { capture: 'off', remote: '' },
  };
}

beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-conn-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-conn-root-')));
  hub = new SessionHub({ config: testConfig(), roots: [root] });
});
afterEach(() => hub.closeAll());

/**
 * A socket wired straight into the hub, doing what src/web/wschannel.ts does on the server: hello gets ready,
 * requests go to the hub. `drop()` is the network going away.
 */
class FakeSocket implements WebSocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  /** The methods the page has asked for on this socket, in order. */
  readonly asked: string[] = [];
  private conn = hub.attach({ send: (f) => this.deliver(f) });
  private open = true;

  /** `dropOn`: the network goes away as the page asks for this method, before any answer. */
  constructor(private readonly dropOn?: string) {
    setTimeout(() => this.onopen?.(), 0);
  }

  send(text: string): void {
    const decoded = decodeFrame(text);
    if (!decoded.ok) throw new Error(decoded.message);
    const frame = decoded.frame;
    if (frame.kind === 'request') this.asked.push(frame.method);
    if (frame.kind === 'request' && frame.method === this.dropOn) this.drop();
    else if (frame.kind === 'hello') {
      this.deliver({
        kind: 'ready',
        protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
        engine: { version: 'test' },
        capabilities: [...CAPABILITIES],
        limits: { maxFrameBytes: MAX_FRAME_BYTES },
      });
    } else if (frame.kind === 'request') void this.conn.handle(frame);
  }

  close(): void {
    this.drop();
  }

  drop(): void {
    if (!this.open) return;
    this.open = false;
    this.conn.detach();
    setTimeout(() => this.onclose?.({ code: 1006 }), 0);
  }

  private deliver(frame: Frame): void {
    if (!this.open) return;
    const data = JSON.stringify(frame);
    setTimeout(() => this.open && this.onmessage?.({ data }), 0);
  }
}

/** A page's connection to the hub. `dropsOn` names, for each socket in turn, the request it drops on (FakeSocket). */
function connect(
  schedule: (ms: number, fn: () => void) => void = (_ms, fn) => setTimeout(fn, 0),
  dropsOn: (string | undefined)[] = [],
) {
  const sockets: FakeSocket[] = [];
  const states: ConnectionState[] = [];
  const connection = new Connection({
    url: 'wss://quail.example/ws',
    socket: () => {
      const s = new FakeSocket(dropsOn[sockets.length]);
      sockets.push(s);
      return s;
    },
    schedule,
  });
  connection.onState((s) => states.push(s));
  connection.connect();
  return { connection, sockets, states };
}

async function waitFor<T>(pick: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function project(): string {
  const dir = join(root, `p${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir);
  return dir;
}

const slowReply = () => ({ content: 'one two three four five six seven eight nine ten', delayMs: 15 });
const ended = (s: ConversationState | undefined) => (s?.transcript.outcome ? s : undefined);
/** The blocks without what differs between two runs of the same turn: their ids and the time they were said. */
const shape = (s: ConversationState) => s.transcript.blocks.map((b) => ({ ...b, id: undefined, at: undefined }));

describe('Connection', () => {
  it('request resolves with its reply and rejects on an error reply', async () => {
    const { connection } = connect();
    expect(await connection.request('session.live', {})).toEqual({
      sessions: [],
      roots: [root],
      notify: { on: true, afterSeconds: 20 },
    });
    await expect(connection.request('session.snapshot', { sessionId: 'nope' })).rejects.toMatchObject({
      code: 'notFound',
    });
  });

  it('keeps the engine version from the ready frame, for the Health page', async () => {
    const { connection } = connect();
    expect(connection.engineVersion).toBeUndefined();
    await connection.request('session.live', {});
    expect(connection.engineVersion).toBe('test');
  });

  it('hears that something changed for the assistant, until it listens no more', async () => {
    const { connection } = connect();
    await connection.request('session.live', {});
    const heard: AssistantFrame[] = [];
    const stop = connection.onAssistant((frame) => heard.push(frame));
    hub.assistantChanged();
    await waitFor(() => heard[0], 'the frame');
    const { view } = await assistantClient.get(connection.request.bind(connection));
    expect(heard).toEqual([
      { ...{ kind: 'assistant', rev: view.rev, state: 'elsewhere' }, ...{ waiting: 0, held: 0, recording: [] } },
    ]);
    stop();
    await assistantClient.pause(connection.request.bind(connection), {}).catch(() => {});
    hub.assistantChanged();
    await new Promise((r) => setTimeout(r, 600));
    expect(heard).toHaveLength(1);
  });

  it('asks for what each function of the assistant names', () => {
    for (const [name, ask] of Object.entries(assistantClient)) {
      const request = vi.fn();
      (ask as (request: unknown, params: unknown) => unknown)(request, { id: 7 });
      const isBare = name === 'get' || name === 'resume';
      expect(request.mock.calls).toEqual([[`assistant.${name}`, isBare ? {} : { id: 7 }]]);
    }
  });

  it('marks conversations no page here shows as running, then waiting, then at rest, and none while offline', async () => {
    const cwd = project();
    writeFileSync(join(cwd, 'a.txt'), 'v1\n');
    const edit = { path: 'a.txt', old_string: 'v1', new_string: 'v2' };
    fake.script = [{ tool_calls: [{ function: { name: 'edit_file', arguments: edit } }] }, { content: 'done' }];
    const other = connect().connection;
    const elsewhere = new Conversations(other);
    const id = await elsewhere.open({ cwd, mode: 'code' });

    const here = connect();
    const live = liveActivity(here.connection);
    const seen: (string | undefined)[] = [];
    live.subscribe(() => seen.push(live.view().get(id)));
    await here.connection.request('session.live', {});
    await elsewhere.submit(id, 'edit it');
    await waitFor(() => (live.view().get(id) === 'waiting' ? 1 : undefined), 'the waiting mark');
    expect(seen).toEqual(['running', 'waiting']);

    // A page opened now learns it from session.live, and one that loses the engine shows nothing it can't know.
    const late = connect();
    const lateLive = liveActivity(late.connection);
    await waitFor(() => (lateLive.view().get(id) === 'waiting' ? 1 : undefined), 'the mark on a new page');
    const sizes: number[] = [];
    lateLive.subscribe(() => sizes.push(lateLive.view().size));
    late.sockets.at(-1)?.drop();
    // Gone while offline, back once it has reconnected and asked again.
    await waitFor(() => (sizes.length >= 2 ? 1 : undefined), 'the marks after a reconnect');
    expect(sizes).toEqual([0, 1]);

    const waiting = elsewhere.get(id)?.transcript.blocks.find((b) => b.kind === 'approval') as { decisionId: string };
    await other.request('decision.answer', { sessionId: id, decisionId: waiting.decisionId, answer: 'no' });
    await waitFor(() => (live.view().size === 0 ? 1 : undefined), 'the marks to go');
    expect(seen).toEqual(['running', 'waiting', 'running', undefined]);
  });

  it('marks a reply no page has shown, on a page that connects later too, until a page says it was seen', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], seenWaitMs: 1 });
    const writer = connect().connection;
    const chats = new Conversations(writer);
    const live = liveActivity(connect().connection);
    fake.script = [{ content: 'Hello.' }];
    const id = await chats.open({ cwd: project(), mode: 'chat' });
    await chats.submit(id, 'hi');
    await waitFor(() => (live.view().get(id) === 'unseen' ? 1 : undefined), 'the dot');
    const late = liveActivity(connect().connection);
    await waitFor(() => (late.view().get(id) === 'unseen' ? 1 : undefined), 'the dot on a new page');
    // Running wins over it, and once that turn is stopped the reply before it is still one nobody saw.
    const { until, release } = held();
    fake.script = [{ first: 'one ', content: 'two', until }];
    const { turnId } = await chats.submit(id, 'more');
    await waitFor(() => (live.view().get(id) === 'running' ? 1 : undefined), 'the ring');
    await writer.request('turn.interrupt', { sessionId: id, turnId: turnId ?? null });
    await waitFor(() => (live.view().get(id) === 'unseen' ? 1 : undefined), 'the dot again');
    release();
    await writer.request('sessions.seen', { sessionId: id });
    await waitFor(() => (live.view().size + late.view().size === 0 ? 1 : undefined), 'the dots to go');
  });

  it('holds all of a conversation again only once what it missed offline is in', async () => {
    let reconnect: (() => void) | undefined;
    const { connection, sockets } = connect((_ms, fn) => {
      reconnect = fn;
    });
    const conversations = new Conversations(connection);
    const id = await conversations.open({ cwd: project(), mode: 'chat' });
    expect(conversations.holdsAll(id)).toBe(false);
    await waitFor(() => (conversations.holdsAll(id) ? 1 : undefined), 'the open to finish');
    sockets[0].drop();
    const retry = await waitFor(() => reconnect, 'the retry to be scheduled');
    expect(conversations.holdsAll(id)).toBe(false);
    const states: boolean[] = [];
    connection.onState((state) => {
      if (state === 'ready') states.push(conversations.holdsAll(id));
    });
    retry();
    await waitFor(() => (conversations.holdsAll(id) ? 1 : undefined), 'the missed frames');
    expect(states).toEqual([false]);
  });

  it('reconnect resumes without duplicate blocks', async () => {
    const whole = new Conversations(connect().connection);
    fake.script = [slowReply()];
    const one = await whole.open({ cwd: project(), mode: 'chat' });
    await whole.submit(one, 'count');
    const reference = await waitFor(() => ended(whole.get(one)), 'the reference run');

    const { until, release } = held();
    fake.script = [{ first: 'one ', content: 'two three four five six seven eight nine ten', until }];
    let reconnect: (() => void) | undefined;
    const { connection, sockets, states } = connect((_ms, fn) => {
      reconnect = fn;
    });
    const conversations = new Conversations(connection);
    const id = await conversations.open({ cwd: project(), mode: 'chat' });
    await conversations.submit(id, 'count');
    await waitFor(
      () => (conversations.get(id)?.transcript.blocks.some((b) => b.kind === 'assistant') ? 1 : undefined),
      'text',
    );
    const before = conversations.get(id)?.transcript.blocks.length;
    sockets[0].drop();
    // The rest of the reply is sent while the page is away: it has to be asked for again, not just waited for.
    release();
    const busy = () => hub.live().find((s) => s.sessionId === id)?.busy;
    await waitFor(() => (busy() === false ? 1 : undefined), 'the turn to end on the server');
    expect(ended(conversations.get(id))).toBeUndefined();
    expect(conversations.get(id)?.transcript.blocks).toHaveLength(before ?? 0);
    (await waitFor(() => reconnect, 'the retry to be scheduled'))();
    const after = await waitFor(() => ended(conversations.get(id)), 'the missed end of the turn');
    expect(states).toContain('offline');
    // Resumed from where it was, not built again from a snapshot.
    expect(conversations.resets(id)).toBe(0);
    expect(shape(after)).toEqual(shape(reference));
    const ids = after.transcript.blocks.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(after.transcript.gapDetected).toBe(false);
  });

  it('reset clears and rebuilds', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], eventBuffer: 3 });
    const { until, release } = held();
    fake.script = [{ first: 'one ', content: 'two three four five six seven eight nine ten', until }];
    let reconnect: (() => void) | undefined;
    const { connection, sockets } = connect((_ms, fn) => {
      reconnect = fn;
    });
    const conversations = new Conversations(connection);
    const id = await conversations.open({ cwd: project(), mode: 'chat' });
    await conversations.submit(id, 'count');
    await waitFor(
      () => (conversations.get(id)?.transcript.blocks.some((b) => b.kind === 'assistant') ? 1 : undefined),
      'text',
    );
    sockets[0].drop();
    // Let the turn finish while the client is away, so the hub's three frames no longer reach back to it.
    release();
    await waitFor(() => (hub.live()[0]?.busy === false ? 1 : undefined), 'the turn to end on the server');
    await waitFor(() => reconnect, 'the retry to be scheduled');
    reconnect?.();
    const after = await waitFor(
      () => (conversations.resets(id) > 0 ? ended(conversations.get(id)) : undefined),
      'the reset',
    );
    const kinds = after.transcript.blocks.map((b) => [b.kind, 'text' in b ? b.text : '']);
    expect(kinds).toEqual([
      ['user', 'count'],
      ['assistant', 'one two three four five six seven eight nine ten'],
    ]);
  });

  /** A finished turn in a conversation one page opened, and a second page attaching to it afterwards. */
  async function attachAfterATurn() {
    fake.script = [slowReply()];
    const first = new Conversations(connect().connection);
    const id = await first.open({ cwd: project(), mode: 'chat' });
    await first.submit(id, 'count');
    const live = await waitFor(() => ended(first.get(id)), 'the turn to end');
    const second = new Conversations(connect().connection);
    const caughtUpAt: number[] = [];
    second.subscribe(() => {
      const s = second.get(id);
      if (s?.caughtUp && caughtUpAt.length === 0) caughtUpAt.push(s.lastSeq);
    });
    await second.attach(id);
    await waitFor(() => (second.caughtUp(id) ? true : undefined), 'the fence to come back');
    return { id, live, second, caughtUpAt };
  }

  it("catches up only once an attach's replay is all in: the fence comes back after its last frame", async () => {
    const { id, live, second, caughtUpAt } = await attachAfterATurn();
    expect(second.resets(id)).toBe(0);
    expect(caughtUpAt).toEqual([live.lastSeq]);
  });

  it('catches up only once a reset replay is all in, when the hub no longer holds the frames', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], eventBuffer: 3 });
    const { id, live, second, caughtUpAt } = await attachAfterATurn();
    // A fresh connection attaches twice (the call, then its ready re-attaching what it follows): two resets, two
    // fences, and only the newer one's answer counts.
    expect(second.resets(id)).toBeGreaterThan(0);
    expect(caughtUpAt).toEqual([live.lastSeq]);
  });

  it('catches up only once a rebuild is all in: the fence after a transcript.reset comes back after its last frame', async () => {
    fake.script = [{ content: 'First answer.' }, { content: 'Second answer.' }];
    const { connection } = connect();
    const conversations = new Conversations(connection);
    const id = await conversations.open({ cwd: project(), mode: 'chat' });
    await waitFor(() => (conversations.caughtUp(id) ? true : undefined), 'the open to catch up');
    await conversations.submit(id, 'one');
    await waitFor(() => ended(conversations.get(id)), 'the first turn');
    await conversations.submit(id, 'two');
    await waitFor(
      () =>
        conversations.get(id)?.transcript.blocks.filter((b) => b.kind === 'assistant').length === 2 ? 1 : undefined,
      'the second turn',
    );
    await waitFor(() => (conversations.get(id)?.status.busy === false ? 1 : undefined), 'the second turn to end');
    const frames: EventFrame[] = [];
    connection.onEvent((f) => frames.push(f));
    const caughtUpAt: number[] = [];
    conversations.subscribe(() => {
      const s = conversations.get(id);
      if (frames.length > 0 && s?.caughtUp && caughtUpAt.length === 0) caughtUpAt.push(s.lastSeq);
    });
    await connection.request('session.revise', { sessionId: id, action: 'delete', turn: 2 });
    await waitFor(() => caughtUpAt[0], 'the fence after the reset');
    // The rebuild is the first turn again, ending with its turn.ended; the fence comes back after all of it.
    const reset = frames.findIndex((f) => f.controller?.kind === 'transcript.reset');
    const rebuilt = frames.slice(reset).findLast((f) => f.controller?.kind === 'turn.ended');
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(rebuilt?.turnId).toBe('saved-1');
    expect(caughtUpAt[0]).toBeGreaterThanOrEqual(rebuilt?.seq ?? Number.POSITIVE_INFINITY);
  });

  it('backs off from 1 s, doubling to 30 s, and says signed out when the server refuses', async () => {
    const delays: number[] = [];
    let signedIn = true;
    const refused = (): WebSocketLike => {
      const s: WebSocketLike = { onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} };
      setTimeout(() => s.onclose?.({ code: 1006 }), 0);
      return s;
    };
    const states: ConnectionState[] = [];
    const connection = new Connection({
      url: 'wss://quail.example/ws',
      socket: refused,
      probeSignedIn: async () => signedIn,
      schedule: (ms, fn) => {
        delays.push(ms);
        if (delays.length < 7) setTimeout(fn, 0);
        else {
          signedIn = false;
          setTimeout(fn, 0);
        }
      },
    });
    connection.onState((s) => states.push(s));
    connection.connect();
    await waitFor(() => (states.at(-1) === 'signedOut' ? 1 : undefined), 'signed out');
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
});

describe('a connection that drops again before the engine has answered', () => {
  it('still follows its conversation: the attach is asked for again on the next socket', async () => {
    fake.script = [{ content: 'First answer.' }, { content: 'Second answer.' }];
    // The first socket is dropped by hand; the second drops as the page attaches, and so does the third.
    const { connection, sockets, states } = connect(undefined, [undefined, 'session.attach', 'session.attach']);
    const conversations = new Conversations(connection);
    const id = await conversations.open({ cwd: project(), mode: 'chat' });
    await conversations.submit(id, 'one');
    await waitFor(() => ended(conversations.get(id)), 'the first turn');
    sockets[0].drop();
    await waitFor(() => (sockets.length === 4 && states.at(-1) === 'ready' ? 1 : undefined), 'the fourth socket');
    await conversations.submit(id, 'two');
    expect(sockets[3].asked[0]).toBe('session.attach');
    const answers = () => conversations.get(id)?.transcript.blocks.filter((b) => b.kind === 'assistant') ?? [];
    await waitFor(() => (answers().length === 2 ? 1 : undefined), 'the second answer');
    expect(conversations.get(id)?.transcript.gapDetected).toBe(false);
  });

  it('opens a conversation from its link once the connection holds, and says nothing of the drop', async () => {
    fake.script = [{ content: 'First answer.' }];
    const first = new Conversations(connect().connection);
    const id = await first.open({ cwd: project(), mode: 'chat' });
    await first.submit(id, 'one');
    await waitFor(() => ended(first.get(id)), 'the turn');

    const link = connect(undefined, ['session.attach', 'session.attach']);
    const conversations = new Conversations(link.connection);
    await conversations.attach(id);
    expect(link.sockets).toHaveLength(3);
    await waitFor(() => (conversations.caughtUp(id) ? 1 : undefined), 'the replay');
    expect(ended(conversations.get(id))?.transcript.blocks.map((b) => b.kind)).toEqual(['user', 'assistant']);
  });

  it("gives the engine's refusal of a link it was asked for again over a drop", async () => {
    const link = connect(undefined, ['session.attach']);
    await expect(new Conversations(link.connection).attach('nope')).rejects.toMatchObject({ code: 'notFound' });
    expect(link.sockets).toHaveLength(2);
  });

  it.each([
    ['a link to it', false],
    ['a conversation already on the page', true],
  ])('stops asking for a conversation that takes the engine down each time (%s), and says so', async (_which, open) => {
    fake.script = [{ content: 'Hello.' }];
    const owner = connect();
    const theirs = new Conversations(owner.connection);
    const id = await theirs.open({ cwd: project(), mode: 'chat' });
    // Every attach from here on is met by a dropped connection, as when the engine dies of it.
    const always = Array.from({ length: 20 }, () => 'session.attach');
    const { connection, sockets, states } = connect(undefined, open ? [undefined, ...always] : always);
    const conversations = new Conversations(connection);
    if (open) {
      await conversations.attach(id);
      sockets[0].drop();
    } else {
      await expect(conversations.attach(id)).rejects.toThrow('stopped trying');
    }
    await waitFor(() => conversations.stopped(id), 'the page to stop');
    await waitFor(() => (states.at(-1) === 'ready' ? 1 : undefined), 'ready');
    await new Promise((r) => setTimeout(r, 30));
    const tried = sockets.filter((s) => s.asked.includes('session.attach')).length - (open ? 1 : 0);
    expect(tried).toBe(5);
    expect(states.at(-1)).toBe('ready');
    expect(conversations.stopped(id)?.message).toContain('5 times in a row');
  });

  it('forgets earlier drops once an attach is answered, and asks again when the owner does', async () => {
    fake.script = [{ content: 'Hello.' }];
    const owner = connect();
    const id = await new Conversations(owner.connection).open({ cwd: project(), mode: 'chat' });
    const drop = 'session.attach';
    // Four drops and an answer, then five in a row.
    const { connection, sockets } = connect(undefined, [
      drop,
      drop,
      drop,
      drop,
      undefined,
      drop,
      drop,
      drop,
      drop,
      drop,
    ]);
    const conversations = new Conversations(connection);
    await conversations.attach(id);
    expect(conversations.stopped(id)).toBeUndefined();
    sockets[4].drop();
    await waitFor(() => conversations.stopped(id), 'the page to stop');
    expect(sockets.filter((s) => s.asked.includes('session.attach'))).toHaveLength(10);
    await conversations.attach(id);
    expect(conversations.stopped(id)).toBeUndefined();
    expect(conversations.get(id)).toBeDefined();
  });

  it('keeps why a conversation did not open with that conversation, whatever page is on screen by then', async () => {
    const { connection } = connect();
    const conversations = new Conversations(connection);
    const late = conversations.attach('no-such-conversation');
    const id = await conversations.open({ cwd: project(), mode: 'chat' });
    await expect(late).rejects.toThrow('No conversation has that session id.');
    expect(conversations.stopped('no-such-conversation')?.message).toContain('No conversation has that session id.');
    expect(conversations.stopped(id)).toBeUndefined();
  });

  /** What the page asks for on the socket after the one where the engine answered its attach with `code`. */
  async function askedAfter(code: string): Promise<string[]> {
    const asked: string[][] = [];
    const sockets: WebSocketLike[] = [];
    const states: ConnectionState[] = [];
    const connection = new Connection({
      url: 'wss://quail.example/ws',
      socket: () => {
        const mine: string[] = [];
        asked.push(mine);
        const answer = (frame: object) => setTimeout(() => s.onmessage?.({ data: JSON.stringify(frame) }), 0);
        const s: WebSocketLike = {
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          close() {},
          send(text) {
            const frame = JSON.parse(text);
            if (frame.kind === 'hello') return void answer({ kind: 'ready', engine: { version: 'test' } });
            mine.push(frame.method);
            answer({ kind: 'reply', requestId: frame.requestId, ok: false, error: { code, message: 'No.' } });
          },
        };
        sockets.push(s);
        setTimeout(() => s.onopen?.(), 0);
        return s;
      },
      schedule: (_ms, fn) => setTimeout(fn, 0),
    });
    connection.onState((s) => states.push(s));
    connection.follow('s1', { lastSeq: () => 0, attached: () => {} });
    connection.connect();
    // Answered after the attach was: the refusal has been read by now.
    const settled = async () => {
      await waitFor(() => (states.at(-1) === 'ready' ? 1 : undefined), 'ready');
      await connection.request('session.live', {}).catch(() => {});
    };
    await settled();
    sockets[0].onclose?.({ code: 1006 });
    await settled();
    expect(asked[0]).toEqual(['session.attach', 'session.live']);
    return asked[1];
  }

  it('lets go of a conversation only when the engine says there is none', async () => {
    expect(await askedAfter('notFound')).toEqual(['session.live']);
    // Being deleted, or an engine that could not open it just now: worth asking again on the next connection.
    expect(await askedAfter('busy')).toEqual(['session.attach', 'session.live']);
    expect(await askedAfter('unavailable')).toEqual(['session.attach', 'session.live']);
  });
});

describe('signing out', () => {
  it('closes the socket for good, fails what was waiting and says signed out, with no reconnect', async () => {
    const retries: number[] = [];
    const { connection, sockets, states } = connect((ms, fn) => {
      retries.push(ms);
      setTimeout(fn, 0);
    });
    await waitFor(() => (states.at(-1) === 'ready' ? 1 : undefined), 'ready');
    // A request the hub never answers: an attach is not one of them, so the socket is cut from under a real one.
    const waiting = connection.request('session.live', {});
    connection.signedOut();
    await expect(waiting).rejects.toThrow('The connection dropped.');
    expect(states.at(-1)).toBe('signedOut');
    // The socket's own close arrives a tick later and changes nothing.
    await new Promise((r) => setTimeout(r, 20));
    expect(states.at(-1)).toBe('signedOut');
    expect(states.filter((s) => s === 'signedOut')).toHaveLength(1);
    expect(states.slice(states.indexOf('ready') + 1)).toEqual(['signedOut']);
    expect(sockets).toHaveLength(1);
    expect(retries).toEqual([]);
  });

  it('gives up asking what became of a message, so it does not come back after the next sign-in', async () => {
    const { connection, sockets, states } = connect();
    await waitFor(() => (states.at(-1) === 'ready' ? 1 : undefined), 'ready');
    const sending = connection.request('turn.submit', { sessionId: 's1', text: 'hi' });
    connection.signedOut();
    connection.connect();
    await expect(sending).rejects.toThrow('The connection dropped.');
    await waitFor(() => (sockets.length === 2 && states.at(-1) === 'ready' ? 1 : undefined), 'ready again');
    expect(sockets[1].asked).not.toContain('request.outcome');
  });

  /** A socket the test drives by hand. */
  const manual = (): WebSocketLike => ({
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send() {},
    close() {},
  });
  const READY = JSON.stringify({
    kind: 'ready',
    protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
    engine: { version: 'test' },
    capabilities: [...CAPABILITIES],
    limits: { maxFrameBytes: MAX_FRAME_BYTES },
  });

  it('hears of the drawings until it listens no more, and says where to look when one was lost on the way', async () => {
    const socket = manual();
    const sent: { requestId?: string; method?: string }[] = [];
    socket.send = (data) => void sent.push(JSON.parse(data as string));
    const later: (() => void)[] = [];
    const connection = new Connection({ url: 'x', socket: () => socket, schedule: (_ms, fn) => later.push(fn) });
    connection.connect();
    socket.onopen?.();
    socket.onmessage?.({ data: READY });
    const heard: PicturesFrame[] = [];
    const stop = connection.onPictures((frame) => heard.push(frame));
    const frame = { kind: 'pictures', jobs: [] };
    socket.onmessage?.({ data: JSON.stringify(frame) });
    stop();
    socket.onmessage?.({ data: JSON.stringify(frame) });
    expect(heard).toEqual([frame]);

    const asking = connection
      .request('pictures.draw', { prompt: 'an owl', shape: 'square', quality: 'quick' })
      .catch((e: Error) => e.message);
    await waitFor(() => sent.find((f) => f.method === 'pictures.draw'), 'the request');
    socket.onclose?.({ code: 1006 });
    for (const open of later) open();
    socket.onopen?.();
    socket.onmessage?.({ data: READY });
    const { requestId } = await waitFor(() => sent.find((f) => f.method === 'request.outcome'), 'what became of it');
    socket.onmessage?.({ data: JSON.stringify({ kind: 'reply', requestId, ok: true, result: { reply: null } }) });
    expect(await asking).toBe(
      'Quail can’t tell whether that went through. Look at the Pictures page before you do it again.',
    );
  });

  it('lets go of the socket, so a frame or a close that arrives late cannot bring the page back', () => {
    const socket = manual();
    const states: ConnectionState[] = [];
    const retries: number[] = [];
    const connection = new Connection({
      url: 'wss://quail.example/ws',
      socket: () => socket,
      schedule: (ms) => retries.push(ms),
    });
    connection.onState((s) => states.push(s));
    connection.connect();
    socket.onopen?.();
    socket.onmessage?.({ data: READY });
    expect(states.at(-1)).toBe('ready');
    // What the browser may still hold a reference to and call after the page signed out.
    const late = { message: socket.onmessage, close: socket.onclose };
    connection.signedOut();
    expect(socket.onmessage).toBeNull();
    expect(socket.onclose).toBeNull();
    late.message?.({ data: READY });
    late.close?.({ code: 1006 });
    expect(states.at(-1)).toBe('signedOut');
    expect(states.filter((s) => s === 'ready')).toHaveLength(1);
    expect(retries).toEqual([]);
  });

  it('cancels a reconnect that was already waiting, so a quick sign-in opens one socket, not two', () => {
    const sockets: WebSocketLike[] = [];
    const timers: (() => void)[] = [];
    const connection = new Connection({
      url: 'wss://quail.example/ws',
      socket: () => {
        sockets.push(manual());
        return sockets[sockets.length - 1];
      },
      schedule: (_ms, fn) => timers.push(fn),
    });
    connection.connect();
    sockets[0].onopen?.();
    // The network drops: a reconnect is armed.
    sockets[0].onclose?.({ code: 1006 });
    expect(timers).toHaveLength(1);
    connection.signedOut();
    connection.connect();
    expect(sockets).toHaveLength(2);
    // The old timer fires after the new sign-in has its own socket.
    timers[0]();
    expect(sockets).toHaveLength(2);
  });

  it('connects again after the next sign-in', async () => {
    const { connection, sockets, states } = connect();
    await waitFor(() => (states.at(-1) === 'ready' ? 1 : undefined), 'ready');
    connection.signedOut();
    connection.connect();
    await waitFor(() => (sockets.length === 2 && states.at(-1) === 'ready' ? 1 : undefined), 'ready again');
  });
});

describe('signing in before the socket opens', () => {
  it('asks /auth/me first, and a signed-out visit never opens a socket the server would refuse', async () => {
    let sockets = 0;
    const states: ConnectionState[] = [];
    const connection = new Connection({
      url: 'wss://quail.example/ws',
      socket: () => {
        sockets += 1;
        return { onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} };
      },
      probeSignedIn: async () => false,
    });
    connection.onState((s) => states.push(s));
    connection.connect();
    await waitFor(() => (states.at(-1) === 'signedOut' ? 1 : undefined), 'signed out');
    expect(sockets).toBe(0);
  });

  it('opens the socket once the probe says signed in', async () => {
    let sockets = 0;
    const connection = new Connection({
      url: 'wss://quail.example/ws',
      socket: () => {
        sockets += 1;
        return { onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} };
      },
      probeSignedIn: async () => true,
    });
    connection.connect();
    await waitFor(() => (sockets === 1 ? 1 : undefined), 'a socket');
  });

  /** What a proxy in front of a restarting server says in its place. */
  const badGateway = () => new Response('<h1>502 Bad Gateway</h1>', { status: 502 });
  const me = (signedIn: boolean) => new Response(JSON.stringify({ signedIn }));

  /**
   * A connection whose probe reads these /auth/me replies in turn, and whose sockets open (`true`) or are refused
   * before opening (`false`) in turn; past the end of a list, its last entry repeats.
   */
  const visit = (replies: (() => Response)[], opens: boolean[]) => {
    const states: ConnectionState[] = [];
    const sockets: FakeSocket[] = [];
    let asked = 0;
    let tried = 0;
    const next = <T>(list: T[], n: number) => list[Math.min(n, list.length - 1)];
    const refused = (): WebSocketLike => {
      const s: WebSocketLike = { onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} };
      setTimeout(() => s.onclose?.({ code: 1006 }), 0);
      return s;
    };
    const connection = new Connection({
      url: 'wss://quail.example/ws',
      socket: () => {
        if (!next(opens, tried++)) return refused();
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      probeSignedIn: async () => readSignedIn(next(replies, asked++)()),
      schedule: (_ms, fn) => setTimeout(fn, 0),
    });
    connection.onState((s) => states.push(s));
    connection.connect();
    return { states, sockets, asked: () => asked };
  };

  it("stays signed in through a proxy's 502 while the server restarts, and connects again", async () => {
    const { states, sockets, asked } = visit([() => me(true), badGateway], [true, false, true]);
    await waitFor(() => (states.at(-1) === 'ready' ? 1 : undefined), 'ready');
    sockets[0].drop();
    await waitFor(() => (states.at(-1) === 'signedOut' || sockets.length === 2 ? 1 : undefined), 'the next socket');
    await waitFor(() => (/^(ready|signedOut)$/.test(states.at(-1) ?? '') ? 1 : undefined), 'an outcome');
    expect(asked()).toBe(2);
    expect(states).not.toContain('signedOut');
    expect(states.at(-1)).toBe('ready');
  });

  it('signs out when /auth/me says the session is over', async () => {
    const { states, sockets } = visit([() => me(true), () => me(false)], [true, false]);
    await waitFor(() => (states.at(-1) === 'ready' ? 1 : undefined), 'ready');
    sockets[0].drop();
    await waitFor(() => (states.at(-1) === 'signedOut' ? 1 : undefined), 'signed out');
  });

  it("lets the first socket of a visit try when /auth/me can't be read", async () => {
    const { states } = visit([badGateway], [true]);
    await waitFor(() => (/^(ready|signedOut)$/.test(states.at(-1) ?? '') ? 1 : undefined), 'an outcome');
    expect(states).toEqual(['offline', 'connecting', 'ready']);
  });

  it('still reaches the sign-in page when a signed-out visit first met a 502', async () => {
    const { states, asked } = visit([badGateway, () => me(false)], [false]);
    await waitFor(() => (states.at(-1) === 'signedOut' ? 1 : undefined), 'signed out');
    expect(asked()).toBe(2);
  });

  it("reads /auth/me's yes or no, and throws at a reply that is neither", async () => {
    const reply = (body: string, status = 200) => new Response(body, { status });
    expect(await readSignedIn(reply('{"signedIn":true,"device":"phone"}'))).toBe(true);
    expect(await readSignedIn(reply('{"signedIn":false}'))).toBe(false);
    for (const unreadable of [
      reply('{"signedIn":"yes"}'),
      reply('{}'),
      reply('null'),
      reply('not json'),
      reply('{"signedIn":true}', 500),
      reply('{"signedIn":false}', 502),
      reply('{"signedIn":false}', 203),
    ])
      await expect(readSignedIn(unreadable)).rejects.toThrow();
  });
});

describe('applyFrame', () => {
  const fixtures = join(__dirname, 'fixtures', 'desktop', 'v1');
  const names = readdirSync(join(fixtures, 'transcripts')).map((f) => f.replace(/\.json$/, ''));

  it.each(names)('folds the %s stream to the golden transcript', (name) => {
    const lines = readFileSync(join(fixtures, 'streams', `${name}.jsonl`), 'utf8')
      .trim()
      .split('\n');
    let state = emptyConversation();
    for (const line of lines) {
      state = applyFrame(state, { kind: 'event', sessionId: 's1', ...JSON.parse(line) } as EventFrame, 0);
    }
    const golden = JSON.parse(readFileSync(join(fixtures, 'transcripts', `${name}.json`), 'utf8'));
    expect(JSON.parse(JSON.stringify(state.transcript.blocks))).toEqual(golden.blocks);
  });

  it("keeps a frame's time on the message it makes, and shows none for a frame without one", () => {
    const frame = (seq: number, at: number | undefined, body: object) =>
      ({ kind: 'event', sessionId: 's1', seq, ...(at === undefined ? {} : { at }), ...body }) as EventFrame;
    let s = emptyConversation();
    s = applyFrame(s, frame(1, 1000, { controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } }), 0);
    s = applyFrame(s, frame(2, 2000, { event: { type: 'text', text: 'Hello.' } }), 0);
    s = applyFrame(s, frame(3, undefined, { controller: { kind: 'turn.started', turnId: 't2', input: 'again' } }), 0);
    expect(s.transcript.blocks).toMatchObject([
      { kind: 'user', at: 1000 },
      { kind: 'assistant', at: 2000 },
      { kind: 'user', text: 'again' },
    ]);
    expect(s.transcript.blocks[2]).not.toHaveProperty('at');
  });

  it('records how the last turn ended, and clears it when the next starts', () => {
    const at = (seq: number, controller: unknown) =>
      ({ kind: 'event', sessionId: 's1', seq, controller }) as EventFrame;
    let s = emptyConversation();
    expect(s.ended).toBeUndefined();
    s = applyFrame(s, at(1, { kind: 'turn.started', turnId: 't1', input: 'hi' }), 0);
    expect(s.ended).toBeUndefined();
    s = applyFrame(s, at(2, { kind: 'turn.ended', turnId: 't1', outcome: 'done' }), 0);
    expect(s.ended).toEqual({ turnId: 't1', outcome: 'done' });
    s = applyFrame(s, at(3, { kind: 'turn.started', turnId: 't2', input: 'again' }), 0);
    expect(s.ended).toBeUndefined();
    s = applyFrame(s, at(4, { kind: 'turn.ended', turnId: 't2', outcome: 'interrupted' }), 0);
    expect(s.ended).toEqual({ turnId: 't2', outcome: 'interrupted' });
  });

  it('keeps every question a command waits on, oldest first, until each is closed', () => {
    const at = (seq: number, controller: unknown) =>
      ({ kind: 'event', sessionId: 's1', seq, controller }) as EventFrame;
    const ask = (promptId: string) => ({
      kind: 'prompt.requested',
      promptId,
      type: 'pick',
      title: promptId,
      items: [],
    });
    const ids = (s: ReturnType<typeof emptyConversation>) => s.prompts.map((p) => p.promptId);
    let s = emptyConversation();
    s = applyFrame(s, at(1, ask('p1')), 0);
    s = applyFrame(s, at(2, ask('p2')), 0);
    s = applyFrame(s, at(3, ask('p3')), 0);
    expect(ids(s)).toEqual(['p1', 'p2', 'p3']);
    s = applyFrame(s, at(4, { kind: 'prompt.closed', promptId: 'p2' }), 0);
    expect(ids(s)).toEqual(['p1', 'p3']);
    s = applyFrame(s, at(5, { kind: 'prompt.closed', promptId: 'p1' }), 0);
    expect(ids(s)).toEqual(['p3']);
    // Sent again, a question keeps one place.
    s = applyFrame(s, at(6, ask('p3')), 0);
    expect(ids(s)).toEqual(['p3']);
  });

  it('tracks approvals, prompts, the queue and the status line', () => {
    let s = emptyConversation();
    const at = (seq: number, controller: unknown) =>
      ({ kind: 'event', sessionId: 's1', seq, controller }) as EventFrame;
    s = applyFrame(
      s,
      at(1, {
        kind: 'approval.requested',
        decisionId: 'd1',
        tool: 'edit_file',
        label: 'a.txt',
        risk: 'write',
        choices: ['yes', 'no'],
      }),
      0,
    );
    expect(s.pending.map((p) => p.decisionId)).toEqual(['d1']);
    s = applyFrame(s, at(2, { kind: 'approval.answered', decisionId: 'd1', answer: 'yes' }), 0);
    expect(s.pending).toEqual([]);
    s = applyFrame(s, at(3, { kind: 'prompt.requested', promptId: 'p1', type: 'pick', title: 'Model', items: [] }), 0);
    expect(s.prompts.map((p) => p.promptId)).toEqual(['p1']);
    s = applyFrame(s, at(4, { kind: 'prompt.closed', promptId: 'p1' }), 0);
    expect(s.prompts).toEqual([]);
    s = applyFrame(s, at(5, { kind: 'queue.updated', items: ['next'] }), 0);
    expect(s.queue).toEqual(['next']);
    expect(s.queueForOwner).toEqual([]);
    expect(s.queueIds).toEqual([]);
    const ids = ['a1', 'b2'];
    expect(s.queueImages).toEqual([]);
    s = applyFrame(s, at(6, { kind: 'queue.updated', items: ['old', 'next'], ids, forOwner: [0], images: [0, 2] }), 0);
    expect(s.queueImages).toEqual([0, 2]);
    expect(s.queueForOwner).toEqual([0]);
    expect(s.queueIds).toEqual(ids);
    // An engine that gives no ids: the ones from before are not kept for its messages.
    const old = applyFrame(s, at(7, { kind: 'queue.updated', items: ['next'] }), 0);
    expect(old.queueIds).toEqual([]);
    expect(old.queueImages).toEqual([]);
    // The one the owner sent into the running turn, until it has gone or was taken back.
    expect(s.queueNext).toBeUndefined();
    const marked = applyFrame(s, at(7, { kind: 'queue.updated', items: ['old', 'next'], ids, next: 1 }), 0);
    expect(marked.queueNext).toBe(1);
    expect(applyFrame(marked, at(8, { kind: 'queue.updated', items: ['old'] }), 0).queueNext).toBeUndefined();
    s = applyFrame(
      s,
      at(7, { kind: 'status.changed', mode: 'code', auto: true, planMode: false, model: 'm', think: false }),
      0,
    );
    expect(s.status).toMatchObject({ mode: 'code', auto: true, model: 'm' });
    const again = applyFrame(s, at(7, { kind: 'queue.updated', items: [] }), 0);
    expect(again).toBe(s);
  });
});

describe('context use', () => {
  afterEach(() => vi.restoreAllMocks());

  const frame = (seq: number, body: object) => ({ kind: 'event', sessionId: 's1', seq, ...body }) as EventFrame;
  const status = (contextUsed: number) => ({
    controller: { kind: 'status.changed', mode: 'chat', auto: false, planMode: false, model: 'small', contextUsed },
  });

  it("leaves the count alone when a request goes out: that event's size is an estimate, not what the engine counts", () => {
    let s = applyFrame(emptyConversation(), frame(1, status(9000)), 0);
    s = applyFrame(s, frame(2, { event: { type: 'request', promptTokens: 12000, newTokens: 300 } }), 0);
    expect(s.status.contextUsed).toBe(9000);
    s = applyFrame(s, frame(3, status(9400)), 0);
    expect(s.status.contextUsed).toBe(9400);
  });

  /**
   * The engine's own count for the conversation a hub serves, taken from the session each time the hub sends a
   * frame: the number the terminal's status line divides by the budget at that moment.
   */
  function watchEngine() {
    let session: Session | undefined;
    const run = Session.prototype.run;
    vi.spyOn(Session.prototype, 'run').mockImplementation(function (this: Session, ...args) {
      session = this;
      return run.apply(this, args);
    });
    const atSeq = new Map<number, number>();
    const attach = hub.attach.bind(hub);
    vi.spyOn(hub, 'attach').mockImplementation((client, o) =>
      attach(
        {
          ...client,
          send: (f) => {
            if (f.kind === 'event' && session && !atSeq.has(f.seq))
              atSeq.set(f.seq, Math.round(session.lastPromptTokens));
            client.send(f);
          },
        },
        o,
      ),
    );
    return { atSeq, now: () => Math.round(session?.lastPromptTokens ?? 0) };
  }

  /** A code project with a file worth reading, and a turn that reads `reads` parts of it before answering. */
  function readingTurn(reads: number) {
    const cwd = project();
    writeFileSync(join(cwd, 'a.txt'), 'lorem ipsum dolor sit amet\n'.repeat(200));
    const read = (part: number) => ({
      tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt', offset: part * 20 + 1, limit: 20 } } }],
    });
    fake.script = [...Array.from({ length: reads }, (_, i) => read(i)), { content: 'All read. '.repeat(100) }];
    return cwd;
  }

  it("shows the engine's count after every step of a tool turn, the number the terminal's status line is drawn from", async () => {
    const engine = watchEngine();
    const cwd = readingTurn(6);
    const { connection } = connect();
    const conversations = new Conversations(connection);
    // What the page showed once it had folded each frame, by the frame's seq.
    const shown = new Map<number, number | undefined>();
    const kinds = new Map<number, string>();
    let id = '';
    conversations.subscribe(() => {
      const s = conversations.get(id);
      if (s) shown.set(s.lastSeq, s.status.contextUsed);
    });
    connection.onEvent((f) => kinds.set(f.seq, f.event?.type ?? f.controller?.kind ?? ''));
    id = await conversations.open({ cwd, mode: 'code' });
    await conversations.submit(id, 'read a.txt six times');
    const after = await waitFor(() => ended(conversations.get(id)), 'the turn to end');

    // Seven replies, each followed by the status frame that carries what the server counted for it.
    const replies = [...kinds].filter(([, kind]) => kind === 'assistant').map(([seq]) => seq);
    expect(replies).toHaveLength(7);
    const counts = replies.map((seq) => engine.atSeq.get(seq + 1));
    for (const [i, seq] of replies.entries()) {
      expect(kinds.get(seq + 1), `after reply ${i + 1}`).toBe('status.changed');
      expect(shown.get(seq + 1), `after reply ${i + 1}`).toBe(counts[i]);
    }
    expect(new Set(counts).size).toBe(7);
    // And at every other frame of the turn the page shows what the engine held when it sent that frame: a reply's
    // own frame is the one moment between the two, since its status frame is the next one out.
    for (const [seq, kind] of kinds) {
      if (kind !== 'assistant') expect(shown.get(seq), `${kind} at seq ${seq}`).toBe(engine.atSeq.get(seq) ?? 0);
    }
    expect(after.status.contextUsed).toBe(engine.now());
    expect(after.status.contextUsed).toBe(counts.at(-1));
  });

  it("keeps the engine's count through the replay when a second page attaches after the turn", async () => {
    const engine = watchEngine();
    const cwd = readingTurn(3);
    const first = new Conversations(connect().connection);
    const id = await first.open({ cwd, mode: 'code' });
    await first.submit(id, 'read a.txt three times');
    const live = await waitFor(() => ended(first.get(id)), 'the turn to end');

    // The reply to the attach says the count; then every frame of the turn is replayed, requests included.
    const second = new Conversations(connect().connection);
    const seen: (number | undefined)[] = [];
    second.subscribe(() => seen.push(second.get(id)?.status.contextUsed));
    await second.attach(id);
    const replayed = await waitFor(
      () => (second.get(id)?.lastSeq === live.lastSeq ? second.get(id) : undefined),
      'the replay to finish',
    );
    expect(replayed.status.contextUsed).toBe(engine.now());
    expect(replayed.status.contextUsed).toBe(live.status.contextUsed);
    // On the way there it only ever showed counts the engine had: nothing a request estimated.
    const measured = new Set([0, ...engine.atSeq.values()]);
    for (const count of seen) expect(measured.has(count ?? 0), String(count)).toBe(true);
  });

  it('has the window from the engine before the first request, the count once a reply is measured, and follows /model', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: { ...testConfig(), context: { default: 131_072, big: 32_768 } }, roots: [root] });
    const conversations = new Conversations(connect().connection);
    const id = await conversations.open({ cwd: project(), mode: 'chat' });
    expect(conversations.get(id)?.status).toMatchObject({
      contextUsed: 0,
      contextLimit: 131_072,
      contextCompactAt: 95_846,
    });
    fake.script = [{ content: 'A covey is a small flock.' }];
    await conversations.submit(id, 'What is a covey?');
    const after = await waitFor(() => ended(conversations.get(id)), 'the turn to end');
    expect(after.status.contextUsed).toBeGreaterThan(0);
    expect(after.status.contextLimit).toBe(131_072);

    // Another tab changes the model: this one hears of the new window in a status frame.
    const other = connect().connection;
    await other.request('session.attach', { sessionId: id, afterSeq: 0 });
    await other.request('command.invoke', { sessionId: id, line: '/model big' });
    const moved = await waitFor(
      () => (conversations.get(id)?.status.model === 'big' ? conversations.get(id) : undefined),
      'the status frame',
    );
    expect(moved.status).toMatchObject({ contextLimit: 32_768, contextCompactAt: 19_169 });
    expect(moved.status.contextUsed).toBeGreaterThan(0);
  });
});

describe('waiting for the first token', () => {
  const frame = (seq: number, body: object) => ({ kind: 'event', sessionId: 's1', seq, ...body }) as EventFrame;
  const request = { event: { type: 'request', promptTokens: 900, newTokens: 100 } };

  it('begins when a model request starts and ends when any of its output arrives', () => {
    let s = applyFrame(
      emptyConversation(),
      frame(1, { controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } }),
      0,
    );
    expect(s.awaiting).toBe(false);
    s = applyFrame(s, frame(2, request), 0);
    expect(s.awaiting).toBe(true);
    s = applyFrame(s, frame(3, { event: { type: 'thinking', text: 'hm' } }), 0);
    expect(s.awaiting).toBe(false);
    s = applyFrame(s, frame(4, request), 0);
    s = applyFrame(s, frame(5, { event: { type: 'text', text: 'Hello.' } }), 0);
    expect(s.awaiting).toBe(false);
  });

  it('lasts through frames that say nothing came back: the queue, the status line, a context count', () => {
    let s = applyFrame(
      emptyConversation(),
      frame(1, { controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } }),
      0,
    );
    s = applyFrame(s, frame(2, request), 0);
    s = applyFrame(s, frame(3, { controller: { kind: 'queue.updated', items: ['next'] } }), 0);
    expect(s.awaiting).toBe(true);
    s = applyFrame(
      s,
      frame(4, {
        controller: { kind: 'status.changed', mode: 'chat', auto: false, planMode: false, model: 'm', think: false },
      }),
      0,
    );
    expect(s.awaiting).toBe(true);
    s = applyFrame(s, frame(5, { event: { type: 'mode', auto: true, planMode: false } }), 0);
    expect(s.awaiting).toBe(true);
    // What the request produced ends the wait: a thought, a word, the reply, a tool call, or a notice about it.
    for (const event of [
      { type: 'thinking', text: 'hm' },
      { type: 'text', text: 'Hello.' },
      { type: 'assistant', message: { role: 'assistant', content: 'Hello.' }, stats: {} },
      { type: 'tool_start', id: 'c1', name: 'now', label: '', risk: 'safe' },
      { type: 'notice', text: 'The model sent an empty reply.' },
    ]) {
      expect(applyFrame(s, frame(6, { event }), 0).awaiting, event.type).toBe(false);
    }
  });

  it('knows when Stop ends nothing (#492), until something else holds the conversation', () => {
    const status = { kind: 'status.changed', mode: 'code', auto: false, planMode: false, model: 'm', think: false };
    const told = (s: ReturnType<typeof emptyConversation>, seq: number, more: object) =>
      applyFrame(s, frame(seq, { controller: { ...status, ...more } }), 0);
    const filesGoingBack = told(emptyConversation(), 1, { busy: true, canStop: false });
    expect(stopWorks(filesGoingBack.status)).toBe(false);
    // A frame about something else leaves it, and the next one that says what runs settles it.
    expect(stopWorks(told(filesGoingBack, 2, {}).status)).toBe(false);
    expect(stopWorks(told(filesGoingBack, 2, { busy: true }).status)).toBe(true);
    expect(stopWorks(told(filesGoingBack, 2, { busy: false }).status)).toBe(false);
    const turn = frame(2, { controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } });
    expect(stopWorks(applyFrame(filesGoingBack, turn, 0).status)).toBe(true);
  });

  it('keeps the thinking levels a status frame lists, and drops a malformed list', () => {
    const status = (seq: number, thinkLevels: unknown) =>
      frame(seq, {
        controller: {
          kind: 'status.changed',
          mode: 'chat',
          auto: false,
          planMode: false,
          model: 'm',
          think: false,
          thinkLevels,
        },
      });
    const kept = applyFrame(emptyConversation(), status(1, ['off', 'high']), 0);
    expect(kept.status.thinkLevels).toEqual(['off', 'high']);
    for (const bad of [['off', 'extreme'], 'high', [1], null]) {
      expect(applyFrame(kept, status(2, bad), 0).status.thinkLevels, JSON.stringify(bad)).toBeUndefined();
    }
  });

  it('ends with the turn, whatever was pending (an interrupt before the first token)', () => {
    let s = applyFrame(
      emptyConversation(),
      frame(1, { controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } }),
      0,
    );
    s = applyFrame(s, frame(2, request), 0);
    s = applyFrame(s, frame(3, { controller: { kind: 'turn.ended', turnId: 't1', outcome: 'interrupted' } }), 0);
    expect(s.awaiting).toBe(false);
  });
});

describe('what a page keeps for commands', () => {
  it('keeps the last tool output for /output', () => {
    const s = applyFrame(
      emptyConversation(),
      {
        kind: 'event',
        sessionId: 's1',
        seq: 1,
        event: {
          type: 'tool_end',
          id: 'c1',
          name: 'run_command',
          label: 'npm test',
          ms: 5,
          result: { output: 'all 12 passed', summary: '12 passed' },
        },
      } as unknown as EventFrame,
      0,
    );
    expect(s.lastOutput).toEqual({ name: 'run_command', label: 'npm test', text: 'all 12 passed' });
    // /clear empties the conversation, and /output with it (#413); a rebuild replays its tool results after this.
    const reset = { kind: 'event', sessionId: 's1', seq: 2, controller: { kind: 'transcript.reset' } } as EventFrame;
    expect(applyFrame(s, reset, 0).lastOutput).toBeUndefined();
  });

  it('keeps what a call with a card in its row printed, by its block, and no other call’s output', () => {
    const matches = { kind: 'matches', files: [{ path: 'a.ts', hits: [{ line: 1, text: 'x' }] }], total: 1 };
    const table = { kind: 'table', columns: [{ label: 'A' }], rows: [['x']] };
    const events = (id: string, name: string, card?: object) => [
      { type: 'tool_start', id, name, label: id },
      { type: 'tool_end', id, name, label: id, ms: 1, result: { output: `out ${id}`, summary: '', card } },
    ];
    let s = emptyConversation();
    const run = [...events('c1', 'grep', matches), ...events('c2', 'mcp_q', table), ...events('c3', 'run_command')];
    for (const [i, event] of run.entries()) {
      s = applyFrame(s, { kind: 'event', sessionId: 's1', seq: i + 1, event } as unknown as EventFrame, 0);
    }
    const grep = s.transcript.blocks.find((b) => b.kind === 'tool' && b.callId === 'c1');
    expect(s.cardOutputs).toEqual({ [grep?.id ?? '']: 'out c1' });
    const reset = { kind: 'event', sessionId: 's1', seq: 99, controller: { kind: 'transcript.reset' } };
    expect(applyFrame(s, reset as unknown as EventFrame, 0).cardOutputs).toEqual({});
  });

  it('drops the oldest of those outputs once they are too long together, and never the newest', () => {
    const half = 'x'.repeat(MAX_CARD_OUTPUT_CHARS / 2);
    const kept = trimOutputs({ a: half, b: 'y', c: half });
    expect(Object.keys(kept)).toEqual(['b', 'c']);
    expect(Object.keys(trimOutputs({ a: half, b: half }))).toEqual(['a', 'b']);
    expect(Object.keys(trimOutputs({ a: 'y', b: half + half + half }))).toEqual(['b']);
    const matches = { kind: 'matches', files: [{ path: 'a.ts', hits: [{ line: 1, text: 'x' }] }], total: 1 };
    let s = emptyConversation();
    for (const [i, id] of ['c1', 'c2', 'c3'].entries()) {
      const call = { id, name: 'grep', label: id };
      const ended = {
        type: 'tool_end',
        ...call,
        ms: 1,
        result: { output: `${id}${half}`, summary: '', card: matches },
      };
      for (const [n, event] of [{ type: 'tool_start', ...call }, ended].entries()) {
        const seq = i * 2 + n + 1;
        s = applyFrame(s, { kind: 'event', sessionId: 's1', seq, event } as unknown as EventFrame, 0);
      }
    }
    expect(Object.values(s.cardOutputs).map((output) => output.slice(0, 2))).toEqual(['c3']);
  });

  it('counts an output kept again for the same call as the newest', () => {
    const matches = { kind: 'matches', files: [{ path: 'a.ts', hits: [{ line: 1, text: 'x' }] }], total: 1 };
    const third = 'x'.repeat(MAX_CARD_OUTPUT_CHARS / 2 - 10);
    let s = emptyConversation();
    let seq = 0;
    const send = (event: object) => {
      seq += 1;
      s = applyFrame(s, { kind: 'event', sessionId: 's1', seq, event } as unknown as EventFrame, 0);
    };
    const end = (id: string, output: string) =>
      send({ type: 'tool_end', id, name: 'grep', label: id, ms: 1, result: { output, summary: '', card: matches } });
    for (const id of ['c1', 'c2']) {
      send({ type: 'tool_start', id, name: 'grep', label: id });
      end(id, `${id}${third}`);
    }
    end('c1', `again${third}`);
    expect(Object.values(s.cardOutputs).map((output) => output.slice(0, 2))).toEqual(['c2', 'ag']);
  });

  it("keeps a work conversation's mode from the open reply, so the page does not draw it as a chat", async () => {
    const conversations = new Conversations(connect().connection);
    const id = await conversations.open({ cwd: project(), mode: 'work' });
    expect(conversations.get(id)?.status.mode).toBe('work');
  });
});

describe('a command that holds the conversation (/compact) on a page', () => {
  const isCompaction = (r: { messages: { content: string }[] }) =>
    r.messages.at(-1)!.content.startsWith('[compaction]');
  const facts = JSON.stringify({ task: 'three questions', constraints: [], decisions: [], files: [], progress: '' });
  const busy = (c: Conversations, id: string) => c.get(id)?.status.busy;

  /** A page with a chat of three finished turns. */
  // Long messages, and a target that keeps almost nothing, so /compact has something to take out.
  beforeEach(async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: compactable(), roots: [root] });
  });
  const compactable = (): Config => ({ ...testConfig(), compaction: { ...DEFAULTS.compaction, target: 0.01 } });

  async function threeTurns(connection = connect().connection) {
    const conversations = new Conversations(connection);
    const id = await conversations.open({ cwd: project(), mode: 'chat' });
    fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
    for (const [k, text] of ['first', 'second', 'third'].entries()) {
      await conversations.submit(id, `${text} ${'lorem ipsum '.repeat(600)}`);
      await waitFor(
        () =>
          conversations.get(id)?.transcript.blocks.filter((b) => b.kind === 'assistant').length === k + 1
            ? 1
            : undefined,
        `turn ${k + 1}`,
      );
      await waitFor(() => (busy(conversations, id) === false ? 1 : undefined), `turn ${k + 1} to end`);
    }
    return { conversations, id, connection };
  }

  it('the page that typed /compact shows quail working until the summary is written, then idle', async () => {
    const { conversations, id, connection } = await threeTurns();
    const { until, release } = held();
    fake.responder = (r) => (isCompaction(r) ? { content: facts, until } : undefined);
    const compacting = connection.request('command.invoke', { sessionId: id, line: '/compact' });
    await waitFor(() => (busy(conversations, id) === true ? 1 : undefined), 'the page to show quail working');
    release();
    await compacting;
    await waitFor(() => (busy(conversations, id) === false ? 1 : undefined), 'the page to show quail idle');
  });

  // A page attaching mid-compact gets the attach reply (busy) and then the frames it missed, which end with the last
  // turn's turn.ended: the command is still running, so the page must still show it.
  it.each([
    ['the frames it missed', undefined],
    ['a replay of the saved conversation', 3],
  ])('a page that attaches while it runs stays busy through %s until the command ends', async (_how, eventBuffer) => {
    await hub.closeAll();
    hub = new SessionHub({ config: compactable(), roots: [root], ...(eventBuffer ? { eventBuffer } : {}) });
    const { conversations, id, connection } = await threeTurns();
    fake.responder = (r) => (isCompaction(r) ? { hang: true } : undefined);
    const compacting = connection.request('command.invoke', { sessionId: id, line: '/compact' });
    await waitFor(() => (busy(conversations, id) === true ? 1 : undefined), 'the first page to show quail working');
    const seq = conversations.get(id)!.lastSeq;
    const second = new Conversations(connect().connection);
    await second.attach(id);
    await waitFor(() => (second.get(id)?.lastSeq === seq ? 1 : undefined), 'the replay to finish');
    expect(busy(second, id)).toBe(true);
    // Stop ends it, and the second page goes idle.
    await connection.request('turn.interrupt', { sessionId: id });
    await compacting;
    await waitFor(() => (busy(second, id) === false ? 1 : undefined), 'the second page to show quail idle');
  });

  it('a page that reconnects while it runs is not left busy once it ends', async () => {
    let reconnect: (() => void) | undefined;
    const { connection, sockets } = connect((_ms, fn) => {
      reconnect = fn;
    });
    const { conversations, id } = await threeTurns(connection);
    fake.responder = (r) => (isCompaction(r) ? { hang: true } : undefined);
    // Its reply is lost with the socket.
    const compacting = connection.request('command.invoke', { sessionId: id, line: '/compact' }).catch(() => undefined);
    await waitFor(() => (fake.requests.some(isCompaction) ? 1 : undefined), 'the summary request');
    sockets[0].drop();
    await waitFor(() => reconnect, 'the retry to be scheduled');
    reconnect?.();
    await waitFor(() => (sockets.length === 2 ? 1 : undefined), 'the reconnect');
    // The attach reply says busy: the command is still running.
    await waitFor(() => (busy(conversations, id) === true ? 1 : undefined), 'the page to show quail working');
    // Its Stop button ends the command (once the page follows the conversation again), and it must hear that it did.
    await waitFor(
      () => (hub.live().find((c) => c.sessionId === id)?.clients === 1 ? 1 : undefined),
      'the page to attach again',
    );
    await connection.request('turn.interrupt', { sessionId: id });
    await compacting;
    await waitFor(() => (busy(conversations, id) === false ? 1 : undefined), 'the page to show quail idle');
  });
});
