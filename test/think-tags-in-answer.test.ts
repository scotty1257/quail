import { mkdtempSync } from 'node:fs';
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
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}
const _notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const _call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

describe('literal think tags in an answer', () => {
  // llama-server sends reasoning apart, as reasoning_content. A model that wasn't asked to think sends none.
  for (const [what, answer] of [
    ['a closing tag', 'To strip reasoning, cut everything up to </think> in the reply.'],
    ['an opening tag', 'Qwen wraps its reasoning in <think> tags before the answer.'],
    ['both in inline code', 'Qwen wraps it in `<think>` and `</think>` tags. Strip them first.'],
    [
      'both in a code block',
      'Output:\n\n```text\n<think>\nLet me add.\n</think>\n4\n```\n\nThe last line is the answer.',
    ],
  ])
    for (const thinking of ['The user asks about tags.', undefined])
      it(`keeps the whole answer that mentions ${what}, ${thinking ? 'after' : 'without'} reasoning (#234)`, async () => {
        const s = await session();
        llama.script = [{ thinking, content: answer }, { content: 'again' }];
        await run(s, 'how are think tags used?');
        expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: answer });
      });
});
