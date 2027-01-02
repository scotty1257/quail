import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type * as Voice from '../src/voice';
import { FakeOllama } from './fake-ollama';
import { fullscreenApp, until } from './fullscreen-app';
import { tempDir } from './helpers';

/* The terminal app gives the voice the sources of the answer it reads, so that it can name them. */

const spoken = vi.hoisted(() => [] as { text: string; sources: unknown }[]);
vi.mock('../src/voice', async (original) => ({
  ...(await original<typeof Voice>()),
  prepareSpeech: () => {},
  speak: (text: string, _voice: unknown, deps?: { sources?: unknown }) => {
    spoken.push({ text, sources: deps?.sources });
    return true;
  },
}));

const fake = new FakeOllama();
let search: Server;
beforeAll(async () => {
  await fake.start();
  search = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ results: [{ title: 'Menu | Yelp', url: 'https://yelp.com/a', content: 'Opens at 9.' }] }));
  });
  await new Promise<void>((done) => search.listen(0, '127.0.0.1', done));
  const dir = tempDir('app-spoken');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  search.close();
  await fake.close();
});

it('speaks an answer with what it cites', { timeout: 30_000 }, async () => {
  fake.responder = (req) => {
    if (!req.tools?.length) return { content: 'Title' };
    if (req.messages.some((m) => m.role === 'tool')) return { content: 'It opens at 9 [1].' };
    return { tool_calls: [{ function: { name: 'web_search', arguments: { query: 'cafe hours' } } }] };
  };
  const a = await fullscreenApp(fake, {
    columns: 110,
    rows: 30,
    mode: 'code',
    voice: { speak: true },
    web: { provider: 'searxng', searxngUrl: `http://127.0.0.1:${(search.address() as AddressInfo).port}` },
  });
  try {
    await a.run('when does the cafe open?');
    await until(() => spoken.length > 0, 'the answer to be spoken');
    expect(spoken).toEqual([
      { text: 'It opens at 9 [1].', sources: [{ title: 'Menu | Yelp', url: 'https://yelp.com/a' }] },
    ]);
  } finally {
    a.stop();
  }
});
