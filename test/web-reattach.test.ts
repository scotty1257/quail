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
