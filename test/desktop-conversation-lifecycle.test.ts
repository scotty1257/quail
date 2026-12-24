import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

type EventFrame = Extract<Frame, { kind: 'event' }>;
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
  const data = mkdtempSync(join(tmpdir(), 'quail-life-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-life-root-')));
  vi.stubEnv('QUAIL_PROJECTS_DIR', join(root, 'projects'));
  hub = new SessionHub({ config: testConfig(), roots: [root] });
});
afterEach(() => hub.closeAll());

function client() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  async function call(method: string, params: Record<string, unknown>) {
    const requestId = `r${++n}`;
    await conn.handle({ kind: 'request', requestId, method, params } as never);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply') throw new Error(`no reply for ${method}`);
    return reply;
  }
  async function result(method: string, params: Record<string, unknown>) {
    const reply = await call(method, params);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.code} ${reply.error.message}`);
    // biome-ignore lint/suspicious/noExplicitAny: a test reads whatever the method returns
    return reply.result as Record<string, any>;
  }
  return { frames, conn, events, call, result };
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
function project(parent = root) {
  const dir = join(parent, `p${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
const ofKind = (events: EventFrame[], kind: string) => events.filter((f) => f.controller?.kind === kind);

type Client = ReturnType<typeof client>;
async function say(c: Client, sessionId: string, text: string) {
  const before = ofKind(c.events(), 'turn.ended').length;
  await c.result('turn.submit', { sessionId, text });
  await waitFor(() => (ofKind(c.events(), 'turn.ended').length > before ? 1 : undefined), 'turn');
}

describe('renaming an open conversation', () => {
  it('keeps the new name after the next message, and tells the open page', async () => {
    fake.script = [{ content: 'Hello.' }, { content: 'Again.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: project(), mode: 'chat' })).sessionId;
    await say(a, sessionId, 'first words');
    await a.result('sessions.rename', { sessionId, title: 'My trip plan' });
    expect(ofKind(a.events(), 'status.changed').at(-1)?.controller).toMatchObject({ title: 'My trip plan' });
    await say(a, sessionId, 'second');
    expect((await a.result('sessions.list', {})).sessions[0].title).toBe('My trip plan');
  });

  it('trims a title and turns control characters into spaces', async () => {
    store.saveSession({ id: 's-t', mode: 'chat', model: 'm', title: 'Old', cwd: root }, []);
    const a = client();
    await a.result('sessions.rename', { sessionId: 's-t', title: '  Trip\nplan\u0007 ' });
    expect(store.loadSession('s-t')?.title).toBe('Trip plan');
    const empty = await a.call('sessions.rename', { sessionId: 's-t', title: ' \n ' });
    expect(empty.ok).toBe(false);
    await a.result('sessions.rename', { sessionId: 's-t', title: 'Plan\u202Egnp.txt\u200Bx' });
    expect(store.loadSession('s-t')?.title).toBe('Plan gnp.txt x');
    const invisible = await a.call('sessions.rename', { sessionId: 's-t', title: '\u200B\u202E\u00AD' });
    expect(invisible.ok).toBe(false);
  });

  it('keeps emoji made of several and Persian spelling in a new title', async () => {
    store.saveSession({ id: 's-j', mode: 'chat', model: 'm', title: 'Old', cwd: root }, []);
    const a = client();
    const england = '🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    for (const title of ['👩\u200D💻 setup', '👨\u200D👩\u200D👧 trip', 'می\u200Cخواهم', `${england} match`]) {
      await a.result('sessions.rename', { sessionId: 's-j', title });
      expect(store.loadSession('s-j')?.title).toBe(title);
    }
  });

  it('still renames a conversation that is not open', async () => {
    store.saveSession({ id: 's-old', mode: 'chat', model: 'm', title: 'Old', cwd: root }, []);
    const a = client();
    expect(await a.result('sessions.rename', { sessionId: 's-old', title: 'New' })).toEqual({ renamed: true });
    expect(store.loadSession('s-old')?.title).toBe('New');
  });
});

describe('deleting an open conversation', () => {
  it('closes an idle one whose pages have gone, and tells the other pages that still show it', async () => {
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: project(), mode: 'chat' })).sessionId;
    await say(a, sessionId, 'hi');
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    a.conn.detach();
    expect(await b.result('sessions.delete', { sessionIds: [sessionId] })).toEqual({ deleted: 1 });
    expect(ofKind(b.events(), 'session.closed')).toHaveLength(1);
    expect(store.hasSession(sessionId)).toBe(false);
    expect(hub.live()).toEqual([]);
  });

  it('refuses one with a turn running', async () => {
    fake.script = [{ hang: true }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: project(), mode: 'chat' })).sessionId;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    const reply = await a.call('sessions.delete', { sessionIds: [sessionId] });
    expect(reply.ok === false && reply.error.code).toBe('busy');
    expect(hub.live()).toHaveLength(1);
    await a.result('turn.interrupt', { sessionId });
  });

  it('refuses a turn from another page while it closes, and the deleted row stays deleted', async () => {
    fake.script = [{ content: 'Hello.' }, { content: 'Again.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: project(), mode: 'chat' })).sessionId;
    await say(a, sessionId, 'hi');
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    const deleting = a.call('sessions.delete', { sessionIds: [sessionId] });
    await new Promise((r) => setImmediate(r));
    const late = b.call('turn.submit', { sessionId, text: 'too late' });
    const reattach = b.call('session.attach', { sessionId, afterSeq: 0 });
    expect((await deleting).ok).toBe(true);
    const refused = await late;
    expect(refused.ok).toBe(false);
    expect((await reattach).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(store.hasSession(sessionId)).toBe(false);
    expect(hub.live()).toEqual([]);
  });

  it('removes a project whose only conversations are idle, but not one with a turn running', async () => {
    fake.script = [{ content: 'Hello.' }, { hang: true }];
    const projects = join(root, 'projects');
    const dir = project(projects);
    const name = dir.split('/').at(-1) as string;
    const a = client();
    const idle = (await a.result('session.open', { cwd: dir, mode: 'chat' })).sessionId;
    await say(a, idle, 'hi');
    expect(await a.result('projects.remove', { name })).toEqual({ removed: true });
    expect(hub.live()).toEqual([]);
    // Its page says what became of it, and how to go on.
    const back = await a.call('session.attach', { sessionId: idle, afterSeq: 0 });
    expect(back.ok === false && back.error).toEqual({
      code: 'unavailable',
      message: `This conversation works in the project ${name}, which was removed. Add the project again under the same name, then try again.`,
    });
    const said = await a.call('turn.submit', { sessionId: idle, text: 'hi' });
    expect(said.ok === false && said.error.message).toBe(
      'This conversation is not open in quail now. Open it again, then try again.',
    );

    const busyDir = project(projects);
    const busy = (await a.result('session.open', { cwd: busyDir, mode: 'chat' })).sessionId;
    await a.result('turn.submit', { sessionId: busy, text: 'hi' });
    const refused = await a.call('projects.remove', { name: busyDir.split('/').at(-1) });
    expect(refused.ok === false && refused.error.code).toBe('busy');
    await a.result('turn.interrupt', { sessionId: busy });
  });
});
