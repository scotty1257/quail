import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { FakeOllama } from './fake-ollama';
import { tempDir } from './helpers';
import { REAL_SERVERS, refusingRealServers, takeRefusals } from './real-servers';

describe('requests to real model servers', () => {
  const fake = new FakeOllama();
  beforeAll(() => fake.start());
  afterAll(() => fake.close());

  // Through a stand-in for fetch, so that a guard that lets one by asks nobody.
  it.each([
    'http://127.0.0.1:8080/v1/chat/completions',
    'http://localhost:8080/v1/models',
    'http://127.0.0.1:11434/api/tags',
    'http://[::1]:11434/api/chat',
    'https://openrouter.ai/api/v1/models',
  ])('are refused, naming the address: %s', async (url) => {
    const asked: unknown[] = [];
    const guarded = refusingRealServers(async (input) => {
      asked.push(input);
      return new Response('{}');
    });
    for (const input of [url, new URL(url), new Request(url)])
      await expect(guarded(input)).rejects.toThrow(`A test asked the real server at ${url}.`);
    expect(asked).toEqual([]);
    expect(takeRefusals()).toHaveLength(3);
  });

  // The fake plays the real server here, so that a guard that lets a request by still asks nobody else's.
  it('are refused through node:http and node:https too, before a socket connects', async () => {
    const { host, port } = new URL(fake.host);
    const asked = fake.requests.length;
    REAL_SERVERS.add(host);
    try {
      for (const get of [
        () => httpGet(`${fake.host}/api/tags`),
        () => httpGet({ host: '127.0.0.1', port, path: '/api/tags' }),
        () => httpsGet(`https://${host}/api/tags`),
      ]) {
        const error = await new Promise((settle) => {
          get()
            .on('response', (r) => settle(r.resume() && 'answered'))
            .on('error', settle);
        });
        expect(String(error)).toContain(`A test asked the real server at ${host}.`);
        expect(takeRefusals()).toHaveLength(1);
      }
    } finally {
      REAL_SERVERS.delete(host);
    }
    expect(fake.requests).toHaveLength(asked);
    const answered = await new Promise((settle) =>
      httpGet(`${fake.host}/api/tags`, (r) => settle(r.resume().statusCode)),
    );
    expect(answered).toBe(200);
  });

  it('are remembered when the code that asked catches the error, so the test still fails', async () => {
    const quiet = await fetch('http://127.0.0.1:8080/v1/models').catch(() => 'no server, then');
    expect(quiet).toBe('no server, then');
    expect(takeRefusals()).toEqual([
      expect.stringContaining('A test asked the real server at http://127.0.0.1:8080/v1/models.'),
    ]);
  });

  it('go through to a fake on its own port', async () => {
    expect((await fetch(`${fake.host}/api/tags`)).status).toBe(200);
  });

  it('show in the turn of a test that forgot to set the host', async () => {
    const config: Config = {
      ...structuredClone(DEFAULTS),
      grounding: 'off',
      checkpoints: false,
      models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
    };
    const s = createSession({ config, mode: 'chat', cwd: tempDir('real-servers'), model: 'small' });
    const turn = async () => {
      for await (const _ of s.run('hi', { signal: AbortSignal.timeout(4000), approve: async () => 'yes' })) {
        // run to the end
      }
    };
    await expect(turn()).rejects.toThrow('A test asked the real server at http://127.0.0.1:11434/api/');
    expect(takeRefusals()).not.toEqual([]);
  });
});
