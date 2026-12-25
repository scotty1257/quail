import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import * as client from '../src/llm/client';
import * as remotecontext from '../src/llm/remotecontext';
import { resetEmbedState } from '../src/memory';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { memoryTool } from '../src/tools/personal';
import { fetchReadable } from '../src/tools/web';
import { FakeOllama } from './fake-ollama';
import { realTempDir, toolCtx } from './helpers';

/** Waits inside a turn that nothing answers here: only Stop can end them. */

vi.mock('../src/llm/client', async (original) => {
  const real = await original<typeof client>();
  return { ...real, embed: vi.fn(real.embed), visionAtOnce: vi.fn(real.visionAtOnce) };
});
vi.mock('../src/llm/remotecontext', async (original) => {
  const real = await original<typeof remotecontext>();
  return {
    ...real,
    wantsRemoteContext: vi.fn(real.wantsRemoteContext),
    learnRemoteContext: vi.fn(real.learnRemoteContext),
  };
});

const fake = new FakeOllama();
beforeAll(async () => {
  const data = realTempDir('stop-waits');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
  // More than fit in a message whole, so the ones about it are looked up by meaning.
  for (let i = 0; i < 30; i++) store.addMemory(`Fact number ${i} about tea.`);
});
afterAll(async () => {
  await fake.close();
  store.closeDb();
  vi.unstubAllEnvs();
});
afterEach(() => {
  vi.useRealTimers();
  resetEmbedState(); // the fake has no embedding model, and quail stops asking for one it found missing
});

const config = (): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  local: { ...DEFAULTS.local, port: 1, start: false },
  grounding: 'off',
  checkpoints: false,
  models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: '', embed: 'embeddinggemma' },
});

/** Has the mocked function's next call never answer, and says when that call is made. */
function hold(fn: unknown): Promise<void> {
  return new Promise((called) => {
    vi.mocked(fn as () => Promise<never>).mockImplementationOnce(() => {
      called();
      return new Promise<never>(() => {});
    });
  });
}

const newSession = () =>
  createSession({ config: config(), mode: 'chat', cwd: realTempDir('stop-waits'), model: 'small', skills: false });

/** Sends a message, stops the turn at `waiting`, and checks that it ends there without asking the model. */
async function stopAt(waiting: Promise<void>, s = newSession()) {
  const asked = fake.requests.length;
  const stop = new AbortController();
  const turn = (async () => {
    for await (const _ of s.run('What tea do I like?', { signal: stop.signal, approve: async () => 'yes' })) {
      // The events don't matter here.
    }
  })();
  const stopped = expect(turn).rejects.toMatchObject({ name: 'AbortError' });
  await waiting;
  stop.abort();
  await stopped;
  expect(fake.requests).toHaveLength(asked);
  expect(s.conversation.view.messages.findLast((m) => m.role === 'user')?.content).toMatch(/What tea do I like\?$/);
}

it('Stop ends the wait for the memories a message is about', () => stopAt(hold(client.embed)));

it('Stop ends the wait for whether the model can see the pictures of a conversation', () => {
  const s = newSession();
  s.conversation.apply({
    kind: 'append',
    messages: [
      { role: 'user', kind: 'owner', content: 'look', images: ['aGVsbG8='] },
      { role: 'assistant', content: 'A cup.' },
    ],
  });
  return stopAt(hold(client.visionAtOnce), s);
});

it("Stop ends the wait for a hosted model's window", () => {
  // The wait has a limit of its own, which must not be what ends it.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.mocked(remotecontext.wantsRemoteContext).mockReturnValueOnce(true);
  return stopAt(hold(remotecontext.learnRemoteContext));
});

it('Stop ends a search of the memories', async () => {
  const waiting = hold(client.embed);
  const stop = new AbortController();
  const search = memoryTool.run(
    { action: 'search', text: 'tea' },
    { ...toolCtx(realTempDir('stop-waits'), config()), signal: stop.signal },
  );
  const stopped = expect(search).rejects.toMatchObject({ name: 'AbortError' });
  await waiting;
  stop.abort();
  await stopped;
});

it('Stop ends the wait for the address of a site', async () => {
  const resolve = vi.fn();
  const waiting = hold(resolve);
  const request = vi.fn();
  const stop = new AbortController();
  const page = fetchReadable('https://slow-dns.example/', stop.signal, { net: { resolve, request } });
  const stopped = expect(page).rejects.toMatchObject({ name: 'AbortError' });
  await waiting;
  stop.abort();
  await stopped;
  expect(request).not.toHaveBeenCalled();
});
