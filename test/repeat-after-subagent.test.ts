import { mkdtempSync, writeFileSync } from 'node:fs';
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
const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

describe('the repeated-call guard after a subagent edits', () => {
  it('runs the same read again once a task has changed the file', async () => {
    const s = await session();
    s.auto = true;
    writeFileSync(join(s.cwd, 'a.txt'), 'old\n');
    llama.script = [
      call('read_file', { path: 'a.txt' }),
      call('read_file', { path: 'a.txt' }),
      call('task', { agent: 'general', task: 'change old to new in a.txt' }),
      call('read_file', { path: 'a.txt' }), // the subagent has not seen what its parent read
      call('write_file', { path: 'a.txt', content: 'new\n' }),
      { content: 'changed it' },
      { content: '{"conclusion":"changed","evidence":[],"files":["a.txt"]}' },
      call('read_file', { path: 'a.txt' }),
      { content: 'done' },
    ];
    const evs = await run(s, 'fix a.txt');
    expect(notices(evs)).not.toContain('Stopped a repeated read_file call');
    expect(s.conversation.view.messages.filter((m) => m.role === 'tool').at(-1)?.content).toContain('new');
  });

  it('runs passing tests again after each of many tasks, but not after the same two over and over (#514)', async () => {
    const tests = call('run_command', { command: 'echo 19 tests passed' });
    /** Which run of the tests was the first to be refused, when each comes after the task that `taskOf` names. */
    async function firstRefused(taskOf: (n: number) => string) {
      const s = await session();
      s.auto = true;
      const rounds = Array.from({ length: 9 }, (_, n) => [
        call('task', { agent: 'general', task: taskOf(n) }),
        call('read_file', { path: 'a.txt' }), // the subagent has not seen what the one before it wrote
        call('write_file', { path: 'a.txt', content: `${n}\n` }),
        { content: 'changed it' },
        { content: '{"conclusion":"changed","evidence":[],"files":["a.txt"]}' },
        tests,
      ]);
      llama.script = [...rounds.flat(), { content: 'done' }];
      await run(s, 'fix a.txt');
      const results = s.conversation.view.messages.filter((m) => m.role === 'tool' && m.tool_name === 'run_command');
      return results.findIndex((m) => m.content.startsWith('You already made')) + 1;
    }
    expect(await firstRefused((n) => `step ${n}`)).toBe(0);
    expect(await firstRefused((n) => `step ${n % 2}`)).toBe(7);
  }, 30_000);
});
