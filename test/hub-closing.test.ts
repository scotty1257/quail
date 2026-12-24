import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import * as store from '../src/store/db';
import { activeRecords } from '../src/store/memory';
import { FakeOllama } from './fake-ollama';

/** What a conversation keeps when its engine closes it: for idleness, at a server's stop or at the app's Quit. */

type EventFrame = Extract<Frame, { kind: 'event' }>;
const fake = new FakeOllama();
let hub: SessionHub;
let root = '';
let n = 0;
beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.close());

function newHub(o: { capture?: 'auto' | 'off'; idleCloseMs?: number } = {}): SessionHub {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models: { ...models, embed: '' },
    memory: { capture: o.capture ?? 'off', remote: '' },
  };
  return new SessionHub({ config, roots: [root], idleCloseMs: o.idleCloseMs });
}
beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-closing-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-closing-root-')));
});
afterEach(() => hub.closeAll());

function client() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  const events = (kind: string) =>
    frames.flatMap((f) => (f.kind === 'event' && f.controller?.kind === kind ? [f.controller] : []));
  async function result(method: string, params: Record<string, unknown>) {
    const requestId = `r${++n}`;
    await conn.handle({ kind: 'request', requestId, method, params } as never);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply') throw new Error(`no reply for ${method}`);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.code} ${reply.error.message}`);
    // biome-ignore lint/suspicious/noExplicitAny: a test reads whatever the method returns
    return reply.result as Record<string, any>;
  }
  return { frames, conn, events, result };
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
async function open(c: ReturnType<typeof client>): Promise<string> {
  const cwd = join(root, `p${++n}`);
  mkdirSync(cwd);
  return (await c.result('session.open', { cwd, mode: 'chat' })).sessionId;
}

describe('stopping the engine soon after an answer', () => {
  it('still remembers what the owner said', async () => {
    hub = newHub({ capture: 'auto' });
    fake.responder = (req) => {
      const system = String(req.messages[0].content);
      if (/what a personal assistant should remember/.test(system))
        return { content: JSON.stringify({ facts: ['Is a nurse in Leeds.'] }) };
      if (/sort facts/.test(system))
        return { content: JSON.stringify({ kind: 'identity', sensitive: false, entities: [] }) };
      return undefined;
    };
    const c = client();
    const sessionId = await open(c);
    fake.script = [{ content: 'Good to know.' }];
    await c.result('turn.submit', { sessionId, text: 'I am a nurse in Leeds.' });
    await waitFor(() => c.events('turn.ended')[0], 'the turn');
    await hub.closeAll();
    expect(activeRecords().map((r) => r.text)).toEqual(['Is a nurse in Leeds.']);
  });
});
