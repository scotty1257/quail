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
  const data = mkdtempSync(join(tmpdir(), 'quail-hunt-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-hunt-root-')));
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
    return reply.result as Record<string, string>;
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
function project() {
  const dir = join(root, `p${++n}`);
  mkdirSync(dir);
  return dir;
}
const ofKind = (events: EventFrame[], kind: string) => events.filter((f) => f.controller?.kind === kind);

const effects = (events: EventFrame[]) =>
  ofKind(events, 'client.effect').map((f) => (f.controller as { effect: string }).effect);

describe('client effects', () => {
  it('/copy, /export, /settings and /exit reach the device that typed them, not every device watching', async () => {
    fake.script = [{ content: 'Hello.' }];
    const laptop = client();
    const sessionId = (await laptop.result('session.open', { cwd: project(), mode: 'chat' })).sessionId;
    await laptop.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => ofKind(laptop.events(), 'turn.ended')[0], 'turn');
    const phone = client();
    await phone.result('session.attach', { sessionId, afterSeq: 0 });
    for (const line of ['/copy', '/export', '/settings', '/exit'])
      await phone.result('command.invoke', { sessionId, line });
    expect(effects(laptop.events())).toEqual([]);
    expect(effects(phone.events())).toEqual(['copy', 'save', 'open', 'open']);
  });

  it('/copy says it copied only once the device says its clipboard took the text, and says it once', async () => {
    fake.script = [{ content: 'Hello.' }];
    const laptop = client();
    const sessionId = (await laptop.result('session.open', { cwd: project(), mode: 'chat' })).sessionId;
    await laptop.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => ofKind(laptop.events(), 'turn.ended')[0], 'turn');
    const phone = client();
    await phone.result('session.attach', { sessionId, afterSeq: 0 });
    const said = (c: typeof laptop) =>
      c
        .events()
        .flatMap((f) => (f.event?.type === 'notice' && f.event.text.startsWith('Copied') ? [f.event.text] : []));

    await phone.result('command.invoke', { sessionId, line: '/copy' });
    await phone.result('command.invoke', { sessionId, line: '/copy html' });
    expect(said(phone)).toEqual([]);
    const [answer, page] = ofKind(phone.events(), 'client.effect').map((f) => f.controller as { copyId: string });
    // The first one was refused, so the device says nothing of it. The second went through.
    expect(answer.copyId).not.toBe(page.copyId);
    expect(await phone.result('copy.done', { sessionId, copyId: page.copyId })).toEqual({ accepted: true });
    expect(said(phone)).toEqual([expect.stringMatching(/^Copied answer as HTML \([\d,]+ chars\)$/)]);
    const [copied] = phone.events().flatMap((f) => (f.event?.type === 'notice' ? [f.event] : []));
    expect(copied.tone).toBe('ok');
    expect(said(laptop)).toEqual(said(phone));
    expect(await phone.result('copy.done', { sessionId, copyId: page.copyId })).toEqual({ accepted: false });
    expect(said(phone)).toHaveLength(1);
  });

  it('a command typed on one device still shows its output to the others', async () => {
    const laptop = client();
    const sessionId = (await laptop.result('session.open', { cwd: project(), mode: 'chat' })).sessionId;
    const phone = client();
    await phone.result('session.attach', { sessionId, afterSeq: 0 });
    await phone.result('command.invoke', { sessionId, line: '/help' });
    expect(ofKind(laptop.events(), 'command.output').length).toBeGreaterThan(0);
  });

  it('/say, which the page answers itself, tells an older page where the switch is, and no other device', async () => {
    const laptop = client();
    const sessionId = (await laptop.result('session.open', { cwd: project(), mode: 'chat' })).sessionId;
    const phone = client();
    await phone.result('session.attach', { sessionId, afterSeq: 0 });
    const before = laptop.frames.length;
    for (const line of ['/say', '/say on', '/say stop']) {
      const reply = await phone.call('command.invoke', { sessionId, line });
      expect(reply).toMatchObject({
        ok: false,
        error: {
          code: 'unavailable',
          message: expect.stringContaining('"Read answers aloud on this device" in Settings ▸ Voice'),
        },
      });
    }
    expect(laptop.frames.slice(before)).toEqual([]);
    expect(phone.events().filter((f) => f.event?.type === 'notice')).toEqual([]);
    // /help lists it with what it does on a page.
    await phone.result('command.invoke', { sessionId, line: '/help' });
    const help = ofKind(phone.events(), 'command.output').map((f) => (f.controller as { markdown: string }).markdown);
    expect(help.join()).toMatch(/\/say.*on this device/);
    expect(help.join()).not.toContain('macOS say');
  });

  it('a reload, a reconnect or a second device is never told to carry out an old effect', async () => {
    fake.script = [{ content: 'Hello.' }];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: project(), mode: 'chat' })).sessionId;
    await a.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => ofKind(a.events(), 'turn.ended')[0], 'turn');
    await a.result('command.invoke', { sessionId, line: '/exit' });
    await a.result('command.invoke', { sessionId, line: '/copy' });
    expect(effects(a.events())).toEqual(['open', 'copy']);
    a.conn.detach();

    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    expect(effects(b.events())).toEqual([]);
    expect(ofKind(b.events(), 'turn.ended')).toHaveLength(1);
  });
});
