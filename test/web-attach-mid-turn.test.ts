import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/desktop/hub';
import type { Frame } from '../src/desktop/protocol/frames';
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
async function newHub(o: { eventBuffer?: number; idleCloseMs?: number }) {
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

import { CAPABILITIES, decodeFrame, MAX_FRAME_BYTES, PROTOCOL } from '../src/desktop/protocol';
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

describe('attaching mid-turn after a reset', () => {
  it('shows quail still working, and the queued message', async () => {
    await newHub({ eventBuffer: 5 });
    fake.script = [{ content: 'one two three four five six seven eight nine ten '.repeat(20), delayMs: 20 }];
    const laptop = page();
    const id = await laptop.conversations.open({ cwd: project(), mode: 'chat' });
    await laptop.conversations.submit(id, 'count');
    await laptop.conversations.submit(id, 'then this', { queue: true });
    await waitFor(() => ((laptop.conversations.get(id)?.lastSeq ?? 0) > 20 ? 1 : undefined), 'text');

    const phone = page();
    await phone.conversations.attach(id);
    await waitFor(() => (phone.conversations.caughtUp(id) ? 1 : undefined), 'caught up');
    expect(hub.live()[0].busy).toBe(true);
    const s = phone.conversations.get(id)!;
    expect({ busy: s.status.busy, queue: s.queue }).toEqual({ busy: true, queue: ['then this'] });
  });

  it('shows a finished conversation as idle', async () => {
    await newHub({ eventBuffer: 5 });
    fake.script = [{ content: 'one two three four five six seven eight nine ten '.repeat(5) }];
    const laptop = page();
    const id = await laptop.conversations.open({ cwd: project(), mode: 'chat' });
    await laptop.conversations.submit(id, 'count');
    await waitFor(() => (laptop.conversations.get(id)?.transcript.outcome ? 1 : undefined), 'turn end');

    const phone = page();
    await phone.conversations.attach(id);
    await waitFor(() => (phone.conversations.caughtUp(id) ? 1 : undefined), 'caught up');
    const s = phone.conversations.get(id)!;
    expect({ busy: s.status.busy, queue: s.queue }).toEqual({ busy: false, queue: [] });
  });
});
