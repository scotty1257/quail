import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { type Input, isUnwritten, queueToSave, savedQueue, sharedQueue } from '../src/engine/input';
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

interface HubSetup {
  capture?: 'auto' | 'off';
  idleCloseMs?: number;
  roots?: string[];
  /** Code mode starts in auto mode. */
  autoApprove?: boolean;
  /** When the MCP servers have started, which every open waits for. */
  ready?: Promise<void>;
}
function newHub(o: HubSetup = {}): SessionHub {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    local: { ...DEFAULTS.local, start: false },
    grounding: 'off',
    checkpoints: false,
    autoApprove: !!o.autoApprove,
    models: { ...models, embed: '' },
    memory: { capture: o.capture ?? 'off', remote: '' },
    compaction: { ...DEFAULTS.compaction, target: 0.01 }, // so /compact has something to take out of a short chat
  };
  const mcp = o.ready && ({ ready: o.ready } as never);
  return new SessionHub({ config, roots: o.roots ?? [root], idleCloseMs: o.idleCloseMs, mcp });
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

/** A conversation in which the owner said one thing worth remembering; `reading` runs when a capture asks for it. */
async function toRemember(c: ReturnType<typeof client>, reading: () => unknown = () => {}): Promise<string> {
  fake.responder = (req) => {
    const system = String(req.messages[0].content);
    if (/what a personal assistant should remember/.test(system)) {
      reading();
      return { content: JSON.stringify({ facts: ['Is a nurse in Leeds.'] }) };
    }
    if (/sort facts/.test(system))
      return { content: JSON.stringify({ kind: 'identity', sensitive: false, entities: [] }) };
    return undefined;
  };
  const sessionId = await open(c);
  fake.script = [{ content: 'Good to know.' }];
  await c.result('turn.submit', { sessionId, text: 'I am a nurse in Leeds.' });
  await waitFor(() => c.events('turn.ended')[0], 'the turn');
  return sessionId;
}

it('asks in auto mode for a call that did not run before the idle close, once the conversation is open again (#490)', async () => {
  hub = newHub({ idleCloseMs: 30, autoApprove: true });
  const c = client();
  const cwd = join(root, `p${++n}`);
  mkdirSync(cwd);
  const { sessionId } = await c.result('session.open', { cwd, mode: 'code' });
  const args = { command: 'echo a > a.txt' };
  const asText = `<tool_call>\n${JSON.stringify({ name: 'run_command', arguments: args })}\n</tool_call>`;
  const real = { tool_calls: [{ function: { name: 'run_command', arguments: args } }] };
  const answer = async (of: ReturnType<typeof client>, text: string, what: string) => {
    const ended = of.events('turn.ended').length; // a page that opens it again is sent the earlier turn too
    await of.result('turn.submit', { sessionId, text });
    const asked = await waitFor(() => of.events('approval.requested')[0] ?? of.events('turn.ended')[ended], what);
    if (asked.kind !== 'approval.requested') throw new Error(`the command ran without a question: ${what}`);
    await of.result('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'no' });
    await waitFor(() => of.events('turn.ended')[ended], 'the turn');
  };
  fake.script = [{ content: asText }, real, { content: 'Done.' }];
  await answer(c, 'go', 'the call written as text');
  c.conn.detach();
  await waitFor(() => (hub.live().length === 0 ? true : undefined), 'the idle close');

  const back = client();
  await back.result('session.attach', { sessionId });
  await answer(back, 'go on', 'the same call after the reopen');
});

describe('stopping the engine soon after an answer', () => {
  it('still remembers what the owner said', async () => {
    hub = newHub({ capture: 'auto' });
    await toRemember(client());
    await hub.closeAll();
    expect(activeRecords().map((r) => r.text)).toEqual(['Is a nurse in Leeds.']);
  });

  it('takes no more work while it stops, and says why', async () => {
    hub = newHub({ capture: 'auto' });
    const c = client();
    const asked: Promise<string>[] = [];
    const refusal = (method: string, params: Record<string, unknown>) =>
      c.result(method, params).then(
        () => `${method} went ahead`,
        (e: Error) => e.message,
      );
    const sessionId = await toRemember(c, () => {
      asked.push(
        refusal('session.attach', { sessionId }),
        refusal('session.open', { cwd: root, mode: 'chat' }),
        refusal('turn.submit', { sessionId, text: 'One more thing.' }),
      );
    });
    await hub.closeAll();
    for (const said of await Promise.all(asked)) expect(said).toMatch(/unavailable Quail is stopping/);
    expect(asked).toHaveLength(3);
    expect(hub.live()).toEqual([]);
  });
});

describe('a conversation the page closes while quail still remembers what was said', () => {
  it.each([
    ['a message', 'turn.submit', { text: 'One more thing.' }],
    ['a waiting message', 'queue.send', { index: 0, text: 'and then book the train' }],
  ])('does not start a turn for %s sent meanwhile', async (_what, method, params) => {
    hub = newHub({ capture: 'auto' });
    const c = client();
    let meanwhile: Promise<string> | undefined;
    const sessionId = await toRemember(c, () => {
      meanwhile ??= c.result(method, { sessionId, ...params }).then(
        () => 'went ahead',
        (e: Error) => e.message,
      );
    });
    if (method === 'queue.send') {
      fake.script = [{ content: 'Thinking it over. '.repeat(40), delayMs: 20 }];
      await c.result('turn.submit', { sessionId, text: 'And I like trains.' });
      await c.result('turn.submit', { sessionId, text: params.text, queue: true });
      await c.result('turn.interrupt', { sessionId });
      await waitFor(() => c.events('turn.ended')[1], 'the stopped turn');
    }
    const turns = c.events('turn.started').length;
    await c.result('session.close', { sessionId });
    expect(await waitFor(() => meanwhile, 'the message')).toMatch(/closed|closing/);
    expect(c.events('turn.started')).toHaveLength(turns);
  });
});

describe('a conversation still waiting to open when the engine stops', () => {
  it.each(['session.open', 'session.attach'])('is not opened after it (%s)', async (method) => {
    hub = newHub();
    const sessionId = await toRemember(client());
    await hub.closeAll();

    let started = () => {};
    hub = newHub({ ready: new Promise((resolve) => (started = () => resolve())) });
    const params = method === 'session.open' ? { cwd: root, resume: sessionId } : { sessionId };
    const said = client()
      .result(method, params)
      .catch((e: Error) => e.message);
    await hub.closeAll();
    started();
    expect(await said).toMatch(/unavailable Quail is stopping/);
    expect(hub.live()).toEqual([]);
  });
});

describe('a database that cannot be written when a conversation closes', () => {
  /** Another program holding the database, as a backup or a second quail in the middle of a write does. */
  function lock(): () => void {
    const other = new DatabaseSync(process.env.QUAIL_DB as string);
    other.exec('BEGIN IMMEDIATE');
    return () => {
      other.exec('ROLLBACK');
      other.close();
    };
  }
  beforeEach(() => void store.getDb(process.env.QUAIL_DB, 20));

  it('does not end the engine when the close is an idle one: the conversation opens again', async () => {
    const unhandled: unknown[] = [];
    const heard = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', (e) => unhandled.push(e));
    try {
      hub = newHub({ idleCloseMs: 20 });
      const c = client();
      const sessionId = await toRemember(c);
      const unlock = lock();
      c.conn.detach();
      await waitFor(() => (hub.live().length === 0 ? true : undefined), 'the idle close');
      await new Promise((r) => setTimeout(r, 60));
      unlock();
      expect(unhandled).toEqual([]);
      expect(await client().result('session.attach', { sessionId })).toMatchObject({ sessionId });
    } finally {
      process.removeAllListeners('unhandledRejection');
      for (const listener of heard) process.on('unhandledRejection', listener);
    }
  });

  it('does not keep a stopping engine from remembering what was said', async () => {
    hub = newHub({ capture: 'auto' });
    let unlock = () => {};
    await toRemember(client(), () => unlock());
    unlock = lock();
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
  const queue = (c: ReturnType<typeof client>) => {
    const frame = c.events('queue.updated').at(-1);
    return frame?.kind === 'queue.updated' ? frame : undefined;
  };
  /** What the page shows as waiting; the messages' ids are random. */
  const waiting = (c: ReturnType<typeof client>) => {
    const frame = queue(c);
    if (!frame) return undefined;
    const { ids: _random, ...shown } = frame;
    return shown;
  };
  const texts = () => fake.requests.map((r) => String(r.messages.at(-1)?.content));
  const sent = (text: string) => waitFor(() => (texts().at(-1)?.includes(text) ? true : undefined), text);
  /** Every turn and command has ended. */
  const quiet = () => waitFor(() => (hub.live().every((l) => !l.busy) ? true : undefined), 'the last turn');

  it('is offered back when an idle conversation is opened again, and goes only when the owner sends it', async () => {
    hub = newHub({ idleCloseMs: 30 });
    const c = client();
    const sessionId = await queuedBehind(c, { text: 'and then book the train' }, { text: 'and a hotel' });
    await stop(c, sessionId);
    c.conn.detach();
    await waitFor(() => (hub.live().length === 0 ? true : undefined), 'the idle close');

    const back = client();
    await back.result('session.attach', { sessionId });
    const items = ['and then book the train', 'and a hotel'];
    expect(waiting(back)).toEqual({ kind: 'queue.updated', items, forOwner: [0, 1] });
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
    expect(waiting(c)).toEqual({ kind: 'queue.updated', items: ['and then book the train'], forOwner: [0] });
    expect(await c.result('queue.recall', { sessionId })).toEqual({ text: 'and then book the train' });
    await hub.closeAll();

    hub = newHub();
    const later = client();
    await later.result('session.open', { cwd: root, resume: sessionId });
    expect(later.events('queue.updated')).toEqual([]);
  });

  it.each([
    ['another message', 'turn.submit', { text: 'What did we do?' }],
    ['a command', 'command.invoke', { line: '/compact' }],
  ])('is not sent behind %s once its conversation was opened again', async (_what, method, params) => {
    hub = newHub();
    const old = [{ text: 'then delete the old branch' }, { text: 'and the tag' }];
    const sessionId = await queuedBehind(client(), ...old);
    await hub.closeAll();

    hub = newHub();
    const c = client();
    await c.result('session.open', { cwd: root, resume: sessionId });
    const ended = c.events('turn.ended').length;
    fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
    await c.result(method, { sessionId, ...params });
    if (method === 'turn.submit')
      await waitFor(() => (c.events('turn.ended').length > ended ? true : undefined), 'the turn');
    await new Promise((r) => setTimeout(r, 60));
    expect(texts().filter((t) => /delete the old branch|and the tag/.test(t))).toEqual([]);
    expect(waiting(c)).toEqual({ kind: 'queue.updated', items: old.map((q) => q.text), forOwner: [0, 1] });

    // Once the owner sends it, the rest follows as it was meant to.
    await c.result('queue.send', { sessionId, index: 0, text: old[0].text });
    await waitFor(() => (texts().at(-1)?.includes('and the tag') ? true : undefined), 'both');
  });

  it('once dropped, no longer holds back what is queued after it', async () => {
    hub = newHub();
    const sessionId = await queuedBehind(client(), { text: 'then delete the old branch' });
    await hub.closeAll();

    hub = newHub();
    const c = client();
    await c.result('session.open', { cwd: root, resume: sessionId });
    await c.result('queue.recall', { sessionId });
    fake.script = [{ content: 'one', delayMs: 30 }, { content: 'two' }];
    await c.result('turn.submit', { sessionId, text: 'What did we do?' });
    await c.result('turn.submit', { sessionId, text: 'And before that?', queue: true });
    await waitFor(() => (texts().at(-1)?.includes('And before that?') ? true : undefined), 'the queued message');
  });

  describe('from before a restart, with others queued since', () => {
    const OLD = 'then delete the old branch';
    /** A page on a conversation reopened with this message waiting, and a turn of its own under way: `text`. */
    async function reopened(text: string, reply: Record<string, unknown>, ...more: Record<string, unknown>[]) {
      hub = newHub();
      const sessionId = await queuedBehind(client(), { text: OLD }, ...more);
      await hub.closeAll();
      hub = newHub();
      const c = client();
      await c.result('session.open', { cwd: root, resume: sessionId });
      const start = async () => {
        fake.script = [reply, { content: 'two' }, { content: 'three' }];
        const asked = fake.requests.length;
        await c.result('turn.submit', { sessionId, text });
        await waitFor(() => (fake.requests.length > asked ? true : undefined), 'the request');
      };
      return { c, sessionId, start };
    }
    /** Nothing runs any more, and the old message is still the owner's to send. */
    async function oldStays(c: ReturnType<typeof client>) {
      await quiet();
      await new Promise((r) => setTimeout(r, 60));
      expect(texts().filter((t) => t.includes(OLD))).toEqual([]);
      expect(waiting(c)).toEqual({ kind: 'queue.updated', items: [OLD], forOwner: [0] });
    }

    it('stays, and one queued behind a new turn goes after it', async () => {
      const { c, sessionId, start } = await reopened('new one', { content: 'one', delayMs: 40 });
      await start();
      await c.result('turn.submit', { sessionId, text: 'new two', queue: true });
      expect(waiting(c)).toEqual({ kind: 'queue.updated', items: [OLD, 'new two'], forOwner: [0] });
      await sent('new two');
      await oldStays(c);
    });

    it('stays, and one queued by another client goes', async () => {
      const { c, sessionId, start } = await reopened('new one', { content: 'one', delayMs: 40 });
      await start();
      const second = client();
      await second.result('session.attach', { sessionId });
      await second.result('turn.submit', { sessionId, text: 'new two', queue: true });
      await sent('new two');
      await oldStays(c);
    });

    it('stays when the owner sends only the one queued since', async () => {
      const { c, sessionId, start } = await reopened('new one', { hang: true });
      await start();
      await c.result('turn.submit', { sessionId, text: 'new two', queue: true });
      await c.result('turn.interrupt', { sessionId });
      await quiet();
      await c.result('queue.send', { sessionId, index: 1, text: 'new two' });
      await sent('new two');
      await oldStays(c);
    });

    it('stays when the owner sends one of the others, stops it, and says something else', async () => {
      const { c, sessionId } = await reopened('new one', { content: 'one' }, { text: 'and the tag' });
      fake.script = [{ hang: true }, { content: 'one' }];
      await c.result('queue.send', { sessionId, index: 1, text: 'and the tag' });
      await sent('and the tag');
      await c.result('turn.interrupt', { sessionId });
      await quiet();
      await c.result('turn.submit', { sessionId, text: 'new one' });
      await sent('new one');
      await oldStays(c);
    });

    it('dropped while they wait, does not hold them back', async () => {
      const { c, sessionId, start } = await reopened('new one', { content: 'one', delayMs: 40 });
      await start();
      await c.result('turn.submit', { sessionId, text: 'new two', queue: true });
      expect(await c.result('queue.recall', { sessionId, index: 0, text: OLD })).toEqual({ text: OLD });
      await sent('new two');
      expect(waiting(c)).toEqual({ kind: 'queue.updated', items: [] });
    });

    it('stays after /clear, and one queued in the new conversation goes', async () => {
      const { c, sessionId, start } = await reopened('new one', { content: 'one', delayMs: 40 });
      await c.result('command.invoke', { sessionId, line: '/clear' });
      await start();
      await c.result('turn.submit', { sessionId, text: 'new two', queue: true });
      await sent('new two');
      await oldStays(c);
    });
  });

  it('is still there when the page closes the conversation just as the engine stops', async () => {
    hub = newHub();
    const c = client();
    const sessionId = await queuedBehind(c, { text: 'and then book the train' });
    const closed = c.result('session.close', { sessionId });
    await Promise.all([closed, hub.closeAll()]);
    expect(savedQueue(store.loadSessionById(sessionId)?.queued ?? null).map((q) => q.text)).toEqual([
      'and then book the train',
    ]);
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

  describe('left by Stop (#459)', () => {
    const LEFT = ['and then book the train', 'and a hotel'];
    async function stopped() {
      hub = newHub();
      const c = client();
      const sessionId = await queuedBehind(c, ...LEFT.map((text) => ({ text })));
      await stop(c, sessionId);
      return { c, sessionId };
    }
    const left = () => texts().filter((t) => LEFT.some((text) => t.includes(text)));

    it.each([
      ['another message', 'turn.submit', { text: 'What did we do?' }],
      ['a command', 'command.invoke', { line: '/compact' }],
    ])('is not sent behind %s, and once the owner sends one the rest follows', async (_what, method, params) => {
      const { c, sessionId } = await stopped();
      fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
      await c.result(method, { sessionId, ...params });
      await quiet();
      await new Promise((r) => setTimeout(r, 60));
      expect(left()).toEqual([]);
      expect(waiting(c)).toEqual({ kind: 'queue.updated', items: LEFT, forOwner: [0, 1] });

      await c.result('queue.send', { sessionId, index: 0, text: LEFT[0] });
      await sent(LEFT[1]);
      expect(left()).toHaveLength(2);
    });

    it('is sent once when the conversation /clear set aside is opened again before the new one is saved', async () => {
      const { c, sessionId } = await stopped();
      await c.result('command.invoke', { sessionId, line: '/clear' });
      const aside = store.listSessions().find((s) => s.id !== sessionId)?.id ?? 'none';
      const other = client();
      await other.result('session.open', { cwd: root, resume: aside });
      const shown = [waiting(c), waiting(other)].map((q) => q?.items.length ?? 0);
      fake.script = Array.from({ length: 6 }, () => ({ content: 'one' }));
      for (const [page, id] of [
        [other, aside],
        [c, sessionId],
      ] as const) {
        await page.result('queue.send', { sessionId: id, index: 0, text: LEFT[0] }).catch(() => {});
        await quiet();
        await new Promise((r) => setTimeout(r, 60));
      }
      const times = LEFT.map((text) => fake.requests.filter((r) => r.messages.at(-1)?.content.includes(text)).length);
      expect({ shown, times }).toEqual({ shown: expect.anything(), times: [1, 1] });
    });

    /** What the saved conversation has waiting. */
    const saved = (id: string) => savedQueue(store.loadSessionById(id)?.queued ?? null).map((q) => q.text);
    /** The conversation /clear set aside. */
    const setAside = (sessionId: string) => store.listSessions().find((s) => s.id !== sessionId)?.id ?? 'none';

    it('waits with the conversation /clear set aside until the new one is saved', async () => {
      const { c, sessionId } = await stopped();
      await c.result('command.invoke', { sessionId, line: '/clear' });
      expect(waiting(c)).toEqual({ kind: 'queue.updated', items: LEFT, forOwner: [0, 1] });
      // The engine may die now, with nothing saved under the new conversation's id.
      expect(saved(setAside(sessionId))).toEqual(LEFT);
      // A second /clear sets nothing aside, and must not lose them.
      await c.result('command.invoke', { sessionId, line: '/clear' });
      await c.result('queue.recall', { sessionId, index: 1, text: LEFT[1] });
      expect(saved(setAside(sessionId))).toEqual([LEFT[0]]);

      await hub.closeAll();
      hub = newHub();
      const later = client();
      // Closing saved it under the new one, whose owner it waits for.
      await later.result('session.open', { cwd: root, resume: sessionId });
      expect(waiting(later)).toEqual({ kind: 'queue.updated', items: [LEFT[0]], forOwner: [0] });
    });

    it('goes over to the conversation after /clear with its first turn', async () => {
      const { c, sessionId } = await stopped();
      await c.result('command.invoke', { sessionId, line: '/clear' });
      fake.script = [{ content: 'one' }];
      await c.result('turn.submit', { sessionId, text: 'What did we do?' });
      await quiet();
      expect(saved(sessionId)).toEqual(LEFT);
      expect(saved(setAside(sessionId))).toEqual([]);
      expect(left()).toEqual([]);
    });

    it('does not hold back a message queued behind the next turn', async () => {
      const { c, sessionId } = await stopped();
      fake.script = [{ content: 'one', delayMs: 40 }, { content: 'two' }];
      await c.result('turn.submit', { sessionId, text: 'What did we do?' });
      await c.result('turn.submit', { sessionId, text: 'And before that?', queue: true });
      await sent('And before that?');
      await quiet();
      expect(left()).toEqual([]);
    });

    it('by stopping a command, waits for the owner too', async () => {
      hub = newHub();
      const c = client();
      const sessionId = await open(c);
      fake.script = [{ content: 'Hello.' }, { content: 'Fine.' }, { hang: true }, { content: 'one' }];
      for (const text of ['Hi.', 'How are you?']) {
        await c.result('turn.submit', { sessionId, text: `${text} ${'lorem ipsum '.repeat(600)}` });
        await quiet();
      }
      const summary = c.result('command.invoke', { sessionId, line: '/compact' });
      await waitFor(() => (fake.requests.length === 3 ? true : undefined), 'the summary');
      await c.result('turn.submit', { sessionId, text: LEFT[0], queue: true });
      await c.result('turn.interrupt', { sessionId });
      await summary;
      await c.result('turn.submit', { sessionId, text: 'What did we do?' });
      await quiet();
      await new Promise((r) => setTimeout(r, 60));
      expect(left()).toEqual([]);
      expect(waiting(c)).toEqual({ kind: 'queue.updated', items: [LEFT[0]], forOwner: [0] });
    });
  });

  describe('with the same words as another one', () => {
    /** Two from before a restart, and one since with the first one's words, all held back; and what the page shows. */
    async function twins() {
      hub = newHub();
      const sessionId = await queuedBehind(client(), { text: 'run it' }, { text: 'and push' });
      await hub.closeAll();
      hub = newHub();
      const c = client();
      await c.result('session.open', { cwd: root, resume: sessionId });
      fake.script = [{ hang: true }, { content: 'Ran.' }];
      await c.result('turn.submit', { sessionId, text: 'new one' });
      await sent('new one');
      await c.result('turn.submit', { sessionId, text: 'run it', queue: true });
      await c.result('turn.interrupt', { sessionId });
      await quiet();
      const { items = [], ids = [] } = queue(c) ?? {};
      expect(items).toEqual(['run it', 'and push', 'run it']);
      expect(new Set(ids).size).toBe(3);
      return { c, sessionId, newest: { sessionId, index: 2, text: 'run it', id: ids[2] } };
    }
    const older = { kind: 'queue.updated', items: ['run it', 'and push'], forOwner: [0, 1] };

    it('is sent once: the same Send again, from a list that is out of date, sends nothing', async () => {
      const { c, newest } = await twins();
      const asked = fake.requests.length;
      await c.result('queue.send', newest);
      await quiet();
      expect(await c.result('queue.send', newest)).toEqual({ turnId: null });
      await new Promise((r) => setTimeout(r, 60));
      expect(fake.requests).toHaveLength(asked + 1);
      expect(waiting(c)).toEqual(older);
    });

    it('from a page that sends no id, is found by its place and words, as before there were ids', async () => {
      const { c, newest } = await twins();
      const { id: _none, ...named } = newest;
      expect(await c.result('queue.recall', named)).toEqual({ text: 'run it' });
      expect(waiting(c)).toEqual(older);
      // The next one with those words, at that place or before it.
      expect(await c.result('queue.recall', named)).toEqual({ text: 'run it' });
      expect(waiting(c)).toEqual({ kind: 'queue.updated', items: ['and push'], forOwner: [0] });
    });

    it('is dropped once, however often Drop is pressed', async () => {
      const { c, newest } = await twins();
      const [first, second] = await Promise.all([c.result('queue.recall', newest), c.result('queue.recall', newest)]);
      expect([first, second]).toEqual([{ text: 'run it' }, { text: null }]);
      expect(waiting(c)).toEqual(older);
    });
  });

  /** Who holds a message and what they may attach: the desktop app anything, a page what its server's folders hold. */
  const APP = { operator: true, wide: false };
  const PAGE = { operator: false, wide: false };
  const WIDE_PAGE = { operator: false, wide: true };
  it.each([
    ['the app, sent from the app', APP, APP, true],
    ['the app, sent from a page', APP, PAGE, false],
    ['a page, sent from a page', PAGE, PAGE, false],
    ['a page, sent from the app', PAGE, APP, false],
    ['a page, and its server still serves the folder', WIDE_PAGE, WIDE_PAGE, true],
    ['a page, and its server serves the folder no longer', WIDE_PAGE, PAGE, false],
  ])('attaches only what both who wrote it and who sends it may: queued in %s', async (_who, wrote, sends, reached) => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'quail-closing-outside-')));
    writeFileSync(join(folder, 'outside.txt'), 'words from outside');
    const roots = (o: { wide: boolean }) => (o.wide ? [root, folder] : [root]);
    const text = `read @${join(folder, 'outside.txt')}`;
    hub = newHub({ roots: roots(wrote) });
    const sessionId = await queuedBehind(client(wrote), { text }, { text: `${text} again` });
    await hub.closeAll();

    hub = newHub({ roots: roots(sends) });
    const c = client(sends);
    await c.result('session.open', { cwd: root, resume: sessionId });
    fake.script = [{ content: 'Done.' }, { content: 'Done.' }];
    await c.result('queue.send', { sessionId, index: 0, text });
    // The one behind it goes because of the same Send.
    await waitFor(() => (fake.requests.length === 3 ? true : undefined), 'both queued messages');
    for (const sent of texts().slice(1)) {
      expect(sent).toContain('outside.txt');
      expect(sent.includes('words from outside')).toBe(reached);
    }
  });
});

describe('sharedQueue: the messages waiting here and in the saved conversation, which another engine may change', () => {
  const queue = (...ids: string[]): Input[] => ids.map((id) => ({ id, text: id }));
  const ids = (list: Input[]) => list.map((input) => input.id);

  it.each([
    ['a new one here stays', ['a', 'b'], ['a'], ['a'], ['a', 'b']],
    ['a new one there joins after the one it follows', ['a', 'c'], ['a', 'b'], ['a'], ['a', 'b', 'c']],
    ['new ones there come first when nothing here is before them', ['c'], ['a', 'b', 'c'], ['c'], ['a', 'b', 'c']],
    ['one sent or dropped there goes', ['a', 'b'], ['b'], ['a', 'b'], ['b']],
    ['one sent or dropped here stays gone', ['b'], ['a', 'b'], ['a', 'b'], ['b']],
    ['one here goes and one there comes at once', ['a'], ['b'], ['a'], ['b']],
    ['one taken along to another conversation leaves only what was not known here', [], ['a', 'b'], ['a'], ['b']],
  ])('%s', (_what, here, saved, known, both) => {
    expect(ids(sharedQueue(queue(...here), queue(...saved), new Set(known)))).toEqual(both);
  });

  it('keeps a command that is still being written in its place, and saves it as its line', () => {
    const [before, after] = queue('before', 'after');
    const slow: Input = { id: 'slow', text: '', line: '/slow', images: ['aGk='], writing: new AbortController() };
    const { writing: _writing, ...unwritten } = slow;
    const here = [before, slow, after];
    expect(savedQueue(queueToSave(here))).toEqual([before, unwritten, after]);
    expect([before, slow, unwritten].map(isUnwritten)).toEqual([false, true, true]);
    // The one here is the one that is being written, whatever the saved one says.
    expect(sharedQueue(here, [before, unwritten, after], new Set(['before', 'slow', 'after']))).toEqual(here);
    expect(sharedQueue(here, [before], new Set(['before', 'slow', 'after']))).toEqual([before]);
  });
});

describe('queueToSave and savedQueue', () => {
  it('keep everything a message was queued with, but hook answers, which are asked for again', () => {
    const typed: Input = { id: 'a', text: 'look', images: ['aGk='], spoken: true, mentions: { mentionRoots: ['/w'] } };
    const pins = { model: 'big', think: true };
    const command: Input = { id: 'b', text: 'Quail wrote this.', line: '/standup', pins, read: 'read .env' };
    const outside: Input = { ...command, id: 'g', read: { outside: 'read ~/a.txt (a file outside the project)' } };
    const again: Input = { id: 'd', text: 'Quail wrote this.', typedLine: '/standup', pins };
    const briefing: Input = { id: 'e', text: 'Quail wrote this.', typedLine: '', label: "Today's briefing" };
    const now = 'Quail wrote this. Now.';
    const edited: Input = { id: 'f', text: now, ownWords: now, typedLine: '/standup\nNow' };
    const retried: Input = { id: 'c', text: 'hi', attached: 'hi + file', ownWords: 'hi', unread: ['a.png'] };
    const retry: Input = { ...retried, hooked: {} as never, heldWith: Symbol('held'), kept: true };
    const kept = [typed, command, outside, again, briefing, edited];
    expect(savedQueue(queueToSave([...kept, retry]))).toEqual([...kept, retried]);
    expect(queueToSave([])).toBeNull();
    expect(savedQueue(null)).toEqual([]);
  });

  it('one saved without a name has the same one each time it is read, and no other message has it', () => {
    const older = JSON.stringify([{ text: 'go on' }, { text: 'go on' }, { text: 'and then stop' }]);
    const names = savedQueue(older).map(({ id }) => id);
    expect(savedQueue(older).map(({ id }) => id)).toEqual(names);
    expect(new Set(names).size).toBe(3);
  });

  it.each([true, false, 'low', 'medium', 'high'] as const)('keep a command that asks for think: %s', (think) => {
    const pins = { model: 'big', think };
    const command: Input = { id: 'a', text: 'Plan it.', line: '/plan-it', pins };
    expect(savedQueue(queueToSave([command]))).toEqual([command]);
  });

  it('a note of what a command read that can’t be read still says that it read a secret', () => {
    for (const saved of ['7', '{}', '{"other": "x"}', '{"outside": "x", "secret": 7}']) {
      const [{ read }] = savedQueue(`[{"id": "a", "text": "kept", "line": "/x", "read": ${saved}}]`);
      expect(read, saved).toBe('ran a command that read a secret');
    }
  });

  it('a mention limit that cannot be read allows no folder, and the words are kept', () => {
    for (const mentions of [7, { mentionRoots: 'all' }, { roots: ['/w'] }])
      expect(savedQueue(JSON.stringify([{ id: 'a', text: 'read @a', mentions }]))).toEqual([
        { id: 'a', text: 'read @a', mentions: { mentionRoots: [] } },
      ]);
  });

  it('paths that cannot be read as not the owner’s leave no words that are, so a retry attaches nothing', () => {
    const [read] = savedQueue(
      JSON.stringify([{ id: 'a', text: 'hi', attached: 'hi @a', ownWords: 'hi @a', unread: 7 }]),
    );
    expect(read).toEqual({ id: 'a', text: 'hi', attached: 'hi @a' });
  });

  it('a typed line that cannot be read says that nothing was typed, not that all of it was', () => {
    const [read] = savedQueue(JSON.stringify([{ id: 'a', text: 'wrote', ownWords: 'wrote', typedLine: 7 }]));
    expect(read).toEqual({ id: 'a', text: 'wrote', ownWords: 'wrote', typedLine: '' });
  });

  it('what is not a queued message is left out', () => {
    expect(savedQueue('{')).toEqual([]);
    expect(savedQueue('{"text":"a"}')).toEqual([]);
    expect(savedQueue('[1, {"id": "a", "text": 2}, {"id": "b", "text": "kept"}]')).toEqual([{ id: 'b', text: 'kept' }]);
    expect(savedQueue('[{"id": "b", "text": "kept", "pins": {"model": 7}}]')).toEqual([{ id: 'b', text: 'kept' }]);
  });
});
