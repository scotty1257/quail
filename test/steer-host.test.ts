import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { STEER_CONTEXT, WORK_CUT_SHORT } from '../src/agent/steer';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { savedQueue } from '../src/engine/input';
import type { Frame } from '../src/engine/protocol/frames';
import { closeDb, loadSessionById } from '../src/store/db';
import { FakeOllama, type FakeRequest, held, type Reply } from './fake-ollama';
import { realTempDir } from './helpers';
import { isRunInSandbox } from './own-sandbox';

/*
 * Send now, on a message that waits while a turn runs, in quail web and the app: the turn ends at its next step and
 * the message starts one of its own.
 */
const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());

let hubs: SessionHub[] = [];
let root = '';
let requests = 0;
const going: ReturnType<typeof held>[] = [];
beforeEach(() => {
  const data = realTempDir('steer-host-data');
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  closeDb();
  fake.reset();
  root = realTempDir('steer-host-root');
});
afterEach(async () => {
  for (const { release } of going.splice(0)) release();
  for (const hub of hubs) await hub.closeAll();
  hubs = [];
  closeDb();
  vi.unstubAllEnvs();
});

const config = (over: Partial<Config> = {}): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  local: { ...DEFAULTS.local, start: false },
  grounding: 'off',
  checkpoints: false,
  memory: { capture: 'off', remote: '' },
  models: { ...DEFAULTS.models, code: 'small', fast: 'small', heavy: 'small', embed: '' },
  ...over,
});

type Controller = NonNullable<Extract<Frame, { kind: 'event' }>['controller']>;

/** A client of `hub`, or of an engine of its own, on one conversation. */
function client(hub: SessionHub) {
  const frames: Frame[] = [];
  const hears: ((c: Controller) => void)[] = [];
  const conn = hub.attach({
    send: (f) => {
      frames.push(f);
      if (f.kind === 'event' && f.controller) for (const hear of hears) hear(f.controller);
    },
  });
  let sessionId = '';
  const call = async (method: string, params: Record<string, unknown>) => {
    const requestId = `r${++requests}`;
    await conn.handle({ kind: 'request', requestId, method, params: { ...params } } as never);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply') throw new Error(`no reply to ${method}`);
    return reply;
  };
  const ask = async (method: string, params: Record<string, unknown> = {}) => {
    const reply = await call(method, { sessionId, ...params });
    if (!reply.ok) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result as Record<string, unknown>;
  };
  const told = <K extends Controller['kind']>(kind: K) =>
    frames.flatMap((f) =>
      f.kind === 'event' && f.controller?.kind === kind ? [f.controller as Extract<Controller, { kind: K }>] : [],
    );
  const queue = () => told('queue.updated').at(-1);
  return {
    told,
    queue,
    hears,
    ask,
    open: async (params: Record<string, unknown> = {}) => {
      const opened = await call('session.open', { cwd: root, mode: 'code', ...params });
      if (!opened.ok) throw new Error(opened.error.message);
      sessionId = (opened.result as { sessionId: string }).sessionId;
      return sessionId;
    },
    attach: (id: string) => {
      sessionId = id;
      return call('session.attach', { sessionId: id, afterSeq: 0 });
    },
    wait: (text: string) => ask('turn.submit', { text, queue: true }),
    /** Send now, or Send, on the waiting message with these words; the reply or the error's words. */
    press: async (text: string) => {
      const { items = [], ids } = queue() ?? {};
      const index = items.indexOf(text);
      const reply = await call('queue.send', { sessionId, index: Math.max(0, index), text, id: ids?.[index] });
      return reply.ok ? reply.result : reply.error.message;
    },
    started: () => told('turn.started').map((c) => c.input),
    ended: () => told('turn.ended'),
    checked: () =>
      frames.filter((f) => f.kind === 'event' && f.event?.type === 'tool_end' && f.event.name === 'check').length,
    notices: () => frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'notice' ? [f.event.text] : [])),
  };
}

function engine(over?: Partial<Config>): SessionHub {
  const hub = new SessionHub({ config: config(over), roots: [root] });
  hubs.push(hub);
  return hub;
}

const STEP: Reply = { tool_calls: [{ function: { name: 'list_files', arguments: {} } }] };
const lastWords = (r: FakeRequest | undefined) =>
  (r?.messages.findLast((m) => m.role === 'user')?.content ?? '').trim();
const asked = () => fake.requests.filter((r) => r.tools?.length);
/** What started each turn that the model was asked in, and whether it was told that this carries on the work before. */
const sent = () => [
  ...new Map(
    asked().map((r) => [lastWords(r).split('\n').at(-1), lastWords(r).includes(STEER_CONTEXT)] as const),
  ).entries(),
];

/** A client whose turn, "go", is in a step that ends when `release` is called. The turns after it answer at once. */
async function working(step = STEP, over?: Partial<Config>) {
  const c = client(engine(over));
  const sessionId = await c.open();
  if (over) await c.ask('session.setAuto', { auto: true });
  const answer = held();
  going.push(answer);
  fake.responder = (req) => {
    if (!req.tools?.length) return { content: 'Title' };
    if (lastWords(req).endsWith('go')) {
      return req.messages.some((m) => m.role === 'tool') ? { content: 'Went on.' } : { ...step, until: answer.until };
    }
    return { content: 'Answered.' };
  };
  await c.ask('turn.submit', { text: 'go' });
  await vi.waitFor(() => expect(asked()).toHaveLength(1), 5000);
  return { ...c, sessionId, release: answer.release };
}
const gate = () => join(root, 'go');
/** /look, whose shell part takes until the gate opens. */
function slowCommand(): void {
  const commands = join(process.env.QUAIL_CONFIG_DIR ?? '', 'commands');
  mkdirSync(commands, { recursive: true });
  writeFileSync(
    join(commands, 'look.md'),
    `!\`while [ ! -f '${gate()}' ]; do sleep 0.02; done; echo here\`\nLook at it.`,
  );
}

const all = (c: { ended: () => unknown[] }, turns: number) =>
  vi.waitFor(() => expect(c.ended()).toHaveLength(turns), 10_000);

describe('Send now, while a turn runs', { timeout: 30_000 }, () => {
  it('ends the turn at its next step, and starts the message, whatever its place; the rest keep theirs', async () => {
    const c = await working();
    for (const text of ['one', 'two', 'three']) await c.wait(text);
    expect(c.queue()).not.toHaveProperty('next');
    expect(await c.press('three')).toEqual({ turnId: null, next: true });
    expect(c.queue()).toMatchObject({ items: ['one', 'two', 'three'], next: 2 });
    expect(c.started()).toEqual(['go']);
    c.release();
    await all(c, 4);
    expect(c.started()).toEqual(['go', 'three', 'one', 'two']);
    expect(sent()).toEqual([
      ['go', false],
      ['three', true],
      ['one', false],
      ['two', false],
    ]);
    const [cut, ...others] = c.ended();
    expect(cut).toMatchObject({ outcome: 'done', turn: 1, goesOn: true });
    for (const ended of others) expect(ended).not.toHaveProperty('goesOn');
    expect(c.notices()).toEqual([]);
    expect(c.queue()).toEqual({ kind: 'queue.updated', items: [] });
    const kept = loadSessionById(c.sessionId);
    expect(kept?.queued).toBeNull();
    expect(kept?.messages.filter((m) => m.role === 'user')).toHaveLength(4);
  });

  it('sends it once when it is pressed twice, and from two windows', async () => {
    const c = await working();
    const other = client(hubs[0]);
    await other.attach(c.sessionId);
    await c.wait('one');
    for (const window of [c, c, other]) expect(await window.press('one')).toEqual({ turnId: null, next: true });
    expect(other.queue()).toMatchObject({ next: 0 });
    c.release();
    await all(c, 2);
    expect(await c.press('one')).toEqual({ turnId: null });
    expect(c.started()).toEqual(['go', 'one']);
    expect(sent()).toHaveLength(2);
  });

  it('sends the one pressed last', async () => {
    const c = await working();
    for (const text of ['one', 'two']) await c.wait(text);
    await c.press('one');
    await c.press('two');
    expect(c.queue()).toMatchObject({ next: 1 });
    c.release();
    await all(c, 3);
    expect(sent()).toEqual([
      ['go', false],
      ['two', true],
      ['one', false],
    ]);
  });

  it('goes on when another engine on the conversation sent it, or it was taken back', async () => {
    const c = await working();
    await c.wait('one');
    await c.press('one');
    const other = client(engine());
    await other.open({ resume: c.sessionId });
    expect(other.queue()).toMatchObject({ items: ['one'] });
    expect(await other.press('one')).toMatchObject({ turnId: expect.any(String) });
    await all(other, 1);
    c.release();
    await all(c, 1);
    expect(c.ended()[0]).not.toHaveProperty('goesOn');
    expect(c.queue()).toEqual({ kind: 'queue.updated', items: [] });
    expect(asked().filter((r) => lastWords(r).endsWith('one'))).toHaveLength(1);
    expect(sent()).not.toContainEqual(['one', true]);
  });

  it('is undone with the message that is taken back', async () => {
    const c = await working();
    for (const text of ['one', 'two']) await c.wait(text);
    await c.press('one');
    expect(await c.ask('queue.recall', { index: 0, text: 'one' })).toEqual({ text: 'one' });
    expect(c.queue()).not.toHaveProperty('next');
    c.release();
    await all(c, 2);
    expect(sent()).toEqual([
      ['go', false],
      ['two', false],
    ]);
  });

  it('is held back with the rest when the turn is stopped, and is an ordinary one from then on', async () => {
    const c = await working();
    for (const text of ['one', 'two']) await c.wait(text);
    await c.press('two');
    await c.ask('turn.interrupt');
    await all(c, 1);
    expect(c.ended()[0]).toMatchObject({ outcome: 'interrupted' });
    expect(c.ended()[0]).not.toHaveProperty('goesOn');
    expect(c.queue()).toMatchObject({ items: ['one', 'two'], forOwner: [0, 1] });
    expect(c.queue()).not.toHaveProperty('next');
    expect(await c.press('two')).toMatchObject({ turnId: 't2' });
    await all(c, 3);
    expect(sent()).toEqual([
      ['go', false],
      ['two', false],
      ['one', false],
    ]);
  });

  it('is stopped by a Stop that still names the turn which has just ended for it, and by no older one', async () => {
    const c = await working();
    for (const text of ['one', 'two']) await c.wait(text);
    // The turns of both messages stay at work until they are stopped.
    const never = held();
    going.push(never);
    const { responder } = fake;
    fake.responder = (req) =>
      req.tools?.length && !lastWords(req).endsWith('go') ? { ...STEP, until: never.until } : responder?.(req);
    await c.press('one');
    const stops: Promise<unknown>[] = [];
    c.hears.push((e) => {
      if (e.kind === 'turn.started' && e.input === 'one') stops.push(c.ask('turn.interrupt', { turnId: 't1' }));
    });
    c.release();
    await all(c, 2);
    expect(await Promise.all(stops)).toEqual([{ interrupted: true }]);
    expect(c.ended().map((e) => e.outcome)).toEqual(['done', 'interrupted']);
    // It names nothing once that turn has ended, nor when the one that runs carries on another.
    expect(await c.ask('turn.interrupt', { turnId: 't1' })).toEqual({ interrupted: false });
    await c.press('two');
    await vi.waitFor(() => expect(c.started().at(-1)).toBe('two'));
    for (const turnId of ['t1', 't2', null])
      expect(await c.ask('turn.interrupt', { turnId })).toEqual({ interrupted: false });
    expect(await c.ask('turn.interrupt', { turnId: 't3' })).toEqual({ interrupted: true });
  });

  it('is not stopped by a Stop for that turn which comes late, as from a page that was offline', async () => {
    const c = await working();
    await c.wait('one');
    going.push(held());
    const { responder } = fake;
    fake.responder = (req) =>
      req.tools?.length && lastWords(req).endsWith('one') ? { ...STEP, until: going[1].until } : responder?.(req);
    await c.press('one');
    c.release();
    await vi.waitFor(() => expect(c.started().at(-1)).toBe('one'));
    const now = vi.spyOn(Date, 'now');
    try {
      const began = performance.timeOrigin + performance.now();
      now.mockImplementation(() => began + 6000);
      expect(await c.ask('turn.interrupt', { turnId: 't1' })).toEqual({ interrupted: false });
      expect(await c.ask('turn.interrupt', { turnId: 't2' })).toEqual({ interrupted: true });
    } finally {
      now.mockRestore();
    }
    await all(c, 2);
  });

  it('can be one that an earlier Stop held back; those held back with it follow it', async () => {
    const c = await working();
    for (const text of ['one', 'two']) await c.wait(text);
    await c.ask('turn.interrupt');
    await all(c, 1);
    const again = held();
    going.push(again);
    fake.responder = (req) => {
      if (!req.tools?.length) return { content: 'Title' };
      return lastWords(req).endsWith('more') ? { ...STEP, until: again.until } : { content: 'Answered.' };
    };
    await c.ask('turn.submit', { text: 'more' });
    await c.press('two');
    expect(c.queue()).toMatchObject({ forOwner: [0, 1], next: 1 });
    again.release();
    await all(c, 4);
    expect(c.started()).toEqual(['go', 'more', 'two', 'one']);
  });

  it('goes first, as an ordinary one, when the turn ends before it comes to a step', async () => {
    const c = await working({ content: 'Nothing to do.' });
    for (const text of ['one', 'two']) await c.wait(text);
    await c.press('two');
    c.release();
    await all(c, 3);
    expect(sent()).toEqual([
      ['go', false],
      ['two', false],
      ['one', false],
    ]);
  });

  it('still waits in the conversation when that closes before the step', async () => {
    const c = await working();
    for (const text of ['one', 'two']) await c.wait(text);
    await c.press('two');
    await c.ask('session.close');
    expect(savedQueue(loadSessionById(c.sessionId)?.queued ?? null).map((m) => m.text)).toEqual(['one', 'two']);
    expect(asked()).toHaveLength(1);
  });

  it('is in one place when the conversation closes as the turn ends for it', async () => {
    const c = await working();
    await c.wait('one');
    await c.press('one');
    let closed: Promise<unknown> | undefined;
    c.hears.push((frame) => {
      if (frame.kind === 'turn.ended') closed ??= c.ask('session.close');
    });
    c.release();
    await vi.waitFor(() => expect(closed).toBeDefined(), 5000);
    await closed;
    const { queued = null, messages = [] } = loadSessionById(c.sessionId) ?? {};
    const waits = savedQueue(queued).length;
    const said = messages.filter((m) => m.role === 'user' && m.content.endsWith('one')).length;
    expect(waits + said).toBe(1);
  });

  it('is refused while the turn stops, and while only a command runs, as before', async () => {
    const c = await working();
    await c.wait('one');
    const stop = c.ask('turn.interrupt');
    expect(await c.press('one')).toBe('Quail is stopping. Send the message once it has stopped.');
    await stop;
    await all(c, 1);
    // A command that is being written holds the conversation, and there is no turn to go into.
    slowCommand();
    const written = c.ask('command.invoke', { line: '/look' });
    await vi.waitFor(() => expect(c.told('status.changed').at(-1)).toMatchObject({ busy: true }), 5000);
    expect(await c.press('one')).toBe('Quail is working. The message is sent when it is done.');
    expect(c.queue()).not.toHaveProperty('next');
    writeFileSync(gate(), '');
    await written;
  });

  it('is shown to a client that attaches later', async () => {
    const c = await working();
    await c.wait('one');
    await c.press('one');
    const later = client(hubs[0]);
    await later.attach(c.sessionId);
    expect(later.queue()).toMatchObject({ items: ['one'], next: 0 });
  });
});

describe('a message that was sent in, sent again', { timeout: 30_000 }, () => {
  it.skipIf(isRunInSandbox).each([
    ['retry', 'use tabs', undefined],
    ['edit', 'use spaces', 'use spaces'],
  ])('carries the work on as before, with its checks: %s', async (action, words, text) => {
    const checks = { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, verify: 'test -f a.txt' } as const;
    const step = { tool_calls: [{ function: { name: 'write_file', arguments: { path: 'a.txt', content: 'x' } } }] };
    const c = await working(step, { checkpoints: true, checks });
    await c.wait('use tabs');
    await c.press('use tabs');
    c.release();
    await all(c, 2);
    expect(c.checked()).toBe(1);
    // The transcript is drawn again after the cut, so the turns that ended before it are told a second time.
    const sentAgain = (requests: number) => vi.waitFor(() => expect(asked()).toHaveLength(requests), 10_000);
    await c.ask('session.revise', { action, turn: 2, ...(text ? { text } : {}) });
    await vi.waitFor(() => expect(c.checked()).toBe(2), 10_000);
    expect(c.started().at(-1)).toBe(words);
    expect(asked()).toHaveLength(3);
    expect(lastWords(asked().at(-1))).toContain(STEER_CONTEXT);
    // An ordinary message after it, sent again, is told nothing of the kind.
    await c.ask('turn.submit', { text: 'thanks', queue: true });
    await sentAgain(4);
    await vi.waitFor(() => c.ask('session.revise', { action: 'retry', turn: 3 }), 10_000);
    await sentAgain(5);
    expect(lastWords(asked().at(-1))).not.toContain(STEER_CONTEXT);
  });
});

describe('Send now while quail asks something', { timeout: 30_000 }, () => {
  const COMMAND: Reply = {
    tool_calls: [{ function: { name: 'run_command', arguments: { command: 'touch marker' } } }],
  };

  it.each([
    ['yes', true],
    ['no', false],
  ])('answers nothing and waits for the answer: %s', async (answer, goesIn) => {
    const c = await working(COMMAND);
    for (const text of ['one', 'two']) await c.wait(text);
    c.release();
    await vi.waitFor(() => expect(c.told('approval.requested')).toHaveLength(1), 5000);
    expect(await c.press('two')).toEqual({ turnId: null, next: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(c.told('approval.answered')).toEqual([]);
    expect(c.started()).toEqual(['go']);
    await c.ask('decision.answer', { decisionId: c.told('approval.requested')[0].decisionId, answer });
    await all(c, 3);
    // A no ends the turn, and what waits follows as ever: the one that was pressed first.
    expect(sent()).toEqual([
      ['go', false],
      ['two', goesIn],
      ['one', false],
    ]);
  });
});

describe('Send now into the turn of a command that names its model', { timeout: 30_000 }, () => {
  it('goes on with that model, and the conversation has its own back after it', async () => {
    const commands = join(process.env.QUAIL_CONFIG_DIR ?? '', 'commands');
    mkdirSync(commands, { recursive: true });
    writeFileSync(join(commands, 'fix.md'), '---\nmodel: other\n---\nFix it, go');
    const c = client(engine());
    await c.open();
    const answer = held();
    going.push(answer);
    fake.responder = (req) => {
      if (!req.tools?.length) return { content: 'Title' };
      return req.messages.some((m) => m.role === 'tool') ? { content: 'Fixed.' } : { ...STEP, until: answer.until };
    };
    await c.ask('command.invoke', { line: '/fix' });
    await vi.waitFor(() => expect(asked()).toHaveLength(1), 5000);
    for (const text of ['one', 'two']) await c.wait(text);
    await c.press('one');
    answer.release();
    await all(c, 3);
    expect(asked().map((r) => r.model)).toEqual(['other', 'other', 'small']);
  });
});

describe('Send now on what quail has to ready first', { timeout: 30_000 }, () => {
  it('sends a command whose text goes to the model, once that is written', async () => {
    slowCommand();
    const c = await working();
    await c.wait('one');
    const written = c.ask('command.invoke', { line: '/look' });
    await vi.waitFor(() => expect(c.queue()).toMatchObject({ items: ['one', '/look'] }), 5000);
    expect(await c.press('/look')).toEqual({ turnId: null, next: true });
    writeFileSync(gate(), '');
    await written;
    expect(c.queue()).toMatchObject({ next: 1 });
    c.release();
    await all(c, 3);
    expect(c.told('turn.started').map((t) => t.line ?? t.input)).toEqual(['go', '/look', 'one']);
    expect(sent()).toContainEqual(['Look at it.', true]);
  });

  it('lets the turn go on while the command is still being written, and sends it at a later step', async () => {
    slowCommand();
    const c = await working();
    const later = held();
    going.push(later);
    fake.responder = (req) => {
      if (!req.tools?.length) return { content: 'Title' };
      const steps = req.messages.filter((m) => m.role === 'tool').length;
      if (lastWords(req).endsWith('go') && steps < 3) return steps === 1 ? { ...STEP, until: later.until } : STEP;
      return { content: 'Answered.' };
    };
    const written = c.ask('command.invoke', { line: '/look' });
    await vi.waitFor(() => expect(c.queue()).toMatchObject({ items: ['/look'] }), 5000);
    await c.press('/look');
    c.release();
    await vi.waitFor(() => expect(asked()).toHaveLength(2), 5000);
    writeFileSync(gate(), '');
    await written;
    later.release();
    await all(c, 2);
    expect(asked()).toHaveLength(3);
    expect(sent()).toContainEqual(['Look at it.', true]);
  });

  it('can’t send a command that came back unwritten with its conversation, and says why', async () => {
    slowCommand();
    const c = await working();
    const written = c.ask('command.invoke', { line: '/look' }).catch(() => {});
    await vi.waitFor(() => expect(c.queue()).toMatchObject({ items: ['/look'] }), 5000);
    await c.ask('session.close');
    await written;
    const again = client(engine());
    await again.open({ resume: c.sessionId });
    const answer = held();
    going.push(answer);
    fake.responder = (req) => (req.tools?.length ? { ...STEP, until: answer.until } : { content: 'Title' });
    await again.ask('turn.submit', { text: 'more' });
    expect(await again.press('/look')).toBe(
      "/look has to be prepared first, so it can't go in now. Send it once quail is done.",
    );
    expect(again.queue()).not.toHaveProperty('next');
  });

  it('says so when an image in it can’t be seen by the model, and that the work stopped', async () => {
    fake.capabilities = ['completion', 'tools'];
    const c = await working();
    await c.ask('turn.submit', { text: 'like this', images: ['iVBORw0KGgo='], queue: true });
    await c.press('like this');
    c.release();
    await all(c, 2);
    expect(c.notices()).toHaveLength(1);
    expect(c.notices()[0]).toMatch(/image.*\. Quail stopped its work/i);
    expect(c.notices()[0].endsWith(WORK_CUT_SHORT)).toBe(true);
    // Nothing was stored, so a client knows that there is no answer to tell of.
    expect(c.ended()[1]).toMatchObject({ outcome: 'done' });
    expect(c.ended()[1]).not.toHaveProperty('turn');
    expect(asked()).toHaveLength(1);
  });
});
