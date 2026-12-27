import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { type HubClientOptions, type HubOptions, SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import * as store from '../src/store/db';
import { activeRecords, addRecord, forgetRecord } from '../src/store/memory';
import { listSchedules } from '../src/store/schedules';
import { fakeLaunchd } from './fake-launchd';
import { FakeOllama, held } from './fake-ollama';
import { NO_LOCAL_SERVER } from './helpers';
import { WAITS_FOR_GATE } from './shell-gate';

const fake = new FakeOllama();
let hub: SessionHub;
let root = '';
let n = 0;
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
    compaction: { ...DEFAULTS.compaction, target: 0.01 }, // so /compact has something to take out of a short chat
    memory: { capture: 'off', remote: '' },
  };
}
beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-hunt-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-hunt-root-')));
  hub = new SessionHub({ config: testConfig(), roots: [root] });
});
afterEach(() => hub.closeAll());
async function newHub(o: Pick<HubOptions, 'eventBuffer' | 'idleCloseMs' | 'mac'>) {
  await hub.closeAll();
  hub = new SessionHub({ config: testConfig(), roots: [root], ...o });
}
async function waitFor<T>(pick: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
function project() {
  const dir = join(root, `p${++n}`);
  mkdirSync(dir);
  return dir;
}

import { CAPABILITIES, DELETED_KEPT_MS, decodeFrame, MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol';
import { type ComposerController, createComposer } from '../web/src/composing';
import {
  Connection,
  type ConnectionState,
  MAX_ATTACH_DROPS,
  type MethodParams,
  type WebSocketLike,
} from '../web/src/connection';
import { sentImages } from '../web/src/sent';
import { deleteEach } from '../web/src/sessions';
import { sendStop, stopOf } from '../web/src/stop';
import { Conversations } from '../web/src/store';
import { forgetUnsentOnSignOut, type UnsentStore, unsentStore } from '../web/src/unsent';

/** A socket wired straight into the hub, as test/web-connection.test.ts has it. */
class FakeSocket implements WebSocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  private conn;
  private open = true;
  private gone = false;
  private events = 0;
  /** How many event frames reach the page before the network goes away. */
  cutAfter = Number.POSITIVE_INFINITY;
  /**
   * The network goes as the page asks for `method`: before the engine hears it, or after, so its reply is lost. With
   * `lateMs` the page hears the close first and the engine gets the request that much later, on the old socket.
   */
  cutAt?: { method: string; heard: boolean; lateMs?: number };
  constructor(who?: HubClientOptions) {
    this.conn = hub.attach({ send: (f) => this.deliver(f) }, who);
    setTimeout(() => this.onopen?.(), 0);
  }
  send(text: string): void {
    const decoded = decodeFrame(text);
    if (!decoded.ok) throw new Error(decoded.message);
    const frame = decoded.frame;
    if (frame.kind === 'hello') {
      this.deliver({
        kind: 'ready',
        protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
        engine: { version: 'test', instance: hub.instance },
        capabilities: [...CAPABILITIES],
        limits: { maxFrameBytes: MAX_FRAME_BYTES },
      });
    } else if (frame.kind === 'request') {
      const cut = this.cutAt?.method === frame.method ? this.cutAt : undefined;
      if (cut) this.cutAt = undefined;
      // Gone before the engine answers: what it sends from here on reaches nobody.
      if (cut) this.gone = true;
      if (!cut || cut.heard) void this.conn.handle(frame);
      if (cut?.lateMs !== undefined) {
        setTimeout(() => this.onclose?.({ code: 1006 }), 5);
        setTimeout(() => void this.conn.handle(frame).then(() => this.conn.detach()), cut.lateMs);
      } else if (cut) setTimeout(() => this.drop(), 5);
    }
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
    if (!this.open || this.gone) return;
    if (frame.kind === 'event') this.events += 1;
    // What was sent before the cut still arrives; the close is heard after it.
    if (this.events > this.cutAfter) {
      setTimeout(() => this.drop(), 0);
      return;
    }
    const data = JSON.stringify(frame);
    setTimeout(() => this.open && this.onmessage?.({ data }), 0);
  }
}
function page(schedule: (ms: number, fn: () => void) => void = (_ms, fn) => setTimeout(fn, 0), who?: HubClientOptions) {
  const sockets: FakeSocket[] = [];
  const states: ConnectionState[] = [];
  const connection = new Connection({
    url: 'wss://quail.example/ws',
    socket: () => {
      const s = new FakeSocket(who);
      sockets.push(s);
      return s;
    },
    schedule,
  });
  connection.onState((s) => states.push(s));
  connection.connect();
  return { connection, sockets, states, conversations: new Conversations(connection) };
}

describe('a page that attaches to a running conversation', () => {
  it('shows an approval that waits, though the hub kept too few frames to catch it up', async () => {
    await newHub({ eventBuffer: 5 }); // the default is 5000 frames; a few long answers exceed it
    const cwd = project();
    fake.script = [
      { content: 'I will now run the command for you, one word at a time.' },
      {
        content: 'Running it.',
        tool_calls: [{ function: { name: 'run_command', arguments: { command: 'curl http://example.invalid' } } }],
      },
    ];
    const laptop = page();
    const id = await laptop.conversations.open({ cwd, mode: 'code' });
    await laptop.conversations.submit(id, 'say something');
    await waitFor(() => (laptop.conversations.get(id)?.transcript.outcome ? 1 : undefined), 'first turn');
    await laptop.conversations.submit(id, 'run it');
    await waitFor(() => laptop.conversations.get(id)?.pending[0], 'the approval on the laptop');

    const phone = page();
    await phone.conversations.attach(id);
    await waitFor(() => (phone.conversations.caughtUp(id) ? 1 : undefined), 'caught up');
    const blocks = phone.conversations.get(id)!.transcript.blocks;
    expect(blocks.some((b) => b.kind === 'approval' && b.answer === undefined)).toBe(true);
  });
});

describe('reconnecting to the same engine', () => {
  it('replays only the missed frames, and an answered approval does not come back after a reset', async () => {
    await newHub({ eventBuffer: 5 });
    const cwd = project();
    fake.script = [
      { content: 'I will now run the command for you, one word at a time.' },
      {
        content: 'Running it.',
        tool_calls: [{ function: { name: 'run_command', arguments: { command: 'curl http://example.invalid' } } }],
      },
      { content: 'Done.' },
    ];
    const laptop = page();
    const id = await laptop.conversations.open({ cwd, mode: 'code' });
    await laptop.conversations.submit(id, 'say something');
    await waitFor(() => (laptop.conversations.get(id)?.transcript.outcome ? 1 : undefined), 'first turn');
    await laptop.conversations.submit(id, 'run it');
    const decision = await waitFor(() => laptop.conversations.get(id)?.pending[0], 'the approval');
    await laptop.connection.request('decision.answer', {
      sessionId: id,
      decisionId: decision.decisionId,
      answer: 'no',
    });
    await waitFor(() => (hub.live()[0]?.busy === false ? 1 : undefined), 'the turn to end');

    const phone = page();
    await phone.conversations.attach(id);
    await waitFor(() => (phone.conversations.caughtUp(id) ? 1 : undefined), 'caught up');
    const blocks = phone.conversations.get(id)!.transcript.blocks;
    expect(blocks.some((b) => b.kind === 'approval' && b.answer === undefined)).toBe(false);
    expect(phone.conversations.get(id)!.pending).toEqual([]);
    // Same engine, nothing missed: the next attach is not a rebuild.
    const resets = phone.conversations.resets(id);
    phone.sockets[0].drop();
    await waitFor(() => (phone.sockets.length > 1 && phone.states.at(-1) === 'ready' ? 1 : undefined), 'reconnect');
    await new Promise((r) => setTimeout(r, 50));
    expect(phone.conversations.resets(id)).toBe(resets);
  });
});

describe('a connection that drops while a conversation is rebuilt', () => {
  /** Eight finished turns in a hub that kept only the last forty frames, so a new page is sent a rebuilt replay. */
  async function eightTurns() {
    await newHub({ eventBuffer: 40 });
    fake.script = Array.from({ length: 8 }, (_, i) => ({ content: `Answer ${i} ${'word '.repeat(30)}` }));
    const laptop = page();
    const id = await laptop.conversations.open({ cwd: project(), mode: 'chat' });
    for (let i = 0; i < 8; i++) {
      await laptop.conversations.submit(id, `question ${i}`);
      await waitFor(() => (said(laptop, id).length === 2 * (i + 1) ? 1 : undefined), `turn ${i}`);
      await waitFor(() => (hub.live()[0]?.busy === false ? 1 : undefined), `turn ${i} to end`);
    }
    return { laptop, id };
  }
  const said = (p: ReturnType<typeof page>, id: string) =>
    (p.conversations.get(id)?.transcript.blocks ?? []).flatMap((b) =>
      b.kind === 'user' || b.kind === 'assistant' ? [`${b.kind}: ${b.text.trim().split(' ', 2).join(' ')}`] : [],
    );
  const whole = Array.from({ length: 8 }, (_, i) => [`user: question ${i}`, `assistant: Answer ${i}`]).flat();

  it('ends with the whole transcript, once each and in order, wherever the replay is cut', async () => {
    const { id } = await eightTurns();
    const results: Record<number, string[]> = {};
    // A replay of eight turns is 24 frames, and a new page is sent it twice (its attach, and the connection's own).
    for (const cut of [0, 1, 2, 3, 6, 11, 17, 22, 23, 24, 30, 47]) {
      const phone = page();
      phone.sockets[0].cutAfter = cut;
      await phone.conversations.attach(id);
      await waitFor(() => (phone.conversations.caughtUp(id) && phone.states.at(-1) === 'ready' ? 1 : undefined), 'it');
      await new Promise((r) => setTimeout(r, 30));
      results[cut] = said(phone, id);
      phone.connection.close();
    }
    for (const [cut, shown] of Object.entries(results)) expect(shown, `cut after ${cut} frames`).toEqual(whole);
  });

  it('is whole too when the page opened the running conversation by its saved id', async () => {
    const { id } = await eightTurns();
    const phone = page();
    phone.sockets[0].cutAfter = 6;
    await phone.conversations.open({ cwd: join(root, `p${n}`), mode: 'chat', resume: id });
    await waitFor(
      () => (phone.sockets.length === 2 && phone.conversations.caughtUp(id) ? 1 : undefined),
      'the rebuild',
    );
    expect(said(phone, id)).toEqual(whole);
  });

  it('sends only what was missed once the rebuild was all in', async () => {
    const { laptop, id } = await eightTurns();
    const phone = page();
    await phone.conversations.attach(id);
    await waitFor(() => (phone.conversations.caughtUp(id) ? 1 : undefined), 'the rebuild');
    const resets = phone.conversations.resets(id);
    phone.sockets[0].drop();
    fake.script = [{ content: 'Answer 8 while away.' }];
    await laptop.conversations.submit(id, 'question 8');
    await waitFor(() => (said(phone, id).length === 18 ? 1 : undefined), 'the turn it missed');
    expect(said(phone, id)).toEqual([...whole, 'user: question 8', 'assistant: Answer 8']);
    expect(phone.conversations.resets(id)).toBe(resets);
  });
});

describe('a connection that drops around a message', () => {
  const CANNOT_TELL =
    'Quail can’t tell whether your last message arrived. Look for it in the conversation before you send it again.';

  /** A page with a composer on one conversation, as Conversation.tsx wires it, and what its error line said. */
  async function writing(p = page(), unsent?: UnsentStore) {
    const id = await p.conversations.open({ cwd: project(), mode: 'chat' });
    const errors: string[] = [];
    const composer = createComposer({
      connection: p.connection,
      onError: (m) => errors.push(m),
      ...(unsent ? { unsent } : {}),
      readFile: async (file) => (file as unknown as { data: string }).data,
    });
    const at = () => p.conversations.get(id);
    const context = () => composer.setContext({ sessionId: id, held: false, queue: at()?.queue ?? [] });
    const send = async (text: string, pictures: string[] = []) => {
      context();
      if (pictures.length)
        await composer.attach(pictures.map((data) => ({ type: 'image/png', name: 'a.png', data }) as never));
      composer.type(text);
      return composer.submit();
    };
    /** Each message with the pictures the page draws under it. */
    const pictures = () => {
      const blocks = at()?.transcript.blocks ?? [];
      const under = sentImages(id, blocks);
      return blocks.flatMap((b) => (b.kind === 'user' ? [`${b.text} [${under.get(b.id)?.join() ?? ''}]`] : []));
    };
    const words = () => (at()?.transcript.blocks ?? []).flatMap((b) => (b.kind === 'user' ? [b.text] : []));
    const idle = () => waitFor(() => (hub.live()[0]?.busy === false ? 1 : undefined), 'the turn to end');
    const back = () => waitFor(() => (p.sockets.length === 2 && p.states.at(-1) === 'ready' ? 1 : undefined), 'ready');
    return { ...p, id, errors, composer, context, send, pictures, words, idle, back, at };
  }
  /** The same, with a turn running and `queued` waiting behind it. */
  async function queueing(...queued: string[]) {
    fake.script = [{ content: 'Working on it.', delayMs: 400 }, ...queued.map((q) => ({ content: `Did ${q}.` }))];
    const w = await writing();
    await w.send('start');
    for (const text of queued) await w.send(text);
    await waitFor(() => (w.at()?.queue.length === queued.length ? 1 : undefined), 'the queue');
    w.context();
    return w;
  }
  const settled = (ms = 60) => new Promise((r) => setTimeout(r, ms));

  it('does not offer a message for sending again when the engine took it', async () => {
    fake.script = [{ content: 'Hello.' }, { content: 'Hello again.' }];
    const w = await writing();
    w.sockets[0].cutAt = { method: 'turn.submit', heard: true };
    await w.send('hi');
    await w.back();
    await w.idle();
    await settled();
    expect(w.words()).toEqual(['hi']);
    expect(w.composer.getSnapshot().text).toBe('');
    expect(w.errors).toEqual([]);
  });

  it('gives a message back when the engine never heard it, and says so', async () => {
    const w = await writing();
    w.sockets[0].cutAt = { method: 'turn.submit', heard: false };
    await w.send('hi');
    await w.back();
    expect(w.composer.getSnapshot().text).toBe('hi');
    expect(w.errors).toEqual(['The connection dropped.']);
    expect(w.words()).toEqual([]);
  });

  it('keeps a queued message in the queue alone', async () => {
    const w = await queueing('one');
    w.sockets[0].cutAt = { method: 'turn.submit', heard: true };
    await w.send('two');
    await w.back();
    await waitFor(() => (w.at()?.queue.length === 2 ? 1 : undefined), 'both queued');
    expect(w.at()?.queue).toEqual(['one', 'two']);
    expect(w.composer.getSnapshot().text).toBe('');
    expect(w.errors).toEqual([]);
  });

  it.each([
    ['with Up', (c: ComposerController) => c.recall()],
    ['with its button', (c: ComposerController) => c.takeQueued(1)],
  ])('has a queued message taken back %s in the box, once the engine let it go', async (_how, take) => {
    const w = await queueing('one', 'two');
    w.sockets[0].cutAt = { method: 'queue.recall', heard: true };
    await take(w.composer);
    await w.back();
    await waitFor(() => (w.at()?.queue.length === 1 ? 1 : undefined), 'the queue without it');
    expect(w.at()?.queue).toEqual(['one']);
    expect(w.composer.getSnapshot().text).toBe('two');
  });

  it('has a queued message still in the queue when the engine never heard it was wanted back', async () => {
    const w = await queueing('one');
    w.sockets[0].cutAt = { method: 'queue.recall', heard: false };
    await w.composer.recall();
    await w.back();
    await settled();
    expect(w.at()?.queue).toEqual(['one']);
    expect(w.composer.getSnapshot().text).toBe('');
  });

  it('has a message sent into the running turn still marked when the connection dropped, and it goes in once', async () => {
    const answer = held();
    fake.script = [
      { tool_calls: [{ function: { name: 'calculate', arguments: { expression: '2+2' } } }], until: answer.until },
      { content: 'Did two.' },
      { content: 'Did one.' },
    ];
    const w = await writing();
    await w.send('start');
    for (const text of ['one', 'two']) await w.send(text);
    await waitFor(() => (w.at()?.queue.length === 2 ? 1 : undefined), 'the queue');
    w.context();
    w.sockets[0].cutAt = { method: 'queue.send', heard: true };
    await w.composer.sendQueued(1);
    await w.back();
    await waitFor(() => (w.at()?.queueNext === 1 ? 1 : undefined), 'the mark');
    answer.release();
    await waitFor(() => (w.words().length === 3 ? 1 : undefined), 'both messages');
    await w.idle();
    await settled();
    expect(w.words()).toEqual(['start', 'two', 'one']);
    expect(w.at()?.queueNext).toBeUndefined();
    expect(w.errors).toEqual([]);
  });

  it('says nothing went wrong when a waiting message was sent', async () => {
    const w = await queueing('one');
    await w.connection.request('turn.interrupt', { sessionId: w.id });
    await w.idle();
    w.context();
    w.sockets[0].cutAt = { method: 'queue.send', heard: true };
    await w.composer.sendQueued(0);
    await w.back();
    await w.idle();
    await settled();
    expect(w.words()).toEqual(['start', 'one']);
    expect(w.errors).toEqual([]);
  });

  it('knows a message it took even after it closed the conversation for idleness', async () => {
    await newHub({ idleCloseMs: 30 });
    fake.script = [{ content: 'Hello.' }];
    const late: (() => void)[] = [];
    const w = await writing(page((_ms, fn) => late.push(fn)));
    w.sockets[0].cutAt = { method: 'turn.submit', heard: true };
    const sending = w.send('hi');
    await waitFor(() => (late.length > 0 && hub.live().length === 0 ? 1 : undefined), 'the close');
    for (const open of late.splice(0)) open();
    await sending;
    expect(w.composer.getSnapshot().text).toBe('');
    expect(w.errors).toEqual([]);
    expect(fake.requests.filter((r) => r.messages.at(-1)?.content.includes('hi'))).toHaveLength(1);
  });

  it('puts no picture under another message once the engine was closed and counts its turns again', async () => {
    fake.capabilities = ['completion', 'tools', 'thinking', 'vision'];
    await newHub({ idleCloseMs: 30 });
    fake.script = [{ content: 'A cat.' }, { content: 'Fine.' }];
    const late: (() => void)[] = [];
    const w = await writing(page((_ms, fn) => late.push(fn)));
    w.sockets[0].cutAt = { method: 'turn.submit', heard: true };
    const sending = w.send('what is this?', ['iVBORw0KGgo=']);
    await waitFor(() => (late.length > 0 && hub.live().length === 0 ? 1 : undefined), 'the close');
    for (const open of late.splice(0)) open();
    await sending;
    await waitFor(() => (w.conversations.caughtUp(w.id) ? 1 : undefined), 'the rebuild');
    w.pictures();
    await w.send('thanks');
    await waitFor(() => (w.words().length === 2 ? 1 : undefined), 'the next message');
    await w.idle();
    // The rebuilt transcript has no pictures, and the first message of the new engine is another message.
    expect(w.pictures()).toEqual(['what is this? []', 'thanks []']);
  });

  it('keeps the picture of a message written while offline, whatever was closed meanwhile', async () => {
    fake.capabilities = ['completion', 'tools', 'thinking', 'vision'];
    await newHub({ idleCloseMs: 30 });
    fake.script = [{ content: 'Hello.' }, { content: 'A cat.' }];
    const late: (() => void)[] = [];
    const w = await writing(page((_ms, fn) => late.push(fn)));
    await w.send('hi');
    await w.idle();
    w.sockets[0].drop();
    await waitFor(() => (late.length > 0 && hub.live().length === 0 ? 1 : undefined), 'the close');
    const sending = w.send('what is this?', ['iVBORw0KGgo=']);
    for (const open of late.splice(0)) open();
    await sending;
    await waitFor(() => (w.words().length === 2 ? 1 : undefined), 'the message');
    expect(w.pictures()).toEqual(['hi []', 'what is this? [iVBORw0KGgo=]']);
    // Its request must not take the next test's scripted reply.
    await w.idle();
  });

  it('keeps a queued message that was stopped elsewhere, though nobody watches the conversation', async () => {
    await newHub({ idleCloseMs: 40 });
    // Slow enough that "two" is queued behind it; Stop cuts it short.
    fake.script = [{ content: 'Working on it.', delayMs: 4000 }, { content: 'Did two.' }];
    const late: (() => void)[] = [];
    const w = await writing(page((_ms, fn) => late.push(fn)));
    await w.send('start');
    const laptop = page();
    await laptop.conversations.attach(w.id);
    w.sockets[0].cutAt = { method: 'turn.submit', heard: true };
    const sending = w.send('two');
    await waitFor(() => (laptop.conversations.get(w.id)?.queue.length === 1 ? 1 : undefined), 'the queue');
    await laptop.connection.request('turn.interrupt', { sessionId: w.id });
    await w.idle();
    laptop.connection.close();
    await waitFor(() => (late.length > 0 && hub.live()[0]?.clients !== 1 ? 1 : undefined), 'nobody watching');
    await new Promise((r) => setTimeout(r, 150));
    for (const open of late.splice(0)) open();
    await sending;
    await waitFor(() => (w.conversations.caughtUp(w.id) ? 1 : undefined), 'the page to catch up');
    expect(w.at()?.queue).toEqual(['two']);
    expect(w.composer.getSnapshot().text).toBe('');
  });

  it('runs no message that reaches the engine after the page was told it never came', async () => {
    fake.script = [{ content: 'Hello.' }];
    const w = await writing();
    w.sockets[0].cutAt = { method: 'turn.submit', heard: false, lateMs: 120 };
    await w.send('hi');
    expect(w.composer.getSnapshot().text).toBe('hi');
    await new Promise((r) => setTimeout(r, 250));
    expect(w.words()).toEqual([]);
    expect(fake.requests).toHaveLength(0);
    // Sent again by the owner, it is a new message.
    await w.composer.submit();
    await waitFor(() => (w.words().length === 1 ? 1 : undefined), 'the message');
    await w.idle();
  });

  it('forgets a message the server signed the page out around', async () => {
    let signedIn = true;
    const sockets: FakeSocket[] = [];
    const states: ConnectionState[] = [];
    const connection = new Connection({
      url: 'wss://quail.example/ws',
      probeSignedIn: async () => signedIn,
      schedule: (_ms, fn) => setTimeout(fn, 0),
      socket: () => {
        if (signedIn) return sockets[sockets.push(new FakeSocket()) - 1];
        const refused = { send() {}, close() {}, onopen: null, onmessage: null, onclose: null, onerror: null };
        setTimeout(() => (refused as WebSocketLike).onclose?.({ code: 1006 }), 0);
        return refused as WebSocketLike;
      },
    });
    const stop = forgetUnsentOnSignOut(connection);
    connection.onState((s) => states.push(s));
    connection.connect();
    const w = await writing({ connection, sockets, states, conversations: new Conversations(connection) }, unsentStore);
    const gone = w.composer.connect({ focus() {} });
    w.sockets[0].cutAt = { method: 'turn.submit', heard: false };
    const sending = w.send('a private message');
    await waitFor(() => (w.sockets[0].cutAt === undefined ? 1 : undefined), 'the send');
    signedIn = false;
    await waitFor(() => (states.at(-1) === 'signedOut' ? 1 : undefined), 'the sign-out');
    // The sign-in page takes the app's place, and the message goes no further than that.
    gone();
    w.composer.dispose();
    await sending;
    signedIn = true;
    connection.connect();
    await waitFor(() => (states.at(-1) === 'ready' ? 1 : undefined), 'the next sign-in');
    const said: string[] = [];
    const home = createComposer({ connection, onError: (m) => said.push(m), unsent: unsentStore });
    home.setContext({ held: false, queue: [] });
    const left = home.connect({ focus() {} });
    await settled();
    expect(unsentStore.get(w.id)).toBeUndefined();
    expect(said).toEqual([]);
    left();
    home.dispose();
    stop();
  });

  it('takes an approval the engine heard as given, and says nothing went wrong', async () => {
    fake.script = [
      { tool_calls: [{ function: { name: 'write_file', arguments: { path: 'a.txt', content: 'x' } } }] },
      { content: 'Written.' },
    ];
    const p = page();
    const id = await p.conversations.open({ cwd: project(), mode: 'code' });
    await p.conversations.submit(id, 'write it');
    const asked = await waitFor(() => p.conversations.get(id)?.pending[0], 'the approval');
    p.sockets[0].cutAt = { method: 'decision.answer', heard: true };
    await p.connection.request('decision.answer', { sessionId: id, decisionId: asked.decisionId, answer: 'yes' });
    expect(await waitFor(() => p.conversations.get(id)?.ended?.outcome, 'the turn to end')).toBe('done');
  });

  it('says to run /copy again when what it copies was lost with the connection', async () => {
    fake.script = [{ content: 'Hello.' }];
    const w = await writing();
    const copied: unknown[] = [];
    w.connection.onEvent(({ controller }) => {
      if (controller?.kind === 'client.effect') copied.push(controller.text);
    });
    await w.send('hi');
    await w.idle();
    w.sockets[0].cutAt = { method: 'command.invoke', heard: true };
    await w.send('/copy');
    expect(copied).toEqual([]);
    expect(w.errors).toEqual(['The connection dropped before this page got the result. Run the command again.']);
    expect(w.composer.getSnapshot().text).toBe('/copy');
    await w.composer.submit();
    expect(copied).toEqual(['Hello.']);
  });

  it('knows a message arrived after hours of requests from another device', async () => {
    fake.script = [{ content: 'Hello.' }];
    const late: (() => void)[] = [];
    const w = await writing(page((_ms, fn) => late.push(fn)));
    w.sockets[0].cutAt = { method: 'turn.submit', heard: true };
    const sending = w.send('buy milk');
    await waitFor(() => (late.length ? 1 : undefined), 'the drop');
    const laptop = page();
    const other = await laptop.conversations.open({ cwd: project(), mode: 'chat' });
    for (let i = 0; i < 100; i++) await laptop.connection.request('queue.recall', { sessionId: other });
    for (const fn of late.splice(0)) fn();
    await sending;
    await waitFor(() => (w.words().length ? 1 : undefined), 'the message on the page');
    expect(w.words()).toEqual(['buy milk']);
    expect(w.composer.getSnapshot().text).toBe('');
    await settled();
  });

  describe('a Stop', () => {
    /** Two messages, the second queued behind the first, on a page that is back only when `online` says so. */
    async function twoTurns() {
      fake.script = [
        { content: 'One.', delayMs: 200 },
        { content: 'Two.', delayMs: 900 },
      ];
      const late: (() => void)[] = [];
      const w = await writing(page((_ms, fn) => late.push(fn)));
      const ends: string[] = [];
      hub.observe(({ frame }) => {
        const c = frame.controller;
        if (c?.kind === 'turn.ended') ends.push(`${c.turnId} ${c.outcome}`);
      });
      const asked = fake.requests.length;
      await w.send('one');
      await w.send('two');
      await waitFor(() => w.at()?.running, 'the first turn on the page');
      return {
        ...w,
        ends,
        stop: () => sendStop(w.connection.request.bind(w.connection), stopOf(w.id, w.at())),
        away: () => waitFor(() => (late.length ? 1 : undefined), 'the drop'),
        online: () => {
          for (const fn of late.splice(0)) fn();
        },
        second: () => waitFor(() => (fake.requests.length >= asked + 2 ? 1 : undefined), 'the second turn'),
      };
    }

    it('pressed while offline stops the turn it was pressed for, never the one that runs when it goes', async () => {
      const w = await twoTurns();
      w.sockets[0].drop();
      await w.away();
      const stopped = w.stop();
      await w.second();
      w.online();
      expect(await stopped).toBeUndefined();
      await w.idle();
      expect(w.ends).toEqual(['t1 done', 't2 done']);
    });

    it('that reaches the engine late, before the page is back, stops no later turn either', async () => {
      const w = await twoTurns();
      w.sockets[0].cutAt = { method: 'turn.interrupt', heard: false, lateMs: 600 };
      const stopped = w.stop();
      await w.second();
      await settled(600);
      w.online();
      await stopped;
      await w.idle();
      expect(w.ends).toEqual(['t1 done', 't2 done']);
    });

    it.each([
      ['pressed while offline', false],
      ['that reaches the engine late, before the page is back,', true],
    ])('for /compact %s never stops the message that runs after it', async (_when, late) => {
      fake.script = [
        ...['One.', 'Two.', 'Three.'].map((content) => ({ content })),
        { content: 'A summary.', delayMs: 60 },
        { content: 'Later.', delayMs: 900 },
      ];
      const timers: (() => void)[] = [];
      const w = await writing(page((_ms, fn) => timers.push(fn)));
      for (const [i, word] of ['a', 'b', 'c'].entries()) {
        await w.send(`${word} ${'long '.repeat(300)}`);
        await waitFor(() => (w.at()?.ended?.turnId === `t${i + 1}` ? 1 : undefined), 'the turn to end');
      }
      const laptop = page();
      await laptop.conversations.attach(w.id);
      const compacting = w.connection.request('command.invoke', { sessionId: w.id, line: '/compact' });
      await waitFor(() => (w.at()?.status.busy && !w.at()?.running ? 1 : undefined), '/compact on the page');
      await laptop.conversations.submit(w.id, 'later', { queue: true });
      if (late) w.sockets[0].cutAt = { method: 'turn.interrupt', heard: false, lateMs: 500 };
      else w.sockets[0].drop();
      if (!late) await waitFor(() => (timers.length ? 1 : undefined), 'the drop');
      const stopped = sendStop(w.connection.request.bind(w.connection), stopOf(w.id, w.at())).catch(() => {});
      await waitFor(() => laptop.conversations.get(w.id)?.running, 'the later message');
      await settled(600);
      for (const fn of timers.splice(0)) fn();
      await Promise.all([stopped, compacting]);
      const later = await waitFor(() => {
        const ended = laptop.conversations.get(w.id)?.ended;
        return ended?.turnId === 't4' ? ended : undefined;
      }, 'its end');
      expect(later.outcome).toBe('done');
    });

    it('for /compact stops it', async () => {
      fake.script = [...['One.', 'Two.', 'Three.'].map((content) => ({ content })), { content: 'x', delayMs: 3000 }];
      const w = await writing();
      for (const [i, word] of ['a', 'b', 'c'].entries()) {
        await w.send(`${word} ${'long '.repeat(300)}`);
        await waitFor(() => (w.at()?.ended?.turnId === `t${i + 1}` ? 1 : undefined), 'the turn to end');
      }
      void w.connection.request('command.invoke', { sessionId: w.id, line: '/compact' }).catch(() => {});
      await waitFor(() => (w.at()?.status.busy && !w.at()?.running ? 1 : undefined), '/compact on the page');
      await sendStop(w.connection.request.bind(w.connection), stopOf(w.id, w.at()));
      await waitFor(() => (w.at()?.status.busy ? undefined : 1), '/compact to stop');
    });

    describe('pressed for a command, that arrives when its message has just begun,', () => {
      /** A page that prepares /slow until `begin`, and presses Stop as the page showed it before that. */
      async function preparing() {
        const config = mkdtempSync(join(tmpdir(), 'quail-hunt-config-'));
        vi.stubEnv('QUAIL_CONFIG_DIR', config);
        vi.stubEnv('SHELL', '/bin/sh');
        mkdirSync(join(config, 'commands'));
        writeFileSync(join(config, 'commands', 'slow.md'), `Slow !\`${WAITS_FOR_GATE}\``);
        const w = await writing();
        const cwd = String(w.at()?.status.cwd);
        void w.send('/slow');
        await waitFor(() => w.at()?.preparing, 'the command on the page');
        const pressed = stopOf(w.id, w.at());
        return {
          ...w,
          begin: () => writeFileSync(join(cwd, 'gate'), ''),
          stop: () => sendStop(w.connection.request.bind(w.connection), pressed, () => stopOf(w.id, w.at())),
          runs: (turnId: string) => waitFor(() => (w.at()?.running === turnId ? 1 : undefined), `turn ${turnId}`),
          end: (turnId: string) =>
            waitFor(() => (w.at()?.ended?.turnId === turnId ? w.at()?.ended?.outcome : undefined), `${turnId} to end`),
        };
      }

      it('stops that turn, so one press is enough', async () => {
        fake.script = [{ content: 'A long answer.', delayMs: 3000 }];
        const w = await preparing();
        w.begin();
        await w.runs('t1');
        await w.stop();
        expect(await w.end('t1')).toBe('interrupted');
      });

      it.each(['after', '/slow'])('never stops the message that runs after it (%s)', async (next) => {
        fake.script = [{ content: 'One.' }, { content: 'Two.', delayMs: 600 }];
        const w = await preparing();
        void w.send(next);
        await waitFor(() => (w.at()?.queue.length ? 1 : undefined), 'the queue');
        w.begin();
        await w.runs('t2');
        await w.stop();
        expect(await w.end('t2')).toBe('done');
      });
    });

    it('the connection lost is sent again, and the page says it waits until then', async () => {
      fake.script = [{ content: 'A long answer.', delayMs: 3000 }];
      const late: (() => void)[] = [];
      const w = await writing(page((_ms, fn) => late.push(fn)));
      await w.send('one');
      await waitFor(() => w.at()?.running, 'the turn on the page');
      w.sockets[0].cutAt = { method: 'turn.interrupt', heard: false };
      const stopped = sendStop(w.connection.request.bind(w.connection), stopOf(w.id, w.at()));
      await waitFor(() => (late.length ? 1 : undefined), 'the drop');
      await settled();
      expect(w.connection.unsure(w.id)).toEqual([{ stop: true, sent: true }]);
      for (const fn of late.splice(0)) fn();
      await stopped;
      expect(w.connection.unsure(w.id)).toEqual([]);
      await waitFor(() => (w.at()?.ended?.outcome === 'interrupted' ? 1 : undefined), 'the turn to stop');
    });

    it('for a turn of an engine that has restarted stops nothing, though the new one counts from t1 too', async () => {
      const late: (() => void)[] = [];
      fake.script = [{ content: 'One.', delayMs: 100 }];
      const w = await writing(page((_ms, fn) => late.push(fn)));
      await w.send('one');
      await waitFor(() => w.at()?.running, 'the turn on the page');
      const target = stopOf(w.id, w.at());
      await w.idle();
      w.sockets[0].drop();
      await waitFor(() => (late.length ? 1 : undefined), 'the drop');
      const stopped = sendStop(w.connection.request.bind(w.connection), target);
      await newHub({});
      fake.script = [{ content: 'Two.', delayMs: 600 }];
      const laptop = page();
      await laptop.conversations.attach(w.id);
      await laptop.conversations.submit(w.id, 'two');
      const again = await waitFor(() => laptop.conversations.get(w.id)?.running, 'the new engine’s turn');
      expect(again).toBe(target.turnId);
      for (const fn of late.splice(0)) fn();
      await stopped;
      const ended = await waitFor(() => laptop.conversations.get(w.id)?.ended, 'the turn to end');
      expect(ended).toEqual({ turnId: again, outcome: 'done' });
    });

    it('names the running turn on a page that was sent a rebuilt conversation in the middle of it', async () => {
      await newHub({ eventBuffer: 5 });
      fake.script = [
        { content: 'A first answer, of a good many words, to fill the hub.' },
        { content: 'Two.', delayMs: 800 },
      ];
      const laptop = await writing();
      await laptop.send('one');
      await waitFor(() => (laptop.at()?.ended ? 1 : undefined), 'the first turn');
      await laptop.send('two');
      const running = await waitFor(() => laptop.at()?.running, 'the second turn');
      const phone = page();
      await phone.conversations.attach(laptop.id);
      await waitFor(() => (phone.conversations.caughtUp(laptop.id) ? 1 : undefined), 'caught up');
      expect(phone.conversations.resets(laptop.id)).toBeGreaterThan(0);
      expect(phone.conversations.get(laptop.id)?.running).toBe(running);
      await sendStop(
        phone.connection.request.bind(phone.connection),
        stopOf(laptop.id, phone.conversations.get(laptop.id)),
      );
      await waitFor(() => (laptop.at()?.ended?.outcome === 'interrupted' ? 1 : undefined), 'the turn to stop');
      await laptop.idle();
    });
  });

  it('says which message it cannot tell about until it can', async () => {
    fake.script = [{ content: 'Hello.' }, { content: 'Milk.' }];
    const late: (() => void)[] = [];
    const w = await writing(page((_ms, fn) => late.push(fn)));
    const told: unknown[] = [];
    w.connection.onUnsure(() => told.push(w.connection.unsure(w.id)));
    await w.send('hi');
    await w.idle();
    expect(told).toEqual([]);
    w.sockets[0].cutAt = { method: 'turn.submit', heard: true };
    const sending = w.send('buy milk');
    await waitFor(() => (late.length > 0 ? 1 : undefined), 'the drop');
    await settled();
    expect(w.connection.unsure(w.id)).toEqual([{ text: 'buy milk', sent: true }]);
    expect(w.connection.unsure('another')).toEqual([]);
    for (const open of late.splice(0)) open();
    await sending;
    expect(w.connection.unsure(w.id)).toEqual([]);
    expect(told.at(-1)).toEqual([]);
  });

  it('says so of a message written while offline too, until it goes', async () => {
    fake.script = [{ content: 'Hello.', delayMs: 50 }, { content: 'Hello again.' }];
    const late: (() => void)[] = [];
    const w = await writing(page((_ms, fn) => late.push(fn)));
    w.sockets[0].drop();
    await waitFor(() => (late.length > 0 ? 1 : undefined), 'the drop');
    const sending = [w.send('hi'), w.send('and hello')];
    await settled();
    expect(w.connection.unsure(w.id)).toEqual([
      { text: 'hi', sent: false },
      { text: 'and hello', sent: false },
    ]);
    for (const open of late.splice(0)) open();
    await Promise.all(sending);
    expect(w.connection.unsure(w.id)).toEqual([]);
    // The engine takes the first, and the second waits its turn behind it.
    await waitFor(() => (w.words().length === 2 ? 1 : undefined), 'both messages');
    await w.idle();
    expect(w.words()).toEqual(['hi', 'and hello']);
    expect(w.composer.getSnapshot().text).toBe('');
  });

  it('gives the message back when the engine restarted, and says that it cannot tell whether it arrived', async () => {
    const late: (() => void)[] = [];
    fake.script = [{ content: 'Hello.' }];
    const w = await writing(page((_ms, fn) => late.push(fn)));
    w.sockets[0].cutAt = { method: 'turn.submit', heard: true };
    const sending = w.send('hi');
    await w.idle();
    await waitFor(() => (late.length > 0 ? 1 : undefined), 'the drop');
    await newHub({});
    for (const open of late.splice(0)) open();
    await sending;
    expect(w.composer.getSnapshot().text).toBe('hi');
    // It did: the page shows it, answered, once it is back.
    expect(w.errors).toEqual([CANNOT_TELL]);
    await waitFor(() => (w.words().length ? 1 : undefined), 'the conversation');
    expect(w.words()).toEqual(['hi']);
    expect(fake.requests.filter((r) => r.messages.at(-1)?.content.includes('hi'))).toHaveLength(1);
  });

  it('knows that a message waits when its reply was lost and the engine restarted', async () => {
    const late: (() => void)[] = [];
    fake.script = [{ content: 'Hello.' }, { hang: true }];
    const w = await writing(page((_ms, fn) => late.push(fn)));
    await w.send('hi');
    await w.idle();
    await w.send('a long one');
    w.sockets[0].cutAt = { method: 'turn.submit', heard: true };
    const sending = w.send('buy milk');
    await waitFor(() => (late.length > 0 ? 1 : undefined), 'the drop');
    await newHub({});
    for (const open of late.splice(0)) open();
    await sending;
    expect(w.errors).toEqual([]);
    expect(w.composer.getSnapshot().text).toBe('');
    await waitFor(() => (w.at()?.queue.length ? 1 : undefined), 'what waits');
    expect(w.at()?.queue).toEqual(['buy milk']);
  });

  it('says that it cannot tell, too, when the connection never lasts long enough to ask', async () => {
    const late: (() => void)[] = [];
    fake.script = [{ content: 'Hello.' }];
    const w = await writing(page((_ms, fn) => late.push(fn)));
    w.sockets[0].cutAt = { method: 'turn.submit', heard: true };
    const sending = w.send('hi');
    await w.idle();
    for (let i = 0; i < MAX_ATTACH_DROPS; i++) {
      (await waitFor(() => late.shift(), 'the drop'))();
      const socket = w.sockets.at(-1);
      if (socket) socket.cutAt = { method: 'session.attach', heard: false };
    }
    (await waitFor(() => late.shift(), 'the last drop'))();
    await sending;
    expect(w.composer.getSnapshot().text).toBe('hi');
    expect(w.errors).toEqual([CANNOT_TELL]);
  });

  it('gives an answer kept while offline to the question it was for, never to a later one', async () => {
    const late: (() => void)[] = [];
    const phone = page((_ms, fn) => late.push(fn));
    const id = await phone.conversations.open({ cwd: project(), mode: 'chat' });
    fake.script = [{ content: 'Hello.' }];
    await phone.conversations.submit(id, 'hi');
    await waitFor(() => phone.conversations.get(id)?.ended, 'the turn to end');
    const ask = (p: ReturnType<typeof page>) => {
      void p.connection.request('command.invoke', { sessionId: id, line: '/model' }).catch(() => {});
      return waitFor(() => p.conversations.get(id)?.prompts[0], 'the question');
    };
    const old = await ask(phone);
    phone.sockets[0].drop();
    await waitFor(() => (late.length ? 1 : undefined), 'the drop');
    const answering = phone.connection.request('prompt.answer', {
      sessionId: id,
      promptId: old.promptId,
      value: old.items[0].value,
    });
    await newHub({});
    const laptop = page();
    await laptop.conversations.attach(id);
    const asked = await ask(laptop);
    for (const open of late.splice(0)) open();
    await expect(answering).rejects.toMatchObject({ code: 'stale' });
    expect(laptop.conversations.get(id)?.prompts).toEqual([asked]);
    await laptop.connection.request('prompt.answer', { sessionId: id, promptId: asked.promptId, value: null });
  });
});

describe('a conversation deleted on another page or device', () => {
  /** A page showing a conversation with one answer in it, and another page. */
  async function shown() {
    const a = page();
    const b = page();
    const sessionId = await a.conversations.open({ cwd: project(), mode: 'chat' });
    fake.script = [{ content: 'Hello.' }];
    await a.conversations.submit(sessionId, 'hi');
    await waitFor(() => a.conversations.get(sessionId)?.ended, 'the turn to end');
    await waitFor(() => store.hasSession(sessionId) || undefined, 'the save');
    return { a, b, sessionId };
  }
  const blocks = (p: ReturnType<typeof page>, id: string) => p.conversations.get(id)?.transcript.blocks.length;

  it('is said to be deleted by the page showing it, which keeps the transcript and asks for it no more', async () => {
    const { a, b, sessionId } = await shown();
    const before = blocks(a, sessionId);
    await b.connection.request('sessions.delete', { sessionIds: [sessionId] });
    const stopped = await waitFor(() => a.conversations.stopped(sessionId), 'the page to say so');
    expect(stopped).toEqual({ message: 'This conversation was deleted.', gone: true });
    expect(blocks(a, sessionId)).toBe(before);
    // Going back to it says the same, and so does the next connection: nothing is asked of the engine.
    const asked: string[] = [];
    const handle = a.connection.request.bind(a.connection);
    vi.spyOn(a.connection, 'request').mockImplementation(((method: never, params: never) => {
      asked.push(method);
      return handle(method, params);
    }) as typeof a.connection.request);
    await expect(a.conversations.attach(sessionId)).rejects.toThrow('This conversation was deleted.');
    a.sockets[0].drop();
    await waitFor(() => (a.states.at(-1) === 'ready' && a.sockets.length === 2) || undefined, 'the next socket');
    expect(asked).toEqual([]);
    expect(a.conversations.stopped(sessionId)).toEqual(stopped);
  });

  it('leaves its queued messages on the page, for the owner to take along', async () => {
    const { a, b, sessionId } = await shown();
    fake.script = [{ content: 'Working on it.', delayMs: 4000 }];
    await a.conversations.submit(sessionId, 'start');
    await a.connection.request('turn.submit', { sessionId, text: 'two', queue: true });
    await a.connection.request('turn.interrupt', { sessionId });
    await waitFor(() => (a.conversations.get(sessionId)?.status.busy === false ? 1 : undefined), 'the stop');
    await b.connection.request('sessions.delete', { sessionIds: [sessionId] });
    await waitFor(() => a.conversations.stopped(sessionId)?.gone, 'the page to say so');
    expect(a.conversations.get(sessionId)?.queue).toEqual(['two']);
    // Its page is not drawn here, so they are in New's box already.
    expect(unsentStore.get()?.text).toBe('two');
    unsentStore.keep(undefined, { text: '', attached: [] });
  });

  it('gives its waiting messages to a page that deletes it without ever having opened it', async () => {
    const a = page(() => {});
    const sessionId = await a.conversations.open({ cwd: project(), mode: 'chat' });
    fake.script = [{ content: 'Working on it.', delayMs: 4000 }];
    await a.conversations.submit(sessionId, 'start');
    await a.connection.request('turn.submit', { sessionId, text: 'two', queue: true });
    await a.connection.request('turn.interrupt', { sessionId });
    await waitFor(() => (a.conversations.get(sessionId)?.status.busy === false ? 1 : undefined), 'the stop');
    // The laptop is shut: only the other page hears of what follows.
    a.sockets[0].drop();
    const b = page();
    const { sessions } = await b.connection.request('sessions.list', {});
    expect(sessions.find((s) => s.id === sessionId)?.waiting).toBe(1);
    await deleteEach(b.connection.request.bind(b.connection), [sessionId]);
    expect(unsentStore.get()?.text).toBe('two');
    unsentStore.keep(undefined, { text: '', attached: [] });
  });

  describe('when the connection drops around the delete', () => {
    /**
     * A page that deletes a conversation it never opened, in which "two" waits, and loses the connection over it.
     * `meanwhile` happens before the page is back. The conversations in `rest` are deleted with it, after it.
     */
    async function deleting(
      heard: boolean,
      meanwhile: (b: ReturnType<typeof page>) => unknown = () => {},
      rest: string[] = [],
    ) {
      const a = page(() => {});
      const sessionId = await a.conversations.open({ cwd: project(), mode: 'chat' });
      fake.script = [{ content: 'Working on it.', delayMs: 4000 }];
      await a.conversations.submit(sessionId, 'start');
      await a.connection.request('turn.submit', { sessionId, text: 'two', queue: true });
      await a.connection.request('turn.interrupt', { sessionId });
      await waitFor(() => (a.conversations.get(sessionId)?.status.busy === false ? 1 : undefined), 'the stop');
      a.sockets[0].drop();
      const back: (() => void)[] = [];
      const b = page((_ms, fn) => back.push(fn));
      await b.connection.request('sessions.list', {});
      b.sockets[0].cutAt = { method: 'sessions.delete', heard };
      const outcome = deleteEach(b.connection.request.bind(b.connection), [sessionId, ...rest]);
      await waitFor(() => (back.length > 0 && store.hasSession(sessionId) !== heard ? 1 : undefined), 'the drop');
      await meanwhile(b);
      for (const open of back) open();
      return { sessionId, outcome: await outcome };
    }
    const dropped = (reason: string, ...ids: string[]) => ({
      deleted: [],
      gone: [],
      failed: ids.map((id) => ({ id, reason, code: 'offline' })),
    });
    const save = (id: string) => store.saveSession({ id, mode: 'chat', model: 'm', title: null, cwd: project() }, []);

    it('gives the page the messages that waited when only the reply is lost', async () => {
      const { sessionId, outcome } = await deleting(true);
      expect(outcome).toEqual({ deleted: [sessionId], gone: [], failed: [] });
      expect(unsentStore.get()?.text).toBe('two');
      unsentStore.keep(undefined, { text: '', attached: [] });
    });

    it('deletes nothing later when it never arrived, as the conversation may have been continued', async () => {
      const { sessionId, outcome } = await deleting(false);
      expect(outcome).toEqual(dropped('The connection dropped.', sessionId));
      expect(store.hasSession(sessionId)).toBe(true);
      expect(unsentStore.get()?.text ?? '').toBe('');
    });

    it('deletes nothing after the owner signed out, whoever signs in next', async () => {
      save('s-next');
      const signOutAndIn = (b: ReturnType<typeof page>) => {
        b.connection.signedOut();
        b.connection.connect();
        return waitFor(() => (b.states.at(-1) === 'ready' ? 1 : undefined), 'the next sign-in');
      };
      const { sessionId, outcome } = await deleting(false, signOutAndIn, ['s-next']);
      expect(outcome).toEqual(dropped('The connection dropped.', sessionId, 's-next'));
      expect([sessionId, 's-next'].map(store.hasSession)).toEqual([true, true]);
    });

    it('says the messages are gone when the page was away for longer than the engine keeps them', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      try {
        const { sessionId, outcome } = await deleting(true, () => void vi.advanceTimersByTime(DELETED_KEPT_MS));
        expect(outcome).toEqual({ deleted: [sessionId], gone: [], failed: [] });
      } finally {
        vi.useRealTimers();
      }
      const said: string[] = [];
      unsentStore.live(undefined, { add: () => {}, error: (m) => said.push(m) })();
      expect(said).toEqual([
        'A conversation you had left something unsent in was deleted. The messages that were waiting there are gone, because the connection was away for more than a minute.',
      ]);
    });

    it('goes out when the page is back within a minute of the press, and not after', async () => {
      const real = Date.now;
      let later = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + later);
      /** Deletes a saved conversation from a page that has been offline since before the press, and is back `ms` later. */
      const pressedOffline = async (id: string, ms: number) => {
        save(id);
        const back: (() => void)[] = [];
        const b = page((_ms, fn) => back.push(fn));
        await b.connection.request('sessions.list', {});
        b.sockets[0].drop();
        await waitFor(() => (back.length > 0 ? 1 : undefined), 'the drop');
        const outcome = deleteEach(b.connection.request.bind(b.connection), [id]);
        later += ms;
        back[0]();
        return outcome;
      };
      try {
        expect(await pressedOffline('s-soon', 59_000)).toEqual({ deleted: ['s-soon'], gone: [], failed: [] });
        const reason =
          'The connection was away for more than a minute, so Quail did not go on with the delete. Press Delete again if you still want to.';
        expect(await pressedOffline('s-hour', 3_600_000)).toEqual({
          deleted: [],
          gone: [],
          failed: [{ id: 's-hour', reason, code: 'late' }],
        });
      } finally {
        clock.mockRestore();
      }
      expect(store.hasSession('s-soon')).toBe(false);
      expect(store.hasSession('s-hour')).toBe(true);
    });

    it('says it can’t tell when the engine started again meanwhile', async () => {
      const { sessionId, outcome } = await deleting(true, () => newHub({}));
      const reason = 'Quail can’t tell whether that went through. Look for it in the list before you do it again.';
      expect(outcome).toEqual(dropped(reason, sessionId));
    });
  });

  it('is found gone by a page that was offline when it was deleted', async () => {
    const waiting: (() => void)[] = [];
    const a = page((_ms, fn) => void waiting.push(fn));
    const b = page();
    const sessionId = await a.conversations.open({ cwd: project(), mode: 'chat' });
    fake.script = [{ content: 'Hello.' }];
    await a.conversations.submit(sessionId, 'hi');
    await waitFor(() => a.conversations.get(sessionId)?.ended, 'the turn to end');
    await waitFor(() => store.hasSession(sessionId) || undefined, 'the save');
    unsentStore.keep(sessionId, { text: 'half a thought', attached: [] });
    a.sockets[0].drop();
    const back = await waitFor(() => waiting[0], 'the retry');
    await b.connection.request('sessions.delete', { sessionIds: [sessionId] });
    back();
    expect(await waitFor(() => a.conversations.stopped(sessionId), 'the page to say so')).toEqual({
      message: 'Quail no longer has this conversation. It was deleted, or closed before anything was said in it.',
      gone: true,
    });
    expect(unsentStore.get()?.text).toBe('half a thought');
    unsentStore.keep(undefined, { text: '', attached: [] });
  });

  it('is opened again, not called deleted, when it was closed for a delete that was then refused', async () => {
    const { a, b, sessionId } = await shown();
    vi.spyOn(store, 'deleteSessionsById').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    await b.connection.request('sessions.delete', { sessionIds: [sessionId] }).catch(() => {});
    await waitFor(
      () => (a.conversations.resets(sessionId) === 1 && a.conversations.caughtUp(sessionId)) || undefined,
      'it back',
    );
    expect(a.conversations.stopped(sessionId)).toBeUndefined();
    fake.script = [{ content: 'Still here.' }];
    await a.conversations.submit(sessionId, 'there?');
    await waitFor(
      () => JSON.stringify(a.conversations.get(sessionId)).includes('Still here.') || undefined,
      'an answer',
    );
  });
});

describe('an undo in the memories whose reply the connection lost', () => {
  const facts = () => activeRecords().map((r) => r.text);
  /** Two facts, and an undo of the second that the engine hears. `meanwhile` happens before the page is back. */
  async function undone(meanwhile: () => unknown = () => {}) {
    for (const r of activeRecords()) forgetRecord(r.uid);
    for (const text of ['Likes tea.', 'Has a dog.']) addRecord({ text, source: 'user' });
    const back: (() => void)[] = [];
    const a = page((_ms, fn) => back.push(fn));
    await a.connection.request('memory.list', {});
    a.sockets[0].cutAt = { method: 'memory.undo', heard: true };
    const undoing = a.connection.request('memory.undo', {}).catch((e: Error) => e.message);
    await waitFor(() => (back.length > 0 && facts().length === 1 ? 1 : undefined), 'the drop');
    await meanwhile();
    for (const open of back) open();
    return undoing;
  }

  it('says what it undid once the page is back, so the owner does not press again and undo another', async () => {
    expect(await undone()).toMatchObject({ notice: expect.stringContaining('Has a dog.') });
    expect(facts()).toEqual(['Likes tea.']);
  });

  it('says that it can’t tell when the engine started again meanwhile', async () => {
    expect(await undone(() => newHub({}))).toBe(
      'Quail can’t tell whether that went through. Look at your facts before you do it again.',
    );
    expect(facts()).toEqual(['Likes tea.']);
  });
});

describe('a scheduled question added or run in the app, whose reply the connection lost', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  const mac = () => ({ launchd: fakeLaunchd(), program: () => ['/bin/sh', '/bin/cat'] });
  beforeEach(() => void Object.defineProperty(process, 'platform', { value: 'darwin' }));
  afterEach(() => void Object.defineProperty(process, 'platform', platform));

  const NEWS = { when: 'hourly', question: 'news' };
  const CANNOT_TELL = 'Quail can’t tell whether that went through. Look for it in the list before you do it again.';

  /** What the page hears of a request that the engine heard. `meanwhile` happens before the page is back. */
  async function lost<M extends 'schedules.add' | 'schedules.run'>(
    method: M,
    params: MethodParams<M>,
    meanwhile: () => unknown = () => {},
  ) {
    const parts = mac();
    await newHub({ mac: parts });
    const back: (() => void)[] = [];
    const app = page((_ms, fn) => back.push(fn), { operator: true });
    if (method === 'schedules.run') await app.connection.request('schedules.add', NEWS);
    else await app.connection.request('schedules.list', {});
    app.sockets[0].cutAt = { method, heard: true };
    const asking = app.connection.request(method, params).catch((e: Error) => e);
    const heard = () => parts.launchd.calls.some((c) => c.startsWith(method === 'schedules.run' ? 'kick' : 'boot'));
    await waitFor(() => (back.length > 0 && heard() ? 1 : undefined), 'the drop');
    await meanwhile();
    for (const open of back) open();
    return { told: await asking, calls: parts.launchd.calls.map((c) => c.split(' ')[0]) };
  }
  const restarted = () => newHub({ mac: mac() });

  it('says that it was added once the page is back, and is not added twice', async () => {
    const { told } = await lost('schedules.add', NEWS);
    expect(told).toMatchObject({ note: expect.stringMatching(/^The question runs hourly/) });
    expect(listSchedules()).toHaveLength(1);
  });

  it('says that a run has started once the page is back, and does not start another', async () => {
    const { told, calls } = await lost('schedules.run', { id: 1 });
    expect(told).toMatchObject({ note: expect.stringMatching(/^The question has started/) });
    expect(calls).toEqual(['bootstrap', 'kickstart']);
  });

  it('says where to look for one added when the engine started again meanwhile', async () => {
    expect((await lost('schedules.add', NEWS, restarted)).told).toMatchObject({ message: CANNOT_TELL });
    expect(listSchedules()).toHaveLength(1);
  });

  it('says where to look for a run when the engine started again meanwhile', async () => {
    expect((await lost('schedules.run', { id: 1 }, restarted)).told).toMatchObject({ message: CANNOT_TELL });
  });
});

describe('changes pressed on a laptop that is offline, while the phone makes newer ones', () => {
  const save = (id: string, title: string) =>
    store.saveSession({ id, mode: 'chat', model: 'm', title, cwd: project() }, []);
  const reason = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' ? r.reason.message : r.value);
  const late = (did: string) => `The connection was away for more than a minute, so Quail did not ${did}`;

  it('leaves the phone’s as they are when the laptop is back an hour later, and says so', async () => {
    const real = Date.now;
    let slept = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + slept);
    try {
      const back: (() => void)[] = [];
      const laptop = page((_ms, fn) => back.push(fn));
      const phone = page();
      const open = await laptop.conversations.open({ cwd: project(), mode: 'code' });
      await phone.conversations.attach(open);
      save('s-trip', 'Trip');
      const lives = addRecord({ text: 'Lives in Porto.', source: 'user' });
      const todo = store.addTodo('Buy milk');
      laptop.sockets[0].drop();
      await waitFor(() => back[0], 'the drop');

      const pressed = Promise.allSettled([
        laptop.connection.request('sessions.rename', { sessionId: 's-trip', title: 'From the laptop' }),
        laptop.connection.request('memory.undo', {}),
        laptop.connection.request('memory.forget', { uid: lives.uid }),
        laptop.connection.request('todos.set', { id: todo, done: true }),
        laptop.connection.request('session.setAuto', { sessionId: open, auto: true }),
        laptop.connection.request('memory.edit', { uid: lives.uid, text: 'Lives in Faro.', was: 'Lives in Porto.' }),
      ]);
      await phone.connection.request('sessions.rename', { sessionId: 's-trip', title: 'From the phone' });
      await phone.connection.request('memory.edit', { uid: lives.uid, text: 'Lives in Lisbon.' });
      slept = 3_600_000;
      back[0]();
      const said = (await pressed).map(reason);

      const { sessions } = await phone.connection.request('sessions.list', {});
      expect(sessions.find((s) => s.id === 's-trip')?.title).toBe('From the phone');
      expect(activeRecords().map((r) => r.text)).toEqual(['Lives in Lisbon.']);
      expect(store.todoById(todo)?.done).toBe(0);
      expect(phone.conversations.get(open)?.status.auto).toBe(false);
      expect(said).toEqual([
        late('rename the conversation. Rename it again if you still want to.'),
        late('undo the last change. Press Undo last change again if you still want to.'),
        late('forget the fact. Press Forget again if you still want to.'),
        late('change the todo. Press its box again if you still want to.'),
        late('change auto mode. Change it again if you still want to.'),
        // This one goes however late it is: it says which words it is for, and the fact says others by now.
        expect.stringContaining('This fact changed after the page loaded'),
      ]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('a page that slept through an engine restart', () => {
  it('a page that slept through an idle close and a reopen is rebuilt, not patched with the new engine’s frames', async () => {
    await newHub({ idleCloseMs: 30 });
    fake.script = [{ content: 'First answer.' }];
    const timers: (() => void)[] = [];
    const phone = page((_ms, fn) => timers.push(fn));
    const id = await phone.conversations.open({ cwd: project(), mode: 'chat' });
    await phone.conversations.submit(id, 'one');
    await waitFor(() => (phone.conversations.get(id)?.transcript.outcome ? 1 : undefined), 'turn one');
    phone.sockets[0].drop(); // the phone sleeps
    await waitFor(() => (hub.live().length === 0 ? 1 : undefined), 'idle close');

    // The laptop opens the same conversation and carries on until the new engine's seq passes the phone's.
    const laptop = page();
    await laptop.conversations.attach(id);
    const texts = ['two', 'three', 'four'];
    fake.script = texts.map((t) => ({ content: `Answer ${t}.` }));
    for (const t of texts) {
      await laptop.conversations.submit(id, t);
      await waitFor(
        () => (hub.live()[0]?.busy === false && laptop.conversations.get(id)?.transcript.outcome ? 1 : undefined),
        t,
      );
    }
    await waitFor(() => timers[0], 'retry');
    timers[0](); // the phone wakes
    await waitFor(
      () => (phone.conversations.caughtUp(id) && phone.states.at(-1) === 'ready' ? 1 : undefined),
      'caught up',
    );
    await new Promise((r) => setTimeout(r, 100));
    const users = phone.conversations
      .get(id)!
      .transcript.blocks.filter((b) => b.kind === 'user')
      .map((b) => (b as { text: string }).text);
    expect(users).toEqual(['one', 'two', 'three', 'four']);
  });
});

describe('a page that is open while the engine restarts and a command is prepared (#534)', () => {
  it('shows it waiting in the conversation, and does not get its line back in the box as well', async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    vi.stubEnv('QUAIL_CONFIG_DIR', process.env.QUAIL_DATA_DIR);
    const commands = join(process.env.QUAIL_DATA_DIR ?? '', 'commands');
    mkdirSync(commands);
    // It ends by itself after some seconds, so a run that is killed leaves no shell behind.
    const gate = 'touch started; i=0; while [ ! -e gate ] && [ $i -lt 1000 ]; do sleep 0.01; i=$((i+1)); done';
    writeFileSync(join(commands, 'slow.md'), `Slow $ARGUMENTS !\`${gate}; echo opened\``);
    const cwd = project();
    fake.script = [{ content: 'Hello.' }];
    const { conversations, connection, sockets } = page();
    const id = await conversations.open({ cwd, mode: 'chat' });
    await conversations.submit(id, 'first');
    await waitFor(() => (conversations.get(id)?.transcript.outcome ? 1 : undefined), 'turn one');
    const queue = () => conversations.get(id)?.queue ?? [];
    const errors: string[] = [];
    const box = createComposer({ connection, onError: (m) => errors.push(m) });
    box.setContext({ sessionId: id, held: false, queue: [] });
    const disconnect = box.connect({ focus: () => {} });

    box.type('/slow one', 9);
    const sent = box.submit();
    await waitFor(() => (existsSync(join(cwd, 'started')) ? 1 : undefined), 'the shell part');
    await newHub({});
    await sent;
    sockets[0].drop();
    await waitFor(() => (queue().length ? 1 : undefined), 'what waits');

    expect(queue()).toEqual(['/slow one']);
    expect(conversations.get(id)?.queueForOwner).toEqual([0]);
    expect(box.getSnapshot().text).toBe('');
    expect(errors).toEqual([]);
    writeFileSync(join(cwd, 'gate'), '');
    disconnect();
  });
});

describe('what a rebuild after a reset shows of decisions', () => {
  it('shows a waiting question, and not once it is answered', async () => {
    await newHub({ eventBuffer: 5 });
    fake.script = [{ content: 'A few words, so the hub keeps more frames than it has room for.' }];
    const laptop = page();
    const id = await laptop.conversations.open({ cwd: project(), mode: 'chat' });
    await laptop.conversations.submit(id, 'hello');
    await waitFor(() => (laptop.conversations.get(id)?.transcript.outcome ? 1 : undefined), 'the turn');
    void laptop.connection.request('command.invoke', { sessionId: id, line: '/model' }).catch(() => {});
    const asked = await waitFor(() => laptop.conversations.get(id)?.prompts[0], 'the question');

    const phone = page();
    await phone.conversations.attach(id);
    await waitFor(() => (phone.conversations.caughtUp(id) ? 1 : undefined), 'caught up');
    expect(phone.conversations.resets(id)).toBeGreaterThan(0);
    expect(phone.conversations.get(id)?.prompts[0]?.promptId).toBe(asked.promptId);

    await laptop.connection.request('prompt.answer', { sessionId: id, promptId: asked.promptId, value: null });
    await waitFor(() => (phone.conversations.get(id)?.prompts.length === 0 ? 1 : undefined), 'the question to close');
    const tablet = page();
    await tablet.conversations.attach(id);
    await waitFor(() => (tablet.conversations.caughtUp(id) ? 1 : undefined), 'caught up');
    expect(tablet.conversations.resets(id)).toBeGreaterThan(0);
    expect(tablet.conversations.get(id)?.prompts).toEqual([]);
  });

  it.each([
    ['replayed', undefined],
    ['rebuilt', 5],
  ])(
    'shows both of two waiting questions once the page is %s, and nothing waits when both are answered',
    async (_how, eventBuffer) => {
      await newHub(eventBuffer === undefined ? {} : { eventBuffer });
      fake.script = [{ content: 'A few words, so the hub keeps more frames than it has room for.' }];
      const laptop = page();
      const id = await laptop.conversations.open({ cwd: project(), mode: 'chat' });
      await laptop.conversations.submit(id, 'hello');
      await waitFor(() => (laptop.conversations.get(id)?.transcript.outcome ? 1 : undefined), 'the turn');
      const phone = page();
      await phone.conversations.attach(id);
      const asked = (p: typeof phone) => p.conversations.get(id)?.prompts.map((q) => q.title) ?? [];
      const answerFirst = (p: typeof phone) =>
        p.connection.request('prompt.answer', {
          sessionId: id,
          promptId: p.conversations.get(id)?.prompts[0].promptId ?? '',
          value: null,
        });
      for (const [p, line] of [
        [laptop, '/delete'],
        [phone, '/model'],
      ] as const) {
        const before = asked(p).length;
        void p.connection.request('command.invoke', { sessionId: id, line }).catch(() => {});
        await waitFor(() => (asked(p).length > before ? 1 : undefined), line);
      }
      const both = [expect.stringContaining('Delete message 1'), 'Model'];
      expect(asked(phone)).toEqual(both);
      const reloaded = page();
      await reloaded.conversations.attach(id);
      await waitFor(() => (reloaded.conversations.caughtUp(id) ? 1 : undefined), 'caught up');
      expect(asked(reloaded)).toEqual(both);

      await answerFirst(reloaded);
      await waitFor(() => (asked(laptop).length === 1 ? 1 : undefined), 'the first to close');
      expect(asked(laptop)).toEqual(['Model']);
      expect(hub.live()[0].waiting).toBe(true);
      await answerFirst(laptop);
      await waitFor(() => (asked(phone).length === 0 ? 1 : undefined), 'the second to close');
      expect(hub.live()[0].waiting).toBe(false);
    },
  );

  it('shows no card on a second reset after another device answered it', async () => {
    await newHub({ eventBuffer: 5 });
    const cwd = project();
    fake.script = [
      { content: 'I will now run the command for you, one word at a time.' },
      {
        content: 'Running it.',
        tool_calls: [{ function: { name: 'run_command', arguments: { command: 'curl http://example.invalid' } } }],
      },
      { content: 'Done.' },
    ];
    const laptop = page();
    const id = await laptop.conversations.open({ cwd, mode: 'code' });
    await laptop.conversations.submit(id, 'say something');
    await waitFor(() => (laptop.conversations.get(id)?.transcript.outcome ? 1 : undefined), 'first turn');
    await laptop.conversations.submit(id, 'run it');
    const decision = await waitFor(() => laptop.conversations.get(id)?.pending[0], 'the approval');

    const phone = page();
    await phone.conversations.attach(id);
    await waitFor(() => phone.conversations.get(id)?.pending[0], 'the card on the phone');
    await laptop.connection.request('decision.answer', {
      sessionId: id,
      decisionId: decision.decisionId,
      answer: 'no',
    });
    await waitFor(() => (phone.conversations.get(id)?.pending.length === 0 ? 1 : undefined), 'the card to go');

    const tablet = page();
    await tablet.conversations.attach(id);
    await waitFor(() => (tablet.conversations.caughtUp(id) ? 1 : undefined), 'caught up');
    expect(tablet.conversations.get(id)?.pending).toEqual([]);
    const blocks = tablet.conversations.get(id)!.transcript.blocks;
    expect(blocks.some((b) => b.kind === 'approval' && b.answer === undefined)).toBe(false);
  });
});

describe('session.attach and the engine generation', () => {
  it('resets a client that names no generation after frame 0, and refuses an empty one', async () => {
    fake.script = [{ content: 'Hello.' }];
    const laptop = page();
    const id = await laptop.conversations.open({ cwd: project(), mode: 'chat' });
    await laptop.conversations.submit(id, 'hi');
    await waitFor(() => (laptop.conversations.get(id)?.transcript.outcome ? 1 : undefined), 'the turn');
    const { connection } = laptop;
    expect((await connection.request('session.attach', { sessionId: id, afterSeq: 2 })).reset).toBe(true);
    expect((await connection.request('session.attach', { sessionId: id, afterSeq: 0 })).reset).toBeUndefined();
    const generation = (await connection.request('session.attach', { sessionId: id, afterSeq: 0 })).generation;
    expect(typeof generation).toBe('string');
    const current = laptop.conversations.get(id)!.lastSeq;
    const same = await connection.request('session.attach', { sessionId: id, afterSeq: current, generation });
    expect(same.reset).toBeUndefined();
    const other = await connection.request('session.attach', { sessionId: id, afterSeq: current, generation: 'old' });
    expect(other.reset).toBe(true);
    await expect(
      connection.request('session.attach', { sessionId: id, afterSeq: 0, generation: '' } as never),
    ).rejects.toThrow();
  });

  it('starts a conversation over when open() meets a new engine whose frames number below the old ones', async () => {
    fake.script = [{ content: 'First answer.' }, { content: 'Second answer.' }, { content: 'Third answer.' }];
    const cwd = project();
    const phone = page();
    const id = await phone.conversations.open({ cwd, mode: 'chat' });
    for (const text of ['one', 'two']) {
      await phone.conversations.submit(id, text);
      await waitFor(
        () => (hub.live()[0]?.busy === false && phone.conversations.get(id)?.transcript.outcome ? 1 : undefined),
        text,
      );
    }
    const seen = phone.conversations.get(id)!.lastSeq;
    await phone.connection.request('session.close', { sessionId: id });
    await waitFor(() => (hub.live().length === 0 ? 1 : undefined), 'the close');

    await phone.conversations.open({ cwd, mode: 'chat', resume: id });
    await waitFor(() => (phone.conversations.caughtUp(id) ? 1 : undefined), 'caught up');
    expect(phone.conversations.get(id)!.lastSeq).toBeLessThan(seen + 1);
    const users = phone.conversations.get(id)!.transcript.blocks.filter((b) => b.kind === 'user');
    expect(users.map((b) => (b as { text: string }).text)).toEqual(['one', 'two']);
    expect(phone.conversations.resets(id)).toBeGreaterThan(0);
  });
});
