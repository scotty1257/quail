import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama } from './fake-ollama';

/** What an Ollama model is sent for think: older servers reject a level string for a model that has no levels. */

describe('think on the Ollama wire', () => {
  const fake = new FakeOllama();
  beforeAll(() => fake.start());
  afterAll(() => fake.close());
  beforeEach(() => fake.reset());

  async function firstThink(model: string, level?: 'low') {
    const { createSession } = await import('../src/modes');
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      models: { ...DEFAULTS.models, code: model, fast: model },
    };
    config.checks = { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false };
    const s = createSession({ config, mode: 'code', cwd: mkdtempSync(join(tmpdir(), 'qot-')), model });
    if (level) s.think = level;
    fake.script = [{ content: 'ok' }];
    for await (const _ of s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' })) {
    }
    return fake.requests[0].think;
  }

  it('sends true, not a level, for a model that has no levels', async () => {
    expect(await firstThink('small')).toBe(true);
  });
  it('sends the level to gpt-oss, which takes levels', async () => {
    expect(await firstThink('gpt-oss:20b', 'low')).toBe('low');
  });
});
