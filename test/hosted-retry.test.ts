import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/**
 * A hosted provider that answers 429 (rate limit) or a 5xx is often fine a few seconds later. A whole turn ending on
 * one such answer was the most common failure on OpenRouter; the step is now tried once more after a short wait.
 */
const hosted = new FakeOpenAI('openai');
beforeAll(() => hosted.start());
afterAll(() => hosted.close());
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  hosted.reset();
});

async function session() {
  const { createSession } = await import('../src/modes');
  const config: Config = { ...structuredClone(DEFAULTS), grounding: 'off', checkpoints: false };
  config.providers = { ...config.providers, fake: { baseUrl: `${hosted.base}/v1`, apiKey: 'k' } };
  setProviders(config.providers);
  const s = await createSession({
    config,
    mode: 'chat',
    cwd: mkdtempSync(join(tmpdir(), 'quail-proj-')),
    model: 'fake/m',
  });
  s.hostedRetryMs = 10;
  return s;
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

describe('a hosted provider that is busy', () => {
  it('is asked once more after a 429, with a notice', async () => {
    const s = await session();
    hosted.script = [{ error: { status: 429, message: 'slow down' } }, { content: 'hello' }];
    const evs = await run(s, 'hi');
    expect(hosted.requests).toHaveLength(2);
    expect(evs.some((e) => e.type === 'notice' && /busy.*trying again/i.test(e.text))).toBe(true);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'hello' });
  });

  it('is asked once more after a 503, and a second failure ends the turn with why', async () => {
    const s = await session();
    hosted.script = [
      { error: { status: 503, message: 'overloaded' } },
      { error: { status: 503, message: 'still overloaded' } },
    ];
    await expect(run(s, 'hi')).rejects.toThrow(/still overloaded/);
    expect(hosted.requests).toHaveLength(2);
  });

  it('is not retried for an error that would only repeat (a 400)', async () => {
    const s = await session();
    hosted.script = [{ error: { status: 400, message: 'bad field' } }, { content: 'never' }];
    await expect(run(s, 'hi')).rejects.toThrow();
    expect(hosted.requests).toHaveLength(1);
  });
});
