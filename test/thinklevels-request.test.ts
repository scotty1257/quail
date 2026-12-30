import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { routeThinking } from '../src/agent/think';
import { DEFAULTS } from '../src/config';
import type { Think } from '../src/llm/backend';
import { alwaysThinks, chatStream, forgetThinkMarks } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { levelOf, thinkOf } from '../src/llm/thinklevels';
import { FakeOpenAI } from './fake-openai';

/** A thinking level becomes each backend's own request field, and never touches the prompt or the tool schemas. */

const llama = new FakeOpenAI('llama');
const router = new FakeOpenAI('openai');

beforeAll(async () => {
  await llama.start();
  await router.start();
  setProviders({
    ...DEFAULT_PROVIDERS,
    lvllocal: { kind: 'llama-server', baseUrl: `${llama.base}/v1` },
    openrouter: { baseUrl: `${router.base}/v1`, apiKey: 'test-key' },
  });
});
afterAll(() => {
  llama.close();
  router.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  llama.reset();
  router.reset();
  forgetThinkMarks();
});
afterEach(() => forgetThinkMarks());

async function ask(model: string, think: Think | undefined) {
  for await (const _ of chatStream('http://unused', {
    model,
    messages: [{ role: 'user', content: 'hi' }],
    carries: undefined,
    holdsMoney: false,
    think,
  }));
}
const body = (f: FakeOpenAI, i = 0) => f.requests.filter((r) => Array.isArray(r.messages))[i];

describe('llama-server', () => {
  it.each([
    ['low', 1024],
    ['medium', 4096],
  ] as const)('%s sends enable_thinking true and thinking_budget_tokens %i', async (level, budget) => {
    await ask('lvllocal/m', level);
    expect(body(llama)?.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(body(llama)?.thinking_budget_tokens).toBe(budget);
  });

  it.each([['high' as Think], [true as Think]])('%s thinks with no budget', async (think) => {
    await ask('lvllocal/m', think);
    expect(body(llama)?.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(body(llama)).not.toHaveProperty('thinking_budget_tokens');
  });

  it('false sends enable_thinking false and no budget', async () => {
    await ask('lvllocal/m', false);
    expect(body(llama)?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body(llama)).not.toHaveProperty('thinking_budget_tokens');
  });

  it.each(['low', 'medium', 'high', true, false] as Think[])('never sends reasoning_effort (%s)', async (think) => {
    await ask('lvllocal/m', think);
    expect(body(llama)).not.toHaveProperty('reasoning_effort');
    expect(JSON.stringify(body(llama)?.chat_template_kwargs)).not.toContain('reasoning_effort');
  });
});

describe('openrouter', () => {
  it('false sends reasoning enabled false', async () => {
    await ask('openrouter/a/b', false);
    expect(body(router)?.reasoning).toEqual({ enabled: false });
  });
  it('a level sends it as the effort', async () => {
    await ask('openrouter/a/b', 'low');
    expect(body(router)?.reasoning).toEqual({ effort: 'low' });
  });
  it('true sends enabled true', async () => {
    await ask('openrouter/a/b', true);
    expect(body(router)?.reasoning).toEqual({ enabled: true });
  });
  it('sends nothing when thinking is unset', async () => {
    await ask('openrouter/a/b', undefined);
    expect(body(router)).not.toHaveProperty('reasoning');
  });

  it('a model that rejects enabled:false is retried without reasoning and marked alwaysThinks', async () => {
    router.script = [
      { error: { status: 400, message: 'Reasoning is mandatory for this endpoint and cannot be disabled' } },
      { content: 'ok' },
    ];
    await ask('openrouter/a/mandatory', false);
    expect(router.requests).toHaveLength(2);
    expect(router.requests[0].reasoning).toEqual({ enabled: false });
    expect(router.requests[1]).not.toHaveProperty('reasoning');
    expect(alwaysThinks('openrouter/a/mandatory')).toBe(true);
    expect(alwaysThinks('openrouter/a/other')).toBe(false);
  });
});

describe('a session on a model that refuses Off', () => {
  it('moves its level to the lowest the model takes, so the status bar does not say "no think"', async () => {
    const { createSession } = await import('../src/modes');
    const config = { ...structuredClone(DEFAULTS), grounding: 'off' as const, checkpoints: false };
    config.think = { ...config.think, chat: false };
    const cwd = mkdtempSync(join(tmpdir(), 'quail-always-'));
    const s = createSession({ config, mode: 'chat', cwd, model: 'openrouter/a/mandatory' });
    expect(s.think).toBe(false);
    router.script = [
      { error: { status: 400, message: 'Reasoning is mandatory for this endpoint and cannot be disabled' } },
      { content: 'ok' },
    ];
    for await (const _ of s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(alwaysThinks('openrouter/a/mandatory')).toBe(true);
    expect(s.think).toBe('low');
  });
});

describe('levels and the router', () => {
  it('does not send a level on a step the router turns off', () => {
    expect(routeThinking({ enabled: 'medium', step: 'tool', policy: 'router', toggleUnsafe: false })).toBe(false);
  });
  it('maps between levels and Think', () => {
    expect(levelOf(undefined)).toBe('off');
    expect(levelOf(false)).toBe('off');
    expect(levelOf(true)).toBe('high');
    expect(levelOf('low')).toBe('low');
    expect(thinkOf('off')).toBe(false);
    expect(thinkOf('medium')).toBe('medium');
  });
});
