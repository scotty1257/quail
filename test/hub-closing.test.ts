import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { type Input, queueToSave, savedQueue } from '../src/engine/input';
import type { Frame } from '../src/engine/protocol/frames';
import * as store from '../src/store/db';
import { activeRecords } from '../src/store/memory';
import { FakeOllama } from './fake-ollama';

/** What a conversation keeps when its engine closes it: for idleness, at a server's stop or at the app's Quit. */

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

function client(o: { operator?: boolean } = {}) {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) }, o);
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

describe('a queued message when its conversation closes', () => {
  /** A conversation whose first turn is still waiting for the model, with these messages queued behind it. */
  async function queuedBehind(c: ReturnType<typeof client>, ...queued: Record<string, unknown>[]): Promise<string> {
    const sessionId = await open(c);
    fake.script = [{ hang: true }];
    await c.result('turn.submit', { sessionId, text: 'Plan my trip to Porto.' });
    await waitFor(() => (fake.requests.length ? true : undefined), 'the request');
    for (const message of queued) await c.result('turn.submit', { sessionId, ...message, queue: true });
    return sessionId;
  }
  async function stop(c: ReturnType<typeof client>, sessionId: string) {
    await c.result('turn.interrupt', { sessionId });
    await waitFor(() => c.events('turn.ended')[0], 'the stopped turn');
  }
  const waiting = (c: ReturnType<typeof client>) => c.events('queue.updated').at(-1);
  const texts = () => fake.requests.map((r) => String(r.messages.at(-1)?.content));

  it('is offered back when an idle conversation is opened again, and goes only when the owner sends it', async () => {
    hub = newHub({ idleCloseMs: 30 });
    const c = client();
    const sessionId = await queuedBehind(c, { text: 'and then book the train' }, { text: 'and a hotel' });
    await stop(c, sessionId);
    c.conn.detach();
    await waitFor(() => (hub.live().length === 0 ? true : undefined), 'the idle close');

    const back = client();
    await back.result('session.attach', { sessionId });
    expect(waiting(back)).toEqual({ kind: 'queue.updated', items: ['and then book the train', 'and a hotel'] });
    await new Promise((r) => setTimeout(r, 60));
    expect(fake.requests).toHaveLength(1);

    fake.script = [{ content: 'Booked.' }, { content: 'That too.' }];
    await back.result('queue.send', { sessionId, index: 0, text: 'and then book the train' });
    await waitFor(
      () => (waiting(back)?.kind === 'queue.updated' && fake.requests.length === 3 ? true : undefined),
      'both',
    );
    expect(texts()[1]).toContain('and then book the train');
    expect(waiting(back)).toEqual({ kind: 'queue.updated', items: [] });
    // Sent once: the next time it opens there is nothing to offer.
    await waitFor(() => (hub.live().every((l) => !l.busy) ? true : undefined), 'the turns');
    back.conn.detach();
    await waitFor(() => (hub.live().length === 0 ? true : undefined), 'the second idle close');
    const again = client();
    await again.result('session.attach', { sessionId });
    expect(again.events('queue.updated')).toEqual([]);
  });

  it('is offered back after the server restarts in the middle of the turn before it', async () => {
    hub = newHub();
    const sessionId = await queuedBehind(client(), { text: 'and then book the train' });
    await hub.closeAll();
    expect(fake.requests).toHaveLength(1);

    hub = newHub();
    const c = client();
    await c.result('session.open', { cwd: root, resume: sessionId });
    expect(waiting(c)).toEqual({ kind: 'queue.updated', items: ['and then book the train'] });
    expect(await c.result('queue.recall', { sessionId })).toEqual({ text: 'and then book the train' });
    await hub.closeAll();

    hub = newHub();
    const later = client();
    await later.result('session.open', { cwd: root, resume: sessionId });
    expect(later.events('queue.updated')).toEqual([]);
  });

  it('is still there when the engine dies without closing the conversation', async () => {
    hub = newHub();
    const c = client();
    const sessionId = await open(c);
    fake.script = [{ content: 'Hello.' }, { hang: true }];
    await c.result('turn.submit', { sessionId, text: 'Hi.' });
    await waitFor(() => c.events('turn.ended')[0], 'the first turn');
    await c.result('turn.submit', { sessionId, text: 'Plan my trip to Porto.' });
    await c.result('turn.submit', { sessionId, text: 'and then book the train', queue: true });
    expect(savedQueue(store.loadSessionById(sessionId)?.queued ?? null).map((q) => q.text)).toEqual([
      'and then book the train',
    ]);
  });

  it.each([
    ['a browser', false],
    ['the desktop app', true],
  ])("keeps what its sender's mentions may reach, sent from %s", async (_who, operator) => {
    hub = newHub();
    const outside = join(mkdtempSync(join(tmpdir(), 'quail-closing-outside-')), 'outside.txt');
    writeFileSync(outside, 'words from outside');
    const text = `read @${outside}`;
    const sessionId = await queuedBehind(client({ operator }), { text });
    await hub.closeAll();

    hub = newHub();
    const c = client();
    await c.result('session.open', { cwd: root, resume: sessionId });
    fake.script = [{ content: 'Done.' }];
    await c.result('queue.send', { sessionId, index: 0, text });
    await waitFor(() => (fake.requests.length === 2 ? true : undefined), 'the queued message');
    expect(texts()[1]).toContain('outside.txt');
    expect(texts()[1].includes('words from outside')).toBe(operator);
  });
});

describe('queueToSave and savedQueue', () => {
  it('keep everything a message was queued with, but hook answers, which are asked for again', () => {
    const typed: Input = { text: 'look', images: ['aGk='], spoken: true, mentions: { mentionRoots: ['/w'] } };
    const command: Input = { text: 'Quail wrote this.', line: '/standup', label: 'Standup' };
    const retry: Input = { text: 'hi', attached: 'hi + file', ownWords: 'hi', unread: ['a.png'], hooked: {} as never };
    const { hooked: _asked, ...retried } = retry;
    expect(savedQueue(queueToSave([typed, command, retry]))).toEqual([typed, command, retried]);
    expect(queueToSave([])).toBeNull();
    expect(savedQueue(null)).toEqual([]);
  });

  it('a mention limit that cannot be read allows no folder, and the words are kept', () => {
    for (const mentions of [7, { mentionRoots: 'all' }, { roots: ['/w'] }])
      expect(savedQueue(JSON.stringify([{ text: 'read @a', mentions }]))).toEqual([
        { text: 'read @a', mentions: { mentionRoots: [] } },
      ]);
  });

  it('what is not a queued message is left out', () => {
    expect(savedQueue('{')).toEqual([]);
    expect(savedQueue('{"text":"a"}')).toEqual([]);
    expect(savedQueue('[1, {"text": 2}, {"text": "kept"}]')).toEqual([{ text: 'kept' }]);
  });
});
