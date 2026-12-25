import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHost } from '../src/engine/host';
import { SessionHub } from '../src/engine/hub';
import { savedQueue } from '../src/engine/input';
import type { Frame } from '../src/engine/protocol/frames';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';
import { NO_LOCAL_SERVER } from './helpers';

/*
 * A command whose message is still being written when Quail's engine stops (#534): it waits in the saved conversation,
 * under its line and with its pictures, and one place alone has it: the conversation, or the page that sent it.
 * /slow waits until the test opens its gate.
 */

/** What the MCP server answers when /tools:ask asks for its prompt. */
let prompt: () => Promise<string> = () => new Promise(() => {});
vi.mock('../src/mcp', async (original) => ({
  ...(await original<typeof import('../src/mcp')>()),
  mcpPromptCommands: () => [
    { name: '/tools:ask', help: '', prompt: { name: 'ask' }, server: { name: 'tools', getPrompt: () => prompt() } },
  ],
}));

type EventFrame = Extract<Frame, { kind: 'event' }>;
type Reply = Extract<Frame, { kind: 'reply' }>;

const WAIT = { timeout: 8000, interval: 5 };
/** The first bytes of a PNG: quail sends no picture it can't tell the type of. */
const PICTURE = 'iVBORw0KGgo=';
/** The message /slow one writes: what its shell part printed goes in a code block. */
const WRITTEN = /Slow one\s+```\s+opened/;
const fake = new FakeOllama();
let hubs: SessionHub[] = [];
let data = '';
let root = '';
let folder = '';
let n = 0;

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), 'quail-kept-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('SHELL', '/bin/sh');
  store.closeDb();
  fake.reset();
  fake.capabilities = ['completion', 'tools', 'vision'];
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-kept-root-')));
  folder = join(root, 'home');
  mkdirSync(folder);
  mkdirSync(join(data, 'commands'));
  // It ends by itself after some seconds, so a run that is killed leaves no shell behind.
  const gate = 'i=0; while [ ! -e gate ] && [ $i -lt 1000 ]; do sleep 0.01; i=$((i+1)); done';
  writeFileSync(slowFile(), `Slow $ARGUMENTS !\`echo x >> started; ${gate}; echo opened\``);
});
afterEach(async () => {
  openGate();
  for (const hub of hubs) await hub.closeAll();
  hubs = [];
  store.closeDb();
  vi.unstubAllEnvs();
  for (const dir of [data, root]) rmSync(dir, { recursive: true, force: true });
});

const slowFile = () => join(data, 'commands', 'slow.md');
const gateFile = () => join(folder, 'gate');
const openGate = () => writeFileSync(gateFile(), '');
const shutGate = () => {
  for (const file of [gateFile(), join(folder, 'started')]) rmSync(file, { force: true });
};
/** How often /slow was started since the gate was shut. */
const slowStarts = () =>
  existsSync(join(folder, 'started')) ? readFileSync(join(folder, 'started'), 'utf8').length / 2 : 0;
const slowStarted = (times = 1) => vi.waitFor(() => expect(slowStarts()).toBe(times), WAIT);

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    local: NO_LOCAL_SERVER,
    grounding: 'off',
    checkpoints: false,
    models: { ...models, embed: '' },
    memory: { capture: 'off', remote: '' },
  };
}
function newHub(): SessionHub {
  const hub = new SessionHub({ config: testConfig(), roots: [root] });
  hubs.push(hub);
  return hub;
}

/** A page with the conversation `resume` open, or a new one. */
async function openPage(hub: SessionHub, resume?: string) {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  const replyTo = (requestId: string) =>
    frames.find((f): f is Reply => f.kind === 'reply' && f.requestId === requestId);
  /** Sends a request; `reply` is what came for it so far. */
  function send(method: string, params: Record<string, unknown>) {
    const requestId = `r${++n}`;
    void conn.handle({ kind: 'request', requestId, method, params } as never);
    return { requestId, reply: () => replyTo(requestId) };
  }
  const ask = (method: string, params: Record<string, unknown>): Promise<Reply> => {
    const { reply } = send(method, params);
    return vi.waitFor(() => reply() ?? Promise.reject(new Error(`no reply to ${method}`)), WAIT);
  };
  const result = async (method: string, params: Record<string, unknown>) => {
    const reply = await ask(method, params);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result as Record<string, unknown>;
  };
  const opened = await result('session.open', { cwd: folder, mode: 'chat', ...(resume ? { resume } : {}) });
  const sessionId = String(opened.sessionId);
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  const controllers = (kind: string) =>
    events().flatMap((f) => (f.controller?.kind === kind ? [f.controller as Record<string, unknown>] : []));
  const list = () => controllers('queue.updated').at(-1) ?? { items: [] };
  const queue = () => list().items as string[];
  const named = (text: string) => {
    const index = queue().indexOf(text);
    return { sessionId, index, text, id: (list().ids as string[])[index] };
  };
  return {
    sessionId,
    send: (method: string, params: Record<string, unknown> = {}) => send(method, { sessionId, ...params }),
    ask: (method: string, params: Record<string, unknown> = {}) => ask(method, { sessionId, ...params }),
    say: (text: string) => result('turn.submit', { sessionId, text, queue: true }),
    /** Send, Edit or Drop on the waiting message with these words. */
    press: (method: 'queue.send' | 'queue.recall', text: string) => ask(method, named(text)),
    queue,
    /** The waiting messages that go only when the owner sends them. */
    forOwner: () => ((list().forOwner ?? []) as number[]).map((i) => queue()[i]),
    turns: () => controllers('turn.started').map((c) => c.line ?? c.input),
    ended: (count: number) => vi.waitFor(() => expect(controllers('turn.ended')).toHaveLength(count), WAIT),
    notices: () => events().flatMap((f) => (f.event?.type === 'notice' ? [f.event.text] : [])),
    /** The command that the last status says is being prepared. */
    preparing: () => controllers('status.changed').at(-1)?.command,
    /** The commands that a Stop gave back. */
    handedBack: () => frames.flatMap((f) => (f.kind === 'reply' && f.ok && f.result.unsent ? [f.result.unsent] : [])),
    leave: () => conn.detach(),
  };
}
type Page = Awaited<ReturnType<typeof openPage>>;

/** A page whose conversation has one finished turn, “first”. */
async function chat(hub = newHub()): Promise<Page> {
  const page = await openPage(hub);
  fake.script = [{ content: 'Hello.' }];
  await page.say('first');
  await page.ended(1);
  return page;
}
/** /slow one with its picture, sent and being prepared. */
async function preparing(page: Page, line = '/slow one') {
  const command = page.send('command.invoke', { line, images: [PICTURE] });
  await slowStarted();
  return command;
}
/** The engine stops, and a new one opens the conversation. */
async function restarted(page: Page): Promise<Page> {
  for (const hub of hubs) await hub.closeAll();
  shutGate();
  return openPage(newHub(), page.sessionId);
}
const waitsInRow = (id: string) => savedQueue(store.loadSessionById(id)?.queued ?? null);
const lastRequest = () => fake.requests.at(-1)?.messages.at(-1);

describe('a command still being prepared when the engine stops', () => {
  it('waits in the reopened conversation when its page had gone, and does not run by itself', async () => {
    const page = await chat();
    await preparing(page);
    page.leave();
    const again = await restarted(page);
    await vi.waitFor(() => expect(again.queue()).toEqual(['/slow one']), WAIT);
    expect(again.forOwner()).toEqual(['/slow one']);
    expect(waitsInRow(page.sessionId)).toMatchObject([{ line: '/slow one', images: [PICTURE] }]);
    expect(fake.requests).toHaveLength(1);
    expect(slowStarts()).toBe(0);
  });

  it('keeps its place among the messages that waited with it', async () => {
    const page = await chat();
    fake.script = [{ hang: true }];
    await page.say('long one');
    await page.say('before');
    await preparing(page);
    await page.say('after');
    page.leave();
    const again = await restarted(page);
    await vi.waitFor(() => expect(again.queue()).toEqual(['before', '/slow one', 'after']), WAIT);
  });

  it('stands before the messages sent after it when it held the conversation', async () => {
    const page = await chat();
    await preparing(page);
    await page.say('after');
    page.leave();
    const again = await restarted(page);
    await vi.waitFor(() => expect(again.queue()).toEqual(['/slow one', 'after']), WAIT);
  });

  it('keeps a conversation that began with it, named after it', async () => {
    const page = await openPage(newHub());
    await preparing(page);
    page.leave();
    const again = await restarted(page);
    await vi.waitFor(() => expect(again.queue()).toEqual(['/slow one']), WAIT);
    expect(store.listSessions(undefined, 5).map((s) => s.title)).toEqual(['/slow one']);
  });

  it.each(['holding the conversation', 'behind a turn'])(
    'is saved already before that, for one that is killed (%s)',
    async (where) => {
      const page = await chat();
      if (where === 'behind a turn') {
        fake.script = [{ hang: true }];
        await page.say('long one');
      }
      await preparing(page);
      expect(waitsInRow(page.sessionId)).toMatchObject([{ line: '/slow one', images: [PICTURE] }]);
    },
  );

  it('is not given back to a page that is still there, and that hears so before the engine is gone', async () => {
    const page = await chat();
    const command = await preparing(page);
    for (const hub of hubs) await hub.closeAll();
    // Any refusal would put the line back in the page's box, beside the one that waits.
    expect(command.reply()).toMatchObject({ ok: true, result: { ran: true, turn: true } });
    expect(waitsInRow(page.sessionId)).toHaveLength(1);
  });

  it('has its reply sent before the host says it has closed: the process may exit right after', async () => {
    const page = await chat();
    for (const hub of hubs) await hub.closeAll();
    const replies: Reply[] = [];
    const host = new SessionHost({ config: testConfig(), send: (f) => f.kind === 'reply' && replies.push(f) });
    const ask = (requestId: string, method: string, params: Record<string, unknown>) =>
      host.handle({ kind: 'request', requestId, method, params } as never);
    await ask('open', 'session.open', { cwd: folder, mode: 'chat', resume: page.sessionId });
    void ask('slow', 'command.invoke', { sessionId: page.sessionId, line: '/slow one' });
    await slowStarted();
    await host.closeAll();
    expect(replies.at(-1)).toMatchObject({ requestId: 'slow', ok: true });
  });

  it('is given back when the conversation was deleted meanwhile, as nothing keeps it then', async () => {
    const page = await chat();
    const command = await preparing(page);
    store.deleteSessionsById([page.sessionId]);
    for (const hub of hubs) await hub.closeAll();
    expect(command.reply()).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(store.listSessions(undefined, 5)).toEqual([]);
  });

  it('waits also when its page closed the conversation', async () => {
    const page = await chat();
    const command = await preparing(page);
    expect(await page.ask('session.close')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(command.reply()).toMatchObject({ ok: true }), WAIT);
    expect(waitsInRow(page.sessionId)).toMatchObject([{ line: '/slow one' }]);
  });
});

describe('a command that ended before the engine stopped', () => {
  it('leaves nothing behind when it ran', async () => {
    const page = await chat();
    const command = await preparing(page);
    fake.script = [{ content: 'Done.' }];
    openGate();
    await page.ended(2);
    expect(command.reply()).toMatchObject({ ok: true, result: { turnId: 't2' } });
    expect(waitsInRow(page.sessionId)).toEqual([]);
  });

  it('leaves nothing behind when Stop gave it back to its page', async () => {
    const page = await chat();
    const command = await preparing(page);
    await page.ask('turn.interrupt');
    await vi.waitFor(() => expect(command.reply()).toMatchObject({ ok: false, error: { code: 'cancelled' } }), WAIT);
    expect(waitsInRow(page.sessionId)).toEqual([]);
  });
});

describe('a command that came back unwritten', () => {
  async function back(...alsoWaiting: string[]): Promise<Page> {
    const page = await chat();
    await preparing(page);
    for (const text of alsoWaiting) await page.say(text);
    page.leave();
    const again = await restarted(page);
    await vi.waitFor(() => expect(again.queue()).toEqual(['/slow one', ...alsoWaiting]), WAIT);
    return again;
  }

  it('is prepared when it is sent, and then runs with its picture', async () => {
    const page = await back();
    fake.script = [{ content: 'Done.' }];
    const sent = page.press('queue.send', '/slow one');
    await slowStarted();
    expect(page.queue()).toEqual([]);
    expect(fake.requests).toHaveLength(1);
    openGate();
    expect(await sent).toMatchObject({ ok: true, result: { turnId: 't1' } });
    await vi.waitFor(() => expect(lastRequest()?.content).toMatch(WRITTEN), WAIT);
    expect(lastRequest()?.images).toEqual([PICTURE]);
    expect(page.turns().at(-1)).toBe('/slow one');
    await vi.waitFor(() => expect(waitsInRow(page.sessionId)).toEqual([]), WAIT);
  });

  it('takes those that waited with it along, after it', async () => {
    const page = await back('after');
    const before = page.turns().length;
    fake.script = [{ content: 'Done.' }, { content: 'And that.' }];
    openGate();
    await page.press('queue.send', '/slow one');
    await vi.waitFor(() => expect(page.turns().slice(before)).toEqual(['/slow one', 'after']), WAIT);
  });

  it('is prepared too when one that waited with it was sent', async () => {
    const first = await chat();
    fake.script = [{ hang: true }];
    await first.say('long one');
    await first.say('before');
    await preparing(first);
    first.leave();
    const page = await restarted(first);
    await vi.waitFor(() => expect(page.queue()).toEqual(['before', '/slow one']), WAIT);
    const before = page.turns().length;
    fake.script = [{ content: 'Done.' }, { content: 'And that.' }];
    openGate();
    await page.press('queue.send', 'before');
    await vi.waitFor(() => expect(page.turns().slice(before)).toEqual(['before', '/slow one']), WAIT);
    await vi.waitFor(() => expect(lastRequest()?.content).toMatch(WRITTEN), WAIT);
  });

  it('waits for the owner again when its turn came by itself and it can no longer be prepared, and says why', async () => {
    const first = await chat();
    fake.script = [{ hang: true }];
    await first.say('long one');
    await first.say('before');
    await preparing(first);
    first.leave();
    const page = await restarted(first);
    await vi.waitFor(() => expect(page.queue()).toEqual(['before', '/slow one']), WAIT);
    rmSync(slowFile());
    fake.script = [{ content: 'Done.' }];
    await page.press('queue.send', 'before');
    await vi.waitFor(
      () =>
        expect(page.notices().at(-1)).toBe(
          '/slow one was not sent and still waits. Unknown command /slow. Type /help for the list.',
        ),
      WAIT,
    );
    expect(page.forOwner()).toEqual(['/slow one']);
    expect(waitsInRow(page.sessionId)).toMatchObject([{ line: '/slow one' }]);
  });

  const [typed, shown] = ['/slow a\u202Eb\nc', '/slow a\\u202eb\\nc'];
  it('is named on one line, as it was typed, while it is prepared', async () => {
    const page = await chat();
    fake.script = [{ hang: true }];
    await page.say('long one');
    await preparing(page, typed);
    await page.ask('turn.interrupt');
    await page.ended(2);
    expect(await page.press('queue.send', typed)).toMatchObject({
      error: { message: `${shown} is still being prepared. Send it again in a moment.` },
    });
  });

  it('is named so when it can no longer be prepared, too', async () => {
    const first = await chat();
    fake.script = [{ hang: true }];
    await first.say('long one');
    await first.say('before');
    await preparing(first, typed);
    first.leave();
    const page = await restarted(first);
    await vi.waitFor(() => expect(page.queue()).toEqual(['before', typed]), WAIT);
    rmSync(slowFile());
    fake.script = [{ content: 'Done.' }];
    await page.press('queue.send', 'before');
    await vi.waitFor(() => expect(page.notices().at(-1)).toContain(`${shown} was not sent and still waits.`), WAIT);
  });

  it('is asked for again when it is an MCP prompt', async () => {
    const first = await chat();
    first.send('command.invoke', { line: '/tools:ask', images: [PICTURE] });
    await vi.waitFor(() => expect(waitsInRow(first.sessionId)).toHaveLength(1), WAIT);
    first.leave();
    const page = await restarted(first);
    await vi.waitFor(() => expect(page.queue()).toEqual(['/tools:ask']), WAIT);
    prompt = async () => 'Ask me anything.';
    fake.script = [{ content: 'Done.' }];
    expect(await page.press('queue.send', '/tools:ask')).toMatchObject({ ok: true, result: { turnId: 't1' } });
    await vi.waitFor(() => expect(lastRequest()?.content).toContain('Ask me anything.'), WAIT);
    expect(lastRequest()?.images).toEqual([PICTURE]);
  });

  it('comes back to the box as it was typed, with its picture', async () => {
    const page = await back();
    expect(await page.press('queue.recall', '/slow one')).toMatchObject({
      result: { text: '/slow one', images: [PICTURE] },
    });
    expect(page.queue()).toEqual([]);
    expect(waitsInRow(page.sessionId)).toEqual([]);
  });

  it('goes on waiting, in its place, when it can no longer be prepared, and says why', async () => {
    const page = await back('after');
    rmSync(slowFile());
    const reply = await page.press('queue.send', '/slow one');
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(!reply.ok && reply.error.message).toContain('/slow');
    expect(page.queue()).toEqual(['/slow one', 'after']);
    expect(page.forOwner()).toEqual(['/slow one', 'after']);
    expect(waitsInRow(page.sessionId)).toHaveLength(2);
    expect(fake.requests).toHaveLength(1);
  });

  it('goes on waiting, in its place, when Stop ends its preparation', async () => {
    const page = await back('after');
    const sent = page.press('queue.send', '/slow one');
    await slowStarted();
    await vi.waitFor(() => expect(page.preparing()).toBe('/slow one'), WAIT);
    // It is in one place: it waits, and isn't handed back as well.
    expect(await page.ask('turn.interrupt')).toMatchObject({ ok: true, result: { interrupted: true } });
    expect(page.handedBack()).toEqual([]);
    expect(await sent).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(page.queue()).toEqual(['/slow one', 'after']);
    expect(page.forOwner()).toEqual(['/slow one', 'after']);
    expect(waitsInRow(page.sessionId)).toHaveLength(2);
    expect(fake.requests).toHaveLength(1);
  });

  it('waits again when the engine stops once more while it is prepared', async () => {
    const page = await back('after');
    page.press('queue.send', '/slow one').catch(() => {});
    await slowStarted();
    page.leave();
    const again = await restarted(page);
    await vi.waitFor(() => expect(again.queue()).toEqual(['/slow one', 'after']), WAIT);
  });
});

describe('a command being prepared, with two engines on the conversation', () => {
  async function both() {
    const page = await chat();
    const command = await preparing(page);
    const other = await openPage(newHub(), page.sessionId);
    await vi.waitFor(() => expect(other.queue()).toEqual(['/slow one']), WAIT);
    return { page, command, other };
  }
  const slowRuns = () => fake.requests.filter((r) => WRITTEN.test(r.messages.at(-1)?.content ?? '')).length;

  it('is handed back by a Stop only while the other one has not taken it', async () => {
    const { page, other } = await both();
    page.leave();
    const reloaded = await openPage(hubs[0], page.sessionId);
    expect(await other.press('queue.recall', '/slow one')).toMatchObject({ result: { text: '/slow one' } });
    expect(await reloaded.ask('turn.interrupt')).toMatchObject({ ok: true });
    expect(reloaded.handedBack()).toEqual([]);
  });

  it('is not called unsent by a Stop, to the page that sent it, when the other one had taken it', async () => {
    const { page, command, other } = await both();
    page.leave();
    const reloaded = await openPage(hubs[0], page.sessionId);
    await other.press('queue.recall', '/slow one');
    await reloaded.ask('turn.interrupt');
    expect(await reloaded.ask('request.outcome', { asked: command.requestId })).toMatchObject({
      result: { reply: { ok: true, result: { ran: true, turn: true } } },
    });
  });

  it('is not in the queue any more once a Stop handed it back', async () => {
    const { page, other } = await both();
    page.leave();
    const reloaded = await openPage(hubs[0], page.sessionId);
    await reloaded.ask('turn.interrupt');
    expect(reloaded.handedBack()).toMatchObject([{ text: '/slow one', images: [PICTURE] }]);
    expect(waitsInRow(page.sessionId)).toEqual([]);
    await vi.waitFor(async () => {
      expect(await other.press('queue.send', '/slow one').catch(() => undefined)).toMatchObject({
        result: { turnId: null },
      });
    }, WAIT);
  });

  it('runs once when the other one sends it too', async () => {
    const { page, command, other } = await both();
    fake.script = [{ content: 'Done.' }, { content: 'Twice.' }];
    const sent = other.press('queue.send', '/slow one');
    await slowStarted(2);
    openGate();
    expect(await sent).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(command.reply()).toMatchObject({ ok: true }), WAIT);
    await vi.waitFor(() => expect(slowRuns()).toBe(1), WAIT);
    await new Promise((r) => setTimeout(r, 50));
    expect(slowRuns()).toBe(1);
    expect(waitsInRow(page.sessionId)).toEqual([]);
  });

  it('does not run when the other one dropped it', async () => {
    const { page, command, other } = await both();
    await other.press('queue.recall', '/slow one');
    openGate();
    await vi.waitFor(() => expect(command.reply()).toMatchObject({ ok: true }), WAIT);
    expect(page.turns()).toEqual(['first']);
    expect(slowRuns()).toBe(0);
    // Nothing holds the conversation for it.
    fake.script = [{ content: 'Yes.' }];
    expect(await page.say('next')).toEqual({ turnId: 't2' });
  });

  it('leaves what waits behind it to the owner after Stop, also when the other one had dropped it', async () => {
    const { page, command, other } = await both();
    await page.say('after');
    await other.press('queue.recall', '/slow one');
    await page.ask('turn.interrupt');
    await vi.waitFor(() => expect(command.reply()).toMatchObject({ ok: true }), WAIT);
    await vi.waitFor(() => expect(page.forOwner()).toEqual(['after']), WAIT);
    expect(page.turns()).toEqual(['first']);
  });

  it('is not sent when the other one had taken it, also while the database is locked', async () => {
    const { page, command, other } = await both();
    expect(await other.press('queue.recall', '/slow one')).toMatchObject({ result: { text: '/slow one' } });
    store.getDb().exec('PRAGMA busy_timeout = 0');
    const writer = new DatabaseSync(join(data, 't.db'));
    writer.exec('BEGIN IMMEDIATE');
    openGate();
    await vi.waitFor(() => expect(command.reply()).toBeDefined(), { ...WAIT, timeout: 3000 });
    writer.exec('ROLLBACK');
    writer.close();
    expect(page.turns()).toEqual(['first']);
  });

  it('is not prepared again by the other one once its message is written', async () => {
    const page = await chat();
    fake.script = [{ hang: true }, { content: 'Done.' }];
    await page.say('long one');
    await preparing(page);
    const other = await openPage(newHub(), page.sessionId);
    await vi.waitFor(() => expect(other.queue()).toEqual(['/slow one']), WAIT);
    openGate();
    await vi.waitFor(() => expect(waitsInRow(page.sessionId)[0].text).toMatch(WRITTEN), WAIT);
    expect(await other.press('queue.send', '/slow one')).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(slowRuns()).toBe(1), WAIT);
    expect(slowStarts()).toBe(1);
  });

  it('is no longer waited for once this one hears that the other one took it', async () => {
    const { page, command, other } = await both();
    await other.press('queue.recall', '/slow one');
    fake.script = [{ content: 'Yes.' }];
    // The gate stays shut: only letting go of the command lets this message run.
    expect(await page.say('next')).toEqual({ queued: true });
    await page.ended(2);
    expect(page.turns().at(-1)).toBe('next');
    expect(command.reply()).toMatchObject({ ok: true });
  });
});

describe('a message that an engine was sending when it was killed', () => {
  it('is handed back by a delete in a window that was open all along', async () => {
    const page = await chat();
    const about = store.aboutColumns({ mode: 'chat', model: 'small', title: 'trip', egress: '' });
    const words = { messages: [{ role: 'user', content: 'trip' }] };
    const { id, uid } = store.saveNewConversation({ id: 'trip', cwd: folder }, about, words);
    store.noteSending({ uid, id: 'a' }, '{"id":"a","text":"and the hotel"}');
    const ended = spawnSync('true').pid;
    store.getDb().prepare("UPDATE sending_messages SET sender = 'killed', pid = ?").run(ended);
    const waited = [{ sessionId: id, items: ['and the hotel'] }];
    expect(await page.ask('sessions.delete', { sessionIds: [id] })).toMatchObject({ result: { waited } });
  });
});

/*
 * A page that loses its connection before the reply asks what became of its request (request.outcome). After a restart
 * the engine that would have known is gone, and what waits has to say it.
 */
describe('the request that a waiting message came with', () => {
  /** The conversation open in an engine of its own; `waitsFor` is what it knows of a request by its page's id. */
  async function engineOn(sessionId: string): Promise<SessionHost> {
    const host = new SessionHost({ config: testConfig(), send: () => {}, clientsId: (id) => id });
    const params = { cwd: folder, mode: 'chat', resume: sessionId };
    await host.handle({ kind: 'request', requestId: 'open', method: 'session.open', params } as never);
    return host;
  }
  /** A page with a turn running, and the ids of its requests for what waits behind it. */
  async function behindATurn(...lines: string[]) {
    const page = await chat();
    fake.script = [{ hang: true }];
    await page.say('long one');
    const requests: string[] = [];
    for (const line of lines) {
      const typed = { text: line, queue: true };
      const { requestId, reply } = line.startsWith('/')
        ? page.send('command.invoke', { line })
        : page.send('turn.submit', typed);
      requests.push(requestId);
      await vi.waitFor(() => expect(page.queue()).toContain(line), WAIT);
      if (line !== '/slow one') await vi.waitFor(() => expect(reply()?.ok).toBe(true), WAIT);
    }
    page.leave();
    for (const hub of hubs) await hub.closeAll();
    return { sessionId: page.sessionId, requests };
  }

  it('is answered after a restart in the shape its page expects', async () => {
    writeFileSync(join(data, 'commands', 'quick.md'), 'Quick $ARGUMENTS');
    const { sessionId, requests } = await behindATurn('and the hotel', '/quick one', '/slow one');
    const host = await engineOn(sessionId);
    expect(requests.map((id) => host.waitsFor(id))).toEqual([
      { queued: true },
      { ran: true, turn: true },
      { ran: true, turn: true },
    ]);
    expect(host.waitsFor('never made')).toBeUndefined();
    await host.closeAll();
  });

  it('is known while the command is written again', async () => {
    const { sessionId, requests } = await behindATurn('/slow one');
    shutGate();
    const host = await engineOn(sessionId);
    const params = { sessionId, index: 0, text: '/slow one' };
    void host.handle({ kind: 'request', requestId: 'send', method: 'queue.send', params } as never);
    await slowStarted();
    expect(host.waitsFor(requests[0])).toEqual({ ran: true, turn: true });
    openGate();
    await host.closeAll();
  });

  it('is unknown once the message waits no more', async () => {
    const { sessionId, requests } = await behindATurn('and the hotel');
    const host = await engineOn(sessionId);
    store.changeQueue(store.loadSessionById(sessionId)?.uid ?? '', () => null);
    expect(host.waitsFor(requests[0])).toBeUndefined();
    await host.closeAll();
  });

  it('does not name the message: two pages that number their requests from one use the same id', async () => {
    const hub = newHub();
    const { sessionId, say } = await chat(hub);
    fake.script = [{ hang: true }];
    await say('long one');
    const other = await openPage(hub, sessionId);
    n = 500;
    await say('and the hotel');
    n = 500;
    await other.say('and the train');
    expect(waitsInRow(sessionId).map(({ asked }) => asked)).toEqual(['r501', 'r501']);
    await hub.closeAll();
    fake.requests = [];
    fake.script = [{ content: 'Booked.' }, { content: 'That too.' }];
    const page = await openPage(newHub(), sessionId);
    await vi.waitFor(() => expect(page.queue()).toHaveLength(2), WAIT);
    // The one behind it follows, as it was held back with it.
    await page.press('queue.send', 'and the hotel');
    await vi.waitFor(() => expect(fake.requests).toHaveLength(2), WAIT);
    const sent = fake.requests.map(({ messages }) => messages.at(-1)?.content);
    expect(sent).toEqual([expect.stringContaining('and the hotel'), expect.stringContaining('and the train')]);
  });
});
