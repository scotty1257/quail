import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/** quail's own llama-server, stopped mid-turn: started again from [local] (here: the fake, brought back up). */
const llama = new FakeOpenAI('llama');
const start = vi.hoisted(() => ({ ensure: vi.fn() }));
vi.mock('../src/llamastart', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/llamastart')>()),
  ensureLlamaServer: start.ensure,
}));

let port = 0;
beforeAll(async () => {
  await llama.start();
  port = Number(new URL(llama.base).port);
});
afterAll(() => llama.close());
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  start.ensure.mockReset();
  llama.reset();
});

async function session(startServer: boolean) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    local: { ...DEFAULTS.local, port, start: startServer },
  };
  config.providers = { ...config.providers, local: localProvider(port) };
  setProviders(config.providers);
  const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
  return createSession({ config, mode: 'chat', cwd, model: 'local/ornith-35b-gguf' });
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

describe('llama-server stopping in the middle of a turn', () => {
  it('is started again from [local] and the step is retried', async () => {
    const s = await session(true);
    llama.close();
    start.ensure.mockImplementation(async () => {
      await llama.start(port);
    });
    llama.script = [{ content: 'back again' }];
    const evs = await run(s, 'hi');
    expect(start.ensure).toHaveBeenCalledTimes(1);
    expect(start.ensure.mock.calls[0][0]).toMatchObject({ port });
    expect(evs.some((e) => e.type === 'notice' && /Lost the connection to llama-server/.test(e.text))).toBe(true);
    expect(s.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'back again' });
  });

  it('ends the turn with why when it cannot be started', async () => {
    const s = await session(true);
    llama.close();
    start.ensure.mockRejectedValue(new Error('llama-server stopped while starting (exit code 1).'));
    await expect(run(s, 'hi')).rejects.toThrow(/stopped while starting/);
    await llama.start(port);
  });

  it('is left alone when [local] start is off', async () => {
    const s = await session(false);
    llama.close();
    await expect(run(s, 'hi')).rejects.toThrow(/Can't reach/);
    expect(start.ensure).not.toHaveBeenCalled();
    await llama.start(port);
  });
});
