import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, PromptHook, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { FollowupQueue, unsentNote } from '../src/interaction/followups';
import { createSession } from '../src/modes';
import { getDb, listSessions, loadSession } from '../src/store/db';
import { FakeOllama } from './fake-ollama';
import { fullscreenApp, until } from './fullscreen-app';
import { realTempDir } from './helpers';

/*
 * Stop while a UserPromptSubmit hook still runs on a message (#542). The hook could have refused it, so no model may
 * read it, then or later, until a hook has let it through.
 */

const fake = new FakeOllama();
const SECRET = 'Call Fake Customer about the invoice';
const NEXT = 'what is 2 + 2?';
const PICTURE = 'iVBORw0KGgo=';
const NOT_SENT = 'This message was not sent: you stopped it before the UserPromptSubmit hook had let it through.';
let control = '';

/** A hook that writes down each message it is asked about, and answers only once the test has written `go`: with a no when there is a `no`. */
const heldHook = (onStop = '') =>
  `${onStop}cat >> '${control}/asked'; echo >> '${control}/asked'; while [ ! -f '${control}/go' ]; do sleep 0.02; done; [ ! -f '${control}/no' ] || exit 2`;
const asked = () =>
  existsSync(join(control, 'asked'))
    ? readFileSync(join(control, 'asked'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).prompt as string)
    : [];
const letThrough = () => writeFileSync(join(control, 'go'), '');
const sentToModels = () => JSON.stringify(fake.requests);

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  const data = realTempDir('hook-stop-data');
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  control = realTempDir('hook-stop-control');
  fake.reset();
  fake.capabilities = ['completion', 'tools', 'vision'];
  fake.responder = (req) => (req.format ? { content: '{"search":false}' } : { content: 'Four.' });
});
afterEach(() => vi.unstubAllEnvs());

const config = (command = heldHook()): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  local: { ...DEFAULTS.local, start: false },
  grounding: 'off',
  checkpoints: false,
  hooks: [{ event: 'UserPromptSubmit', command }],
  memory: { capture: 'off', remote: '' },
  models: { ...DEFAULTS.models, chat: 'small', ask: 'small', fast: 'small', heavy: 'small', embed: '' },
});

const conversation = (over: Partial<Config> = {}, command?: string) =>
  createSession({
    config: { ...config(command), ...over },
    mode: 'chat',
    cwd: realTempDir('hook-stop'),
    model: 'small',
  });

/** Sends `text`, and presses Stop once `there`. */
async function send(s: Session, text: string, there?: () => boolean, hooked?: PromptHook): Promise<string[]> {
  const stop = new AbortController();
  const events: AgentEvent[] = [];
  const turn = (async () => {
    const opts = { signal: stop.signal, approve: async () => 'yes' as const, ownWords: text, hooked };
    for await (const ev of s.run(text, opts)) events.push(ev);
  })().catch((e: Error) => {
    if (e.name !== 'AbortError') throw e;
  });
  if (there) {
    await vi.waitFor(() => expect(there()).toBe(true), 5000);
    stop.abort();
  }
  await turn;
  return events.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
}

const hookRuns = () => asked().length > 0;

describe('Stop while a UserPromptSubmit hook runs', () => {
  it.each([
    ['', 'is ended by the stop'],
    ['trap "exit 0" TERM; ', 'ends well when it is stopped'],
  ])('keeps the message from the model, also with the next one (a hook that %s%s)', async (onStop) => {
    const s = conversation({}, heldHook(onStop));
    expect(await send(s, SECRET, hookRuns)).toEqual([NOT_SENT]);
    expect(s.unsent).toBe(true);
    expect(s.conversation.view.messages).toEqual([]);
    expect(loadSession(s.id)).toBeUndefined();

    letThrough();
    expect(await send(s, NEXT)).toEqual([]);
    expect(s.unsent).toBe(false);
    expect(asked()).toEqual([SECRET, NEXT]);
    expect(sentToModels()).toContain(NEXT);
    expect(sentToModels()).not.toContain(SECRET);
  });

  it('is so for a turn that was stopped before the hook began', async () => {
    const s = conversation();
    expect(await send(s, SECRET, () => true)).toEqual([NOT_SENT]);
    expect(s.conversation.view.messages).toEqual([]);
  });

  it('asks the hook before the model that plans the web search', async () => {
    const s = conversation({ grounding: 'always' });
    await send(s, SECRET, hookRuns);
    expect(fake.requests).toEqual([]);
    letThrough();
    await send(s, NEXT);
    expect(fake.requests.map((r) => !!r.format)).toEqual([true, false]);
  });

  it('does not save the message when quail is ended meanwhile', async () => {
    const s = conversation();
    const turn = send(s, SECRET, () => existsSync(join(control, 'stop')));
    await vi.waitFor(() => expect(hookRuns()).toBe(true), 5000);
    s.saveAtExit();
    expect(loadSession(s.id)).toBeUndefined();
    writeFileSync(join(control, 'stop'), '');
    await turn;
  });

  it('keeps a message whose hook had let it through ahead of the turn, as Retry has it', async () => {
    letThrough();
    const s = conversation();
    const hooked = await s.promptHook(SECRET);
    await send(s, SECRET, () => true, hooked);
    expect(s.unsent).toBe(false);
    expect(s.conversation.view.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('sends a message whose hook crashed, with a warning, as before', async () => {
    const s = conversation({}, 'echo broken >&2; exit 1');
    expect(await send(s, NEXT)).toEqual([expect.stringContaining('exited 1: broken')]);
    expect(sentToModels()).toContain(NEXT);
  });
});

describe('Stop while a UserPromptSubmit hook runs, in quail web and the app', () => {
  const hubs: SessionHub[] = [];
  let root = '';
  let n = 0;
  beforeEach(() => {
    root = realTempDir('hook-stop-root');
  });
  afterEach(async () => {
    for (const hub of hubs.splice(0)) await hub.closeAll();
  });
  function engine(hook?: string) {
    const hub = new SessionHub({ config: config(hook), roots: [root] });
    hubs.push(hub);
    const frames: Frame[] = [];
    const conn = hub.attach({ send: (f) => frames.push(f) });
    const ask = async (method: string, params: Record<string, unknown>) => {
      const requestId = `r${++n}`;
      await conn.handle({ kind: 'request', requestId, method, params } as never);
      const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
      if (reply?.kind !== 'reply' || !reply.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
      return reply.result as Record<string, unknown>;
    };
    const told = <K extends string>(kind: K) =>
      frames.flatMap((f) => (f.kind === 'event' && f.controller?.kind === kind ? [f.controller] : []));
    const queue = () => told('queue.updated').at(-1);
    const ended = () => told('turn.ended');
    return { hub, ask, told, queue, ended };
  }
  /** A new conversation whose first message, with a picture, was stopped while the hook ran. */
  async function stopped() {
    const a = engine();
    const { sessionId } = await a.ask('session.open', { cwd: root, mode: 'chat' });
    await a.ask('turn.submit', { sessionId, text: SECRET, images: [PICTURE] });
    await vi.waitFor(() => expect(asked()).toEqual([SECRET]), 5000);
    await a.ask('turn.interrupt', { sessionId });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(1), 5000);
    return { ...a, sessionId: sessionId as string };
  }
  const WAITS = { items: [SECRET], forOwner: [0], images: [1] };

  it('lets the message wait for the owner, and sends the next one without it', async () => {
    const a = await stopped();
    expect(a.ended()[0]).toMatchObject({ outcome: 'interrupted' });
    expect(a.ended()[0]).not.toHaveProperty('turn');
    // The page takes it out of the conversation, so that it does not stand there as sent and in the queue as well.
    expect(a.ended()[0]).toHaveProperty('queued', true);
    expect(a.queue()).toMatchObject(WAITS);

    letThrough();
    await a.ask('turn.submit', { sessionId: a.sessionId, text: NEXT });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(2), 5000);
    expect(a.ended()[1]).toMatchObject({ outcome: 'done', turn: 1 });
    expect(a.ended()[1]).not.toHaveProperty('queued');
    expect(sentToModels()).not.toContain(SECRET);
    expect(a.queue()).toMatchObject(WAITS);
  });

  it('asks the hook again when the owner sends it, and sends it whole', async () => {
    const a = await stopped();
    letThrough();
    await a.ask('queue.send', { sessionId: a.sessionId, index: 0, text: SECRET });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(2), 5000);
    expect(a.ended()[1]).toMatchObject({ outcome: 'done', turn: 1 });
    expect(asked()).toEqual([SECRET, SECRET]);
    const sent = fake.requests.at(-1)?.messages.filter((m) => m.role === 'user');
    expect(sent).toEqual([expect.objectContaining({ images: [PICTURE] })]);
    expect(sent?.[0].content).toContain(SECRET);
    expect(a.queue()).toMatchObject({ items: [] });
  });

  it('still has it waiting when the conversation is opened again', async () => {
    const a = await stopped();
    await a.hub.closeAll();
    const b = engine();
    await b.ask('session.attach', { sessionId: a.sessionId });
    expect(b.queue()).toMatchObject(WAITS);
    expect(b.told('turn.started')).toEqual([]);
  });

  it('still has it waiting when the engine is killed, and never closes the conversation', async () => {
    const a = await stopped();
    const b = engine();
    await b.ask('session.attach', { sessionId: a.sessionId });
    expect(b.queue()).toMatchObject(WAITS);
    expect(b.told('turn.started')).toEqual([]);
  });

  it('is still saved after /clear, which leaves no empty conversation behind', async () => {
    const a = await stopped();
    const { sessionId } = a;
    const before = listSessions(undefined, 100).length;
    await a.ask('command.invoke', { sessionId, line: '/clear' });
    expect(listSessions(undefined, 100)).toHaveLength(before);
    const b = engine(); // the first one was killed
    await b.ask('session.attach', { sessionId });
    expect(b.queue()).toMatchObject(WAITS);
  });

  it('goes along after /clear once something is said, and leaves no empty conversation behind then either', async () => {
    const a = await stopped();
    const { sessionId } = a;
    const before = listSessions(undefined, 100).length;
    await a.ask('command.invoke', { sessionId, line: '/clear' });
    letThrough();
    await a.ask('turn.submit', { sessionId, text: NEXT });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(2), 5000);
    expect(listSessions(undefined, 100)).toHaveLength(before);
    expect(loadSession(sessionId)?.title).toBe(NEXT);
    expect(a.queue()).toMatchObject(WAITS);
  });

  it('leaves no empty conversation behind when the owner takes it back', async () => {
    const a = await stopped();
    const { sessionId } = a;
    expect(loadSession(sessionId)).toBeDefined();
    expect(await a.ask('queue.recall', { sessionId, index: 0, text: SECRET })).toMatchObject({ text: SECRET });
    expect(loadSession(sessionId)).toBeUndefined();
  });

  it('is still saved after /clear of a conversation that had answers, with that one until something is said here', async () => {
    letThrough();
    const a = engine();
    const { sessionId } = await a.ask('session.open', { cwd: root, mode: 'chat' });
    await a.ask('turn.submit', { sessionId, text: NEXT });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(1), 5000);
    unlinkSync(join(control, 'go'));
    await a.ask('turn.submit', { sessionId, text: SECRET, images: [PICTURE] });
    await vi.waitFor(() => expect(asked()).toEqual([NEXT, SECRET]), 5000);
    await a.ask('turn.interrupt', { sessionId });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(2), 5000);
    const before = listSessions(undefined, 100).length;
    await a.ask('command.invoke', { sessionId, line: '/clear' });
    expect(listSessions(undefined, 100)).toHaveLength(before);
    const b = engine(); // the first one was killed
    await b.ask('session.attach', { sessionId: listSessions(undefined, 100)[0].id });
    expect(b.queue()).toMatchObject(WAITS);
  });

  it('leaves no empty conversation behind when a hook blocks the first message', async () => {
    const a = await stopped();
    writeFileSync(join(control, 'no'), '');
    letThrough();
    await a.ask('queue.send', { sessionId: a.sessionId, index: 0, text: SECRET });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(2), 5000);
    expect(a.ended()[1]).not.toHaveProperty('queued');
    expect(loadSession(a.sessionId)).toBeUndefined();
    expect(a.queue()).toMatchObject({ items: [] });
  });

  it('waits once when it is stopped again after Send, under one name, also after a restart', async () => {
    const a = await stopped();
    await a.ask('queue.send', { sessionId: a.sessionId, index: 0, text: SECRET });
    await vi.waitFor(() => expect(asked()).toEqual([SECRET, SECRET]), 5000);
    await a.ask('turn.interrupt', { sessionId: a.sessionId });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(2), 5000);
    expect(a.ended()[1]).toHaveProperty('queued', true);
    expect(a.queue()).toMatchObject(WAITS);
    await a.hub.closeAll();
    const b = engine();
    await b.ask('session.attach', { sessionId: a.sessionId });
    expect(b.queue()).toMatchObject(WAITS);
  });

  it('does not come back after a restart when it is refused on a later Send', async () => {
    const a = await stopped();
    fake.capabilities = ['completion', 'tools']; // the model sees no pictures any more
    await a.ask('queue.send', { sessionId: a.sessionId, index: 0, text: SECRET });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(2), 5000);
    expect(asked()).toEqual([SECRET]);
    expect(getDb().prepare('SELECT id FROM sending_messages').all()).toEqual([]);
  });

  it('waits again when its hook refuses it only as quail quits, which nobody sees', async () => {
    const a = await stopped();
    await a.hub.closeAll();
    const b = engine(`trap 'exit 2' TERM; ${heldHook()}`);
    await b.ask('session.attach', { sessionId: a.sessionId });
    await b.ask('queue.send', { sessionId: a.sessionId, index: 0, text: SECRET });
    await vi.waitFor(() => expect(asked()).toEqual([SECRET, SECRET]), 5000);
    await b.hub.closeAll();
    const c = engine();
    await c.ask('session.attach', { sessionId: a.sessionId });
    expect(c.queue()).toMatchObject(WAITS);
  });

  it('has it waiting, too, when the engine stops while the hook runs', async () => {
    const a = engine();
    const { sessionId } = await a.ask('session.open', { cwd: root, mode: 'chat' });
    await a.ask('turn.submit', { sessionId, text: SECRET, images: [PICTURE] });
    await vi.waitFor(() => expect(asked()).toEqual([SECRET]), 5000);
    await a.hub.closeAll();
    const b = engine();
    await b.ask('session.attach', { sessionId });
    expect(b.queue()).toMatchObject(WAITS);
    expect(fake.requests).toEqual([]);
  });
});

describe('Esc while a UserPromptSubmit hook runs in the terminal', { timeout: 30_000 }, () => {
  const checking = async (typed: string, followups?: FollowupQueue) => {
    const a = await fullscreenApp(fake, { columns: 120, rows: 40, followups });
    a.session.settings.hooks.push({ event: 'UserPromptSubmit', command: heldHook() });
    await a.press(`${typed}\r`);
    await until(hookRuns, 'the hook');
    return a;
  };

  it('puts the message back in the box, from where it is checked again', async () => {
    const a = await checking(SECRET);
    try {
      await a.press('\x1b');
      await until(() => a.has(`› ${SECRET}`) && a.has(NOT_SENT), 'the message in the box');
      expect(a.session.conversation.view.messages).toEqual([]);
      letThrough();
      await a.press('\r');
      await until(() => a.has('Four.'), 'the answer');
      expect(asked()).toEqual([SECRET, SECRET]);
    } finally {
      a.stop();
    }
  });

  it('says on the way out that the message was not sent', async () => {
    const followups = new FollowupQueue();
    const a = await checking(SECRET, followups);
    await a.run('/exit');
    await a.exited;
    // What quail does next, on its way out (src/cli/interactive.tsx).
    expect(unsentNote(followups.waiting(a.session.unsent))).toBe(`not sent: ${SECRET}`);
    expect(a.session.conversation.view.messages).toEqual([]);
  });
});
