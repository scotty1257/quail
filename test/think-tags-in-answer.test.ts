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

describe('literal think tags in an answer', () => {
  for (const [what, answer] of [
    ['a closing tag', 'To strip reasoning, cut everything up to </think> in the reply.'],
    ['an opening tag', 'Qwen wraps its reasoning in <think> tags before the answer.'],
  ])
    it(`keeps the whole answer that mentions ${what}`, async () => {
      const s = await session();
      // llama-server sends reasoning apart, as reasoning_content: tags in content are the answer's own words.
      llama.script = [{ thinking: 'The user asks about tags.', content: answer }, { content: 'again' }];
      await run(s, 'how are think tags used?');
      expect(s.conversation.view.messages.at(-1)?.content).toBe(answer);
    });
});
