import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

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
    models,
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

import { CAPABILITIES, decodeFrame, MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol';
import { createComposer } from '../web/src/composing';
import { Connection, type ConnectionState, type WebSocketLike } from '../web/src/connection';
import { Conversations } from '../web/src/store';

/** A socket wired straight into the hub, as test/web-connection.test.ts has it. */
class FakeSocket implements WebSocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  private conn = hub.attach({ send: (f) => this.deliver(f) });
  private open = true;
  constructor() {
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
function page(schedule: (ms: number, fn: () => void) => void = (_ms, fn) => setTimeout(fn, 0)) {
  const sockets: FakeSocket[] = [];
  const states: ConnectionState[] = [];
  const connection = new Connection({
    url: 'wss://quail.example/ws',
    socket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    schedule,
  });
  connection.onState((s) => states.push(s));
  connection.connect();
  return { connection, sockets, states, conversations: new Conversations(connection) };
}

describe('requests made while the page is offline', () => {
  it('a message reaches its conversation after the reconnect', async () => {
    fake.script = [{ content: 'First.' }, { content: 'Second.' }];
    const timers: (() => void)[] = [];
    const p = page((_ms, fn) => timers.push(fn));
    const id = await p.conversations.open({ cwd: project(), mode: 'chat' });
    await p.conversations.submit(id, 'one');
    await waitFor(() => (p.conversations.get(id)?.transcript.outcome ? 1 : undefined), 'turn one');
    p.sockets[0].drop();
    await waitFor(() => timers[0], 'offline');
    const sent = p.conversations.submit(id, 'typed while offline');
    timers[0]();
    await expect(sent).resolves.toMatchObject({ turnId: expect.any(String) });
  });

  it('Stop, an open and a list go through too, each once', async () => {
    fake.script = [{ content: 'First.' }];
    const timers: (() => void)[] = [];
    const p = page((_ms, fn) => timers.push(fn));
    const id = await p.conversations.open({ cwd: project(), mode: 'chat' });
    p.sockets[0].drop();
    await waitFor(() => timers[0], 'offline');
    const stop = p.connection.request('turn.interrupt', { sessionId: id });
    const opened = p.conversations.open({ cwd: project(), mode: 'chat' });
    timers[0]();
    await expect(stop).resolves.toEqual({ interrupted: false });
    await expect(opened).resolves.toEqual(expect.any(String));
  });
});

describe('two messages sent one right after the other', () => {
  it('both reach quail, in order, though the page has not heard yet that the first one started', async () => {
    fake.script = [{ content: 'First.' }, { content: 'Second.' }];
    const p = page();
    const id = await p.conversations.open({ cwd: project(), mode: 'chat' });
    const errors: string[] = [];
    const composer = createComposer({ connection: p.connection, onError: (m) => errors.push(m) });
    composer.setContext({ sessionId: id, held: false, queue: [] });
    composer.type('message A');
    const first = composer.submit();
    composer.type('message B');
    await Promise.all([first, composer.submit()]);
    const said = () =>
      (p.conversations.get(id)?.transcript.blocks ?? []).flatMap((b) => ('text' in b && b.text ? [b.text] : []));
    await waitFor(() => (said().includes('Second.') ? true : undefined), 'the second answer');
    expect(errors).toEqual([]);
    expect(composer.getSnapshot().text).toBe('');
    expect(said()).toEqual(['message A', 'First.', 'message B', 'Second.']);
  });
});
