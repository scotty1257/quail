import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { BackendError } from '../src/llm/backend';
import type { StreamEvent } from '../src/llm/client';
import { localProvider, setProviders } from '../src/llm/providers';
import { onceThereIsRoom } from '../src/llm/routerbusy';
import { createSession } from '../src/modes';
import { FakeOpenAI } from './fake-openai';
import { tempDir } from './helpers';

/** A request that llama-server's router refuses while it loads another conversation's model. */
const FULL = 'model limit reached, try again later';
const full = () => new BackendError(`local 500: ${FULL}`, 'server', 500);
const PACE = { againMs: 5, noticeMs: 30, limitMs: 300 };

const router = new FakeOpenAI('llama');
beforeAll(() => router.start());
afterAll(() => {
  router.close();
  setProviders({});
  vi.unstubAllEnvs();
});
beforeEach(() => {
  router.reset();
  vi.stubEnv('QUAIL_DATA_DIR', tempDir('routerbusy'));
});

/** What comes of requests that go as `tries` say, one after the other: the events, how many were made, the error. */
async function asked(tries: (() => AsyncGenerator<StreamEvent>)[], model = 'local/magpie') {
  const events: StreamEvent[] = [];
  let made = 0;
  const next = () => (tries[made++] ?? tries.at(-1))?.() as AsyncGenerator<StreamEvent>;
  try {
    for await (const ev of onceThereIsRoom(model, undefined, next, PACE)) events.push(ev);
  } catch (e) {
    return { events, made, error: (e as Error).message };
  }
  return { events, made };
}
async function* refused(): AsyncGenerator<StreamEvent> {
  if (Date.now()) throw full();
  yield { type: 'text', text: '' };
}
async function* answered(): AsyncGenerator<StreamEvent> {
  yield { type: 'text', text: 'plover' };
}

it('says at each try that it waits, and once in words when that takes a while', async () => {
  const few = await asked([refused, refused, answered]);
  expect(few.events).toEqual([
    { type: 'waiting', forRoom: true },
    { type: 'waiting', forRoom: true },
    { type: 'text', text: 'plover' },
  ]);
  const { events, made } = await asked([...Array(20).fill(refused), answered]);
  expect(made).toBe(21);
  const notices = events.flatMap((ev) => (ev.type === 'waiting' && ev.notice ? [ev.notice] : []));
  expect(notices).toEqual([expect.stringMatching(/^llama-server is loading another conversation's model/)]);
});

it('gives up in the end, with the router’s own words', async () => {
  const { error, made } = await asked([refused]);
  expect(error).toContain(FULL);
  expect(made).toBeGreaterThan(5);
});

it('asks once for a reply that has begun, whatever words it breaks off with', async () => {
  for (const begun of [{ type: 'text', text: 'half' } as const, { type: 'progress' } as const]) {
    const half = async function* (): AsyncGenerator<StreamEvent> {
      yield begun;
      throw full();
    };
    expect(await asked([half, answered])).toEqual({ events: [begun], made: 1, error: expect.stringContaining(FULL) });
  }
});

it('asks once when an error that only quotes those words comes before any reply', async () => {
  const quotes = new BackendError(`local 500: Failed to parse JSON: {"text": "says: ${FULL}`, 'server', 500);
  const parsing = async function* (): AsyncGenerator<StreamEvent> {
    if (Date.now()) throw quotes;
    yield { type: 'text', text: '' };
  };
  expect(await asked([parsing, answered])).toEqual({ events: [], made: 1, error: quotes.message });
});

it('waits no longer when the clock is set back meanwhile', async () => {
  const now = Date.now();
  let calls = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now - (calls++ ? 7_200_000 : 0));
  try {
    const { error, made } = await asked([...Array(200).fill(refused), answered]);
    expect(error).toContain(FULL);
    expect(made).toBeLessThan(200);
  } finally {
    clock.mockRestore();
  }
});

it('waits only for quail’s own router', async () => {
  expect((await asked([refused], 'box/magpie')).made).toBe(1);
});

it('is no stall for a turn, which tells its owner', async () => {
  const { port } = new URL(router.base);
  const config: Config = { ...structuredClone(DEFAULTS), startOllama: false, grounding: 'off', checkpoints: false };
  const model = 'local/magpie';
  config.local = { ...config.local, port: Number(port), start: false };
  config.providers = { local: localProvider(Number(port)) };
  config.models = { ...config.models, chat: model, code: model, work: model, ask: model, fast: model, heavy: '' };
  config.watchdog = { ...config.watchdog, requestSec: 1.4 }; // more than one pause, less than two
  setProviders(config.providers);
  router.routerModels = [{ id: 'magpie', status: 'loaded' }];
  router.script = [...Array(5).fill({ error: { status: 500, message: FULL } }), { content: 'plover' }];
  const session = createSession({ config, mode: 'chat', cwd: tempDir('routerbusy-cwd'), model });
  const events: AgentEvent[] = [];
  const o = { signal: new AbortController().signal, approve: async () => 'no' as const };
  for await (const ev of session.run('which word was it?', o)) events.push(ev);
  expect(events.flatMap((ev) => (ev.type === 'notice' ? [ev.text] : []))).toEqual([
    expect.stringMatching(/^llama-server is loading another conversation's model.*waits/),
  ]);
  expect(session.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'plover' });
  expect(router.requests).toHaveLength(6);
  session.close();
}, 30_000);
