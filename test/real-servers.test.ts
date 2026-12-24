import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { FakeOllama } from './fake-ollama';
import { tempDir } from './helpers';
import { refusingRealServers } from './real-servers';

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
  });
});
