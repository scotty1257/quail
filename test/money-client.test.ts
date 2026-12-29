import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { type Input, queueToSave, savedQueue, sentBy } from '../src/engine/input';
import type { Frame } from '../src/engine/protocol/frames';
import { closeMoneyDb } from '../src/money/db';
import * as store from '../src/store/db';
import { FakeOllama, type Reply } from './fake-ollama';
import { NO_LOCAL_SERVER, realTempDir } from './helpers';
import { addAccount, addMove, stubDataFolder } from './money-fixture';

/** One engine that serves the desktop app and a browser: only what the app sends may read the money records. */

const ollama = new FakeOllama();
let platform: PropertyDescriptor | undefined;
let folder: string;
let hub: SessionHub;
let asked = 0;

beforeAll(() => ollama.start());
afterAll(() => ollama.close());
beforeEach(() => {
  ollama.reset();
  stubDataFolder('money-client');
  store.closeDb();
  closeMoneyDb();
  platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  addMove(addAccount(), '2026-11-03', -4250, 'Lidl', { category: 'Groceries' });
  folder = realTempDir('money-client');
  const models = { ...DEFAULTS.models, chat: 'small', heavy: '', fast: 'small', embed: '' };
  const config: Config = { ...structuredClone(DEFAULTS), host: ollama.host, local: NO_LOCAL_SERVER, models };
  const memory = { ...config.memory, capture: 'off' as const };
  hub = new SessionHub({ config: { ...config, memory, grounding: 'off', checkpoints: false }, roots: [folder] });
});
afterEach(async () => {
  await hub.closeAll();
  if (platform) Object.defineProperty(process, 'platform', platform);
  closeMoneyDb();
  store.closeDb();
  vi.unstubAllEnvs();
});

function client(operator: boolean) {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) }, { operator });
  async function result(method: string, params: object): Promise<Record<string, unknown>> {
    const requestId = `r${++asked}`;
    await conn.handle({ kind: 'request', requestId, method, params } as never);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply' || !reply.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
    return reply.result as Record<string, unknown>;
  }
  const ends = () => frames.filter((f) => f.kind === 'event' && f.controller?.kind === 'turn.ended').length;
  /** Sends something and waits for the turn it starts; returns what the tools answered in it. */
  async function answersTo(method: string, params: object): Promise<string[]> {
    const [from, before] = [frames.length, ends()];
    await result(method, params);
    await vi.waitFor(() => expect(ends()).toBeGreaterThan(before), { timeout: 8000 });
    return frames
      .slice(from)
      .flatMap((f) => (f.kind === 'event' && f.event?.type === 'tool_end' ? [f.event] : []))
      .map((e) => e.result.output);
  }
  return { result, answersTo };
}

const MONEY: Reply = {
  tool_calls: [
    { function: { name: 'money', arguments: { report: 'spending', from: '2026-11-01', to: '2026-11-30' } } },
  ],
};

describe('a conversation that the app and a browser both have open', () => {
  async function shared() {
    const [app, browser] = [client(true), client(false)];
    const { sessionId } = await app.result('session.open', { cwd: folder, mode: 'chat' });
    await browser.result('session.attach', { sessionId, afterSeq: 0 });
    return { app, browser, sessionId: sessionId as string };
  }
  const isHeld = (id: string) => store.loadSessionById(id)?.holdsMoney;

  it('reads the money for the app’s message, and not for the browser’s', async () => {
    const { app, browser, sessionId } = await shared();
    ollama.script = [MONEY, { content: 'ok' }];
    const [refused] = await browser.answersTo('turn.submit', { sessionId, text: 'food in November?' });
    expect(refused).toContain('on the Mac they are on');
    expect(refused).not.toContain('42.50');
    expect(isHeld(sessionId)).toBe(false);

    ollama.script = [MONEY, { content: 'ok' }];
    expect((await app.answersTo('turn.submit', { sessionId, text: 'food in November?' }))[0]).toContain('42.50');
    expect(isHeld(sessionId)).toBe(true);
  });

  it('goes by who sends /retry, not by whose message it sends again', async () => {
    const { app, browser, sessionId } = await shared();
    await app.answersTo('turn.submit', { sessionId, text: 'food in November?' });
    ollama.script = [MONEY, { content: 'ok' }];
    expect((await browser.answersTo('command.invoke', { sessionId, line: '/retry' }))[0]).not.toContain('42.50');
    ollama.script = [MONEY, { content: 'ok' }];
    expect((await app.answersTo('command.invoke', { sessionId, line: '/retry' }))[0]).toContain('42.50');
  });
});

describe('a message that waits', () => {
  const fromApp: Input = { text: 'food in November?', mentions: {}, atThisMac: true };

  it('stays one from this Mac when the app sends it on, and is none once a browser does', () => {
    expect(sentBy(fromApp, {}).atThisMac).toBe(true);
    expect(sentBy(fromApp, { mentionRoots: ['/p'] })).not.toHaveProperty('atThisMac');
    expect(sentBy({ text: 'x', atThisMac: true }, { mentionRoots: ['/p'] })).toEqual({ text: 'x' });
    expect(sentBy({ text: 'x' }, {})).toEqual({ text: 'x' });
  });

  it('is saved with that, and any other value in its row counts as none', () => {
    const read = (row: string | null) => savedQueue(row)[0];
    expect(read(queueToSave([fromApp])).atThisMac).toBe(true);
    for (const value of [false, 'yes', 1]) {
      const input = read(JSON.stringify([{ ...fromApp, atThisMac: value }]));
      expect(input.text).toBe(fromApp.text);
      expect(input.atThisMac).toBeUndefined();
    }
  });
});
