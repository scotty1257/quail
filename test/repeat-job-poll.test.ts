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

describe('polling a background job', () => {
  it('returns new output on the third look', async () => {
    const s = await session({ sandbox: false });
    s.auto = true;
    const poll = { ...call('jobs', { action: 'output', id: 0 }), delayMs: 0 };
    llama.script = [
      call('run_command', { command: 'for i in 1 2 3 4 5 6 7 8 9; do echo line $i; sleep 0.3; done', background: true }),
    ];
    const { listJobs } = await import('../src/tools/shell');
    const real = llama.script;
    // The job id is global, so it is read after the job starts.
    const gen = s.run('start it and watch', { signal: new AbortController().signal, approve: async () => 'yes' });
    const evs: AgentEvent[] = [];
    for await (const e of gen) {
      evs.push(e);
      if (e.type === 'tool_end' && e.name === 'run_command') {
        poll.tool_calls[0].function.arguments.id = listJobs(s.cwd)[0]!.id;
        real.push(poll, poll, poll, { content: 'done' });
      }
      if (e.type === 'tool_end' && e.name === 'jobs') await new Promise((r) => setTimeout(r, 500));
    }
    s.close();
    expect(notices(evs)).not.toContain('Stopped a repeated jobs call');
  });
});
