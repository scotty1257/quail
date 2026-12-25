import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

/* Today's briefing in the hub, on data the test gathers. The real one reads the owner's Calendar and Reminders. */
vi.mock('../src/today', () => ({
  briefingPrompt: () => Promise.reject(new Error('the real briefing must never run in a test')),
}));

type EventFrame = Extract<Frame, { kind: 'event' }>;

const fake = new FakeOllama();
let hub: SessionHub;
let folder = '';
let n = 0;
/** Ends the gathering the hub is waiting for. */
let gathered: { resolve: (prompt: string) => void; reject: (e: Error) => void };

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-briefing-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-briefing-root-')));
  folder = join(root, 'home');
  mkdirSync(folder);
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models,
    memory: { capture: 'off', remote: '' },
  };
  const briefing = () =>
    new Promise<string>((resolve, reject) => {
      gathered = { resolve, reject };
    });
  hub = new SessionHub({ config, roots: [root], briefing });
});
afterEach(() => hub.closeAll());

function client() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  async function result(method: string, params: Record<string, unknown>) {
    const requestId = `r${++n}`;
    await conn.handle({ kind: 'request', requestId, method, params } as never);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply' || !reply.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
    return reply.result as Record<string, unknown>;
  }
  const controllers = (kind: string) =>
    events().flatMap((f) => (f.controller?.kind === kind ? [f.controller as Record<string, unknown>] : []));
  const notices = () => events().flatMap((f) => (f.event?.type === 'notice' ? [f.event.text] : []));
  return { result, controllers, notices };
}

async function openBriefing() {
  const page = client();
  const { sessionId } = await page.result('session.open', { cwd: folder, today: true });
  return { page, sessionId: String(sessionId) };
}

const ended = (page: ReturnType<typeof client>, turns = 1) =>
  vi.waitFor(() => expect(page.controllers('turn.ended')).toHaveLength(turns), { timeout: 8000, interval: 5 });

describe("today's briefing while it gathers its data", () => {
  it('is a running turn from the press, on a page that opens it later too, and answers once it has the data', async () => {
    const { page, sessionId } = await openBriefing();
    expect(page.controllers('turn.started')).toMatchObject([{ input: "Today's briefing" }]);
    expect(page.controllers('status.changed').at(-1)).toMatchObject({ title: "Today's briefing" });
    const phone = client();
    expect(await phone.result('session.attach', { sessionId, afterSeq: 0 })).toMatchObject({ busy: true });
    // A message sent meanwhile waits for the briefing.
    expect(await page.result('turn.submit', { sessionId, text: 'and tomorrow?', queue: true })).toEqual({
      queued: true,
    });
    expect(fake.requests).toHaveLength(0);

    fake.script = [{ content: 'Good morning.' }, { content: 'Nothing yet.' }];
    gathered.resolve('BRIEFING DATA');
    await ended(page, 2);
    const asked = fake.requests.map((r) => JSON.stringify((r as { messages: unknown[] }).messages.at(-1)));
    expect(asked).toEqual([expect.stringContaining('BRIEFING DATA'), expect.stringContaining('and tomorrow?')]);
    expect(page.controllers('turn.started')).toHaveLength(2);
  });

  it('is saved as something nobody typed, so no search is planned from its name, also when it is sent again', async () => {
    const { page, sessionId } = await openBriefing();
    const kept = () => store.loadSessionById(sessionId)?.messages.find((m) => m.role === 'user');
    const nobodyTyped = { typedLine: '', label: "Today's briefing" };
    fake.script = [{ content: 'Good morning.' }, { content: 'Good morning again.' }];
    gathered.resolve('BRIEFING DATA');
    await ended(page);
    expect(kept()).toMatchObject(nobodyTyped);
    expect(kept()).not.toHaveProperty('ownWords');
    await page.result('session.revise', { sessionId, action: 'retry' });
    await ended(page, 2);
    expect(kept()).toMatchObject(nobodyTyped);
    expect(kept()).not.toHaveProperty('ownWords');
    expect(page.controllers('turn.started').at(-1)).toMatchObject({ input: "Today's briefing" });
  });

  it('stops at once, asks the model nothing, and stays stopped when the data comes after all', async () => {
    const { page, sessionId } = await openBriefing();
    expect(await page.result('turn.interrupt', { sessionId })).toEqual({ interrupted: true });
    await ended(page);
    expect(page.controllers('turn.ended')).toMatchObject([{ outcome: 'interrupted' }]);
    gathered.resolve('BRIEFING DATA');
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.requests).toHaveLength(0);
    expect(page.notices()).toEqual([
      "You stopped today's briefing while it gathered its data. To try again, choose Today's briefing on the New page.",
    ]);
    fake.script = [{ content: 'Hello.' }];
    await page.result('turn.submit', { sessionId, text: 'hi' });
    await ended(page, 2);
    expect(JSON.stringify(fake.requests)).not.toContain('BRIEFING DATA');
  });

  it('says why when the data could not be gathered, and the conversation goes on', async () => {
    const { page, sessionId } = await openBriefing();
    gathered.reject(new Error('Calendar did not answer.'));
    await ended(page);
    expect(page.controllers('turn.ended')).toMatchObject([{ outcome: 'error' }]);
    expect(page.notices()).toEqual(["Today's briefing could not gather its data: Calendar did not answer."]);
    fake.script = [{ content: 'Hello.' }];
    await page.result('turn.submit', { sessionId, text: 'hi' });
    await ended(page, 2);
  });
});
