import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { savedQueue } from '../src/engine/input';
import type { Frame } from '../src/engine/protocol/frames';
import * as store from '../src/store/db';
import { FakeOllama, held } from './fake-ollama';
import { WAITS_FOR_GATE } from './shell-gate';

/*
 * A command that takes a moment to write its message (a shell part runs, an MCP server answers) keeps its place: what
 * is sent after it runs after it. /slow waits until the test opens its gate, and /tools:ask until the test answers.
 */

/** Answers the MCP prompt the hub is waiting for. */
let prompted: { resolve: (text: string) => void; reject: (e: Error) => void };
vi.mock('../src/mcp', async (original) => ({
  ...(await original<typeof import('../src/mcp')>()),
  mcpPromptCommands: () => [
    {
      name: '/tools:ask',
      help: '',
      prompt: { name: 'ask' },
      server: {
        name: 'tools',
        getPrompt: () =>
          new Promise<string>((resolve, reject) => {
            prompted = { resolve, reject };
          }),
      },
    },
  ],
}));

type EventFrame = Extract<Frame, { kind: 'event' }>;
type Reply = Extract<Frame, { kind: 'reply' }>;

const fake = new FakeOllama();
let hub: SessionHub;
let folder = '';
let n = 0;

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-slow-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('SHELL', '/bin/sh');
  store.closeDb();
  fake.reset();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-slow-root-')));
  folder = join(root, 'home');
  mkdirSync(folder);
  mkdirSync(join(data, 'commands'));
  writeFileSync(join(data, 'commands', 'slow.md'), `Slow $ARGUMENTS !\`${WAITS_FOR_GATE}\``);
  writeFileSync(join(data, 'commands', 'plain.md'), 'Plain $ARGUMENTS');
  mkdirSync(join(data, 'skills', 'careful'), { recursive: true });
  writeFileSync(
    join(data, 'skills', 'careful', 'SKILL.md'),
    '---\nname: careful\ndescription: Be careful\n---\nBe careful.',
  );
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models,
    memory: { capture: 'off', remote: '' },
  };
  hub = new SessionHub({ config, roots: [root] });
});
afterEach(async () => {
  openGate();
  await hub.closeAll();
  vi.unstubAllEnvs();
});

const openGate = () => writeFileSync(join(folder, 'gate'), '');
const slowStarted = () => vi.waitFor(() => expect(existsSync(join(folder, 'started'))).toBe(true), WAIT);
const WAIT = { timeout: 8000, interval: 5 };

async function openPage() {
  const frames: Frame[] = [];
  let conn = hub.attach({ send: (f) => frames.push(f) });
  /** Sends a request; the reply comes when the hub gives it. */
  async function ask(method: string, params: Record<string, unknown>): Promise<Reply> {
    const requestId = `r${++n}`;
    await conn.handle({ kind: 'request', requestId, method, params } as never);
    return vi.waitFor(() => {
      const reply = frames.find((f): f is Reply => f.kind === 'reply' && f.requestId === requestId);
      if (!reply) throw new Error(`no reply to ${method}`);
      return reply;
    }, WAIT);
  }
  const result = async (method: string, params: Record<string, unknown>) => {
    const reply = await ask(method, params);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result as Record<string, unknown>;
  };
  const { sessionId } = await result('session.open', { cwd: folder, mode: 'chat' });
  const controllers = (kind: string) =>
    frames
      .filter((f): f is EventFrame => f.kind === 'event')
      .flatMap((f) => (f.controller?.kind === kind ? [f.controller as Record<string, unknown>] : []));
  const busyFrames = () =>
    controllers('status.changed').flatMap(({ busy, command }) =>
      busy === undefined ? [] : [{ busy, ...(command === undefined ? {} : { command }) }],
    );
  return {
    ask: (method: string, params: Record<string, unknown> = {}) => ask(method, { sessionId, ...params }),
    say: (text: string) => result('turn.submit', { sessionId, text, queue: true }),
    /** Loads the page again: what it was waiting for is gone with it. */
    reload: async () => {
      conn.detach();
      conn = hub.attach({ send: (f) => frames.push(f) });
      await result('session.attach', { sessionId, afterSeq: 0 });
    },
    notices: () =>
      frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'notice' ? [String(f.event.text)] : [])),
    /** What each turn that started was sent as, oldest first. */
    turns: () => controllers('turn.started').map((c) => c.line ?? c.input),
    queue: () => controllers('queue.updated').at(-1)?.items ?? [],
    /** The status frames that say whether quail is busy, with the command it prepares. */
    statuses: () => busyFrames(),
    preparing: () => busyFrames().at(-1),
    /** What a page that has to start over is told last. */
    reopened: async () => {
      const seen: Frame[] = [];
      const other = hub.attach({ send: (f) => seen.push(f) });
      const params = { sessionId, afterSeq: 1, generation: 'an engine before this one' };
      await other.handle({ kind: 'request', requestId: `r${++n}`, method: 'session.attach', params } as never);
      return vi.waitFor(() => {
        const last = seen.filter((f): f is EventFrame => f.kind === 'event').at(-1);
        if (!last) throw new Error('nothing was replayed');
        return last.controller;
      }, WAIT);
    },
    busy: () => controllers('status.changed').findLast((c) => 'busy' in c)?.busy,
    ended: (count: number) => vi.waitFor(() => expect(controllers('turn.ended')).toHaveLength(count), WAIT),
  };
}

describe('a command that takes a moment to write its message', () => {
  it('runs before a message sent after it, and quail is working meanwhile', async () => {
    const page = await openPage();
    const command = page.ask('command.invoke', { line: '/slow one' });
    await slowStarted();
    expect(page.busy()).toBe(true);
    expect(await page.say('after')).toEqual({ queued: true });
    fake.script = [{ content: 'One.' }, { content: 'Two.' }];
    openGate();
    expect(await command).toMatchObject({ ok: true, result: { ran: true, turn: true, turnId: 't1' } });
    await page.ended(2);
    expect(page.turns()).toEqual(['/slow one', 'after']);
    expect(JSON.stringify(fake.requests[0])).toContain('opened');
  });

  it('is named to every page while it is prepared, also to one that opens meanwhile', async () => {
    const page = await openPage();
    fake.script = [{ content: 'One.' }, { content: 'Two.' }];
    const command = page.ask('command.invoke', { line: '/slow one' });
    await vi.waitFor(() => expect(page.preparing()).toEqual({ busy: true, command: '/slow one' }), WAIT);
    // A page that missed frames starts over from the saved conversation, which has nothing of the command.
    expect(await page.reopened()).toMatchObject({ kind: 'status.changed', busy: true, command: '/slow one' });
    openGate();
    await command;
    await page.ended(1);
    // One that is ready at once starts its turn with nothing said before.
    const said = page.statuses().length;
    await page.ask('command.invoke', { line: '/plain' });
    await page.ended(2);
    expect(page.statuses().slice(said)).toEqual([]);
  });

  it('is no longer named once it was stopped', async () => {
    const page = await openPage();
    const command = page.ask('command.invoke', { line: '/slow one' });
    await vi.waitFor(() => expect(page.preparing()?.command).toBe('/slow one'), WAIT);
    await page.ask('turn.interrupt');
    expect((await command).ok).toBe(false);
    expect(page.preparing()).toEqual({ busy: false });
  });

  it.each([['/slow'], ['/tools:ask'], ['/plain'], ['/careful']])(
    'runs %s before a message the engine reads at the same moment',
    async (line) => {
      const page = await openPage();
      fake.script = [{ content: 'One.' }, { content: 'Two.' }];
      // A page that was offline sends what waited in one go: neither request waits for the other's reply.
      const command = page.ask('command.invoke', { line });
      const message = page.ask('turn.submit', { text: 'after', queue: true });
      expect((await message).ok).toBe(true);
      openGate();
      if (line === '/tools:ask') prompted.resolve('Asked.');
      expect(await command).toMatchObject({ ok: true, result: { ran: true, turn: true, turnId: 't1' } });
      await page.ended(2);
      expect(page.turns()).toEqual([line, 'after']);
    },
  );

  it('keeps its place in the queue too, also when the turn before it ends first', async () => {
    const page = await openPage();
    const reply = held();
    fake.script = [{ content: 'one two three', until: reply.until }, { content: 'Slow.' }, { content: 'After.' }];
    await page.say('first');
    const command = page.ask('command.invoke', { line: '/slow' });
    await vi.waitFor(() => expect(page.queue()).toEqual(['/slow']), WAIT);
    await page.say('after');
    expect(page.queue()).toEqual(['/slow', 'after']);
    reply.release();
    await page.ended(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(page.turns()).toEqual(['first']);
    expect(page.busy()).toBe(true);
    openGate();
    expect(await command).toMatchObject({ ok: true });
    await page.ended(3);
    expect(page.turns()).toEqual(['first', '/slow', 'after']);
  });

  it('stops with Stop, and does not hold up what is sent next', async () => {
    const page = await openPage();
    const command = page.ask('command.invoke', { line: '/slow' });
    await slowStarted();
    await page.say('waiting');
    // Its page is there, so the line comes with the reply to the command, and only there.
    const stopped = await page.ask('turn.interrupt');
    expect(stopped.ok && stopped.result).toEqual({ interrupted: true });
    // Its line goes back to the box it came from, with why; what waited is left for the owner, as after any Stop.
    expect(await command).toMatchObject({
      ok: false,
      error: { code: 'cancelled', message: 'You stopped /slow before its message was ready, so it was not sent.' },
    });
    expect(page.busy()).toBe(false);
    expect(page.queue()).toEqual(['waiting']);
    fake.script = [{ content: 'Yes.' }, { content: 'And you.' }];
    expect(await page.say('next')).toEqual({ turnId: 't1' });
    openGate();
    await page.ended(1);
    expect(page.turns()[0]).toBe('next');
    expect(JSON.stringify(fake.requests)).not.toContain('Slow');
  });

  describe('whose page was loaded again meanwhile', () => {
    const images = ['iVBORw0KGgo='];
    const message = 'You stopped /slow before its message was ready, so it was not sent.';

    it('goes back to the page that stops it, once, with its pictures and why', async () => {
      const page = await openPage();
      void page.ask('command.invoke', { line: '/slow one', images }).catch(() => {});
      await slowStarted();
      await page.reload();
      // A second press in the same moment finds it stopped already.
      const stops = [page.ask('turn.interrupt'), page.ask('turn.interrupt')];
      expect((await Promise.all(stops)).map((reply) => reply.ok && reply.result)).toEqual([
        { interrupted: true, unsent: { text: '/slow one', images, message, asked: expect.any(String) } },
        { interrupted: true },
      ]);
    });

    it('goes back also when it had waited in the queue', async () => {
      const page = await openPage();
      const reply = held();
      fake.script = [{ content: 'one two three', until: reply.until }];
      await page.say('first');
      void page.ask('command.invoke', { line: '/slow one' }).catch(() => {});
      await slowStarted();
      expect(page.queue()).toEqual(['/slow one']);
      await page.reload();
      reply.release();
      await vi.waitFor(() => expect(page.preparing()?.command).toBe('/slow one'), WAIT);
      expect(await page.ask('turn.interrupt')).toMatchObject({
        result: { interrupted: true, unsent: { text: '/slow one', message } },
      });
    });

    it('goes on waiting when it fails, with its pictures, and the conversation says why', async () => {
      const page = await openPage();
      void page.ask('command.invoke', { line: '/tools:ask', images }).catch(() => {});
      await vi.waitFor(() => expect(page.preparing()?.command).toBe('/tools:ask'), WAIT);
      await page.reload();
      prompted.reject(new Error('no such file'));
      await vi.waitFor(() => expect(page.preparing()).toEqual({ busy: false }), WAIT);
      expect(page.notices()).toEqual([
        expect.stringMatching(/^\/tools:ask was not sent and still waits\. .*no such file/),
      ]);
      expect(page.queue()).toEqual(['/tools:ask']);
      expect(await page.ask('queue.recall')).toMatchObject({ result: { text: '/tools:ask', images } });
    });
  });

  it('lets the next message go when it fails (an MCP prompt the server refuses)', async () => {
    const page = await openPage();
    const command = page.ask('command.invoke', { line: '/tools:ask' });
    await vi.waitFor(() => expect(prompted).toBeDefined(), WAIT);
    fake.script = [{ content: 'Yes.' }];
    expect(await page.say('after')).toEqual({ queued: true });
    prompted.reject(new Error('no such file'));
    expect(await command).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(page.notices()).toEqual([]);
    await page.ended(1);
    expect(page.turns()).toEqual(['after']);
    expect(page.queue()).toEqual([]);
  });

  it('comes back from the queue as it was typed, with its images, and then never runs', async () => {
    const page = await openPage();
    const reply = held();
    fake.script = [{ content: 'one two three', until: reply.until }];
    await page.say('first');
    const command = page.ask('command.invoke', { line: '/slow', images: ['aGVsbG8='] });
    await slowStarted();
    expect(await page.ask('queue.recall')).toMatchObject({ result: { text: '/slow', images: ['aGVsbG8='] } });
    expect(await command).toMatchObject({ ok: true, result: { ran: true, turn: true } });
    openGate();
    reply.release();
    await page.ended(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(page.turns()).toEqual(['first']);
    expect(page.queue()).toEqual([]);
    // Nothing holds the conversation for it.
    fake.script = [{ content: 'Yes.' }];
    expect(await page.say('next')).toEqual({ turnId: 't2' });
    await page.ended(2);
  });

  it('says so to a command that needs the conversation to itself', async () => {
    const page = await openPage();
    const command = page.ask('command.invoke', { line: '/slow' });
    await slowStarted();
    expect(await page.ask('command.invoke', { line: '/compact' })).toMatchObject({
      ok: false,
      error: {
        message: '/compact has to wait until quail has prepared a command. Wait for it to finish, or press Stop.',
      },
    });
    await page.ask('turn.interrupt');
    await command;
  });

  it('does not keep the conversation from closing, and waits in it unwritten', async () => {
    const page = await openPage();
    fake.script = [{ content: 'Hello.' }, { hang: true }];
    await page.say('first');
    await page.ended(1);
    await page.say('second');
    const command = page.ask('command.invoke', { line: '/slow' });
    await slowStarted();
    await page.say('after');
    expect(await page.ask('session.close')).toMatchObject({ ok: true });
    // It waits there, so its page is not given the line back.
    expect(await command).toMatchObject({ ok: true, result: { ran: true, turn: true } });
    const [saved] = store.listSessions('', 5).map((s) => savedQueue(store.loadSession(s.id)?.queued ?? null));
    expect(saved.map((input) => input.line ?? input.text)).toEqual(['/slow', 'after']);
    expect(saved[0].text).toBe('');
  });
});
