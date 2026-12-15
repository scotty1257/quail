import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  await llama.start();
});
afterAll(() => llama.close());
beforeEach(() => {
  llama.reset();
  setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' } });
});

async function session(patch: Partial<Config> = {}, mode: 'code' | 'chat' = 'code') {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-hunt-'));
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    models: { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' },
    ...patch,
  };
  return createSession({ config, mode, cwd, model: 'fake/m' });
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' }))
    evs.push(e);
  return evs;
}
const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const call = (name: string, args: Record<string, unknown>) => ({ tool_calls: [{ function: { name, arguments: args } }] });

describe('a summary request the provider refuses mid-turn', () => {
  it('does not end the turn', async () => {
    const s = await session({ context: { default: 16000 }, watchdog: { requestSec: 30, maxTokens: 1000 } });
    llama.script = [{ content: 'first' }];
    await run(s, `question one ${'word '.repeat(2000)}`);
    s.lastPromptTokens = Math.floor(s.contextBudget * 0.9);
    s.hostedRetryMs = 1;
    llama.script = [{ error: { status: 500, message: 'internal error' } }, { content: 'second answer' }];
    let error: string | undefined;
    await run(s, 'question two').catch((e) => (error = (e as Error).message));
    expect(error).toBeUndefined();
    expect(s.conversation.view.messages.at(-1)?.content).toBe('second answer');
  });
});
