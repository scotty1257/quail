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

async function _run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}
const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

/** Starts `command` in the background, then has the model poll `jobs output` four times (the third used to be stopped). */
async function pollJob(command: string, settleMs: number) {
  const s = await session({ sandbox: false });
  s.auto = true;
  const poll = { ...call('jobs', { action: 'output', id: 0 }), delayMs: 0 };
  const script: Record<string, unknown>[] = [call('run_command', { command, background: true })];
  llama.script = script;
  const { listJobs } = await import('../src/tools/shell');
  const evs: AgentEvent[] = [];
  const gen = s.run('start it and watch', { signal: new AbortController().signal, approve: async () => 'yes' });
  for await (const e of gen) {
    evs.push(e);
    if (e.type === 'tool_end' && e.name === 'run_command') {
      // The job id is global, so it is read once the job exists.
      poll.tool_calls[0].function.arguments.id = listJobs(s.cwd)[0]!.id;
      script.push(poll, poll, poll, poll, { content: 'done' });
      await new Promise((r) => setTimeout(r, settleMs));
    }
    if (e.type === 'tool_end' && e.name === 'jobs') await new Promise((r) => setTimeout(r, 400));
  }
  s.close();
  return notices(evs);
}

describe('polling a background job', () => {
  it('lets a running job with new output be read again and again', async () => {
    expect(await pollJob('while true; do echo tick; sleep 0.2; done', 0)).not.toContain('Stopped a repeated jobs call');
  }, 20_000);

  it('lets a running job with nothing new yet be read again', async () => {
    expect(await pollJob('echo ready; sleep 30', 0)).not.toContain('Stopped a repeated jobs call');
  }, 20_000);

  it('still stops a finished job read again with nothing new', async () => {
    expect(await pollJob('echo once', 300)).toContain('Stopped a repeated jobs call');
  }, 20_000);
});

describe('RepeatedCalls idle polls', () => {
  const args = { action: 'output', id: 1 };
  const idlePoll = (r: import('../src/agent/repeats').RepeatedCalls) => r.ran('jobs', args, false, true, true, true);

  it('stops a running job polled too many times in a row with nothing new', async () => {
    const { RepeatedCalls } = await import('../src/agent/repeats');
    const r = new RepeatedCalls();
    for (let i = 0; i < RepeatedCalls.MAX_IDLE; i++) {
      expect(r.stuck('jobs', args)).toBe(false);
      idlePoll(r);
    }
    expect(r.stuck('jobs', args)).toBe(true);
  });

  it('starts the streak again after a poll with new output', async () => {
    const { RepeatedCalls } = await import('../src/agent/repeats');
    const r = new RepeatedCalls();
    for (let i = 0; i < RepeatedCalls.MAX_IDLE; i++) idlePoll(r);
    r.ran('jobs', args, false, true, true, false);
    expect(r.stuck('jobs', args)).toBe(false);
  });
});
