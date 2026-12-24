import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { INTERRUPTED_NOTE } from '../src/interaction/strip';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { llamaHealth } from '../src/models/llamastart';
import { forgetServersSeen } from '../src/models/seen';
import { FakeOpenAI } from './fake-openai';

/** quail's own llama-server, stopped mid-turn: started again from [local] (here: the fake, brought back up). */
const llama = new FakeOpenAI('llama');
const start = vi.hoisted(() => ({ ensure: vi.fn() }));
vi.mock('../src/models/llamastart', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/models/llamastart')>()),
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
  forgetServersSeen();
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

async function run(
  s: Awaited<ReturnType<typeof session>>,
  input: string,
  signal: AbortSignal = new AbortController().signal,
) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

/** A start that never finishes: its wait ends only when the signal it was given does. */
const untilStop = (_local: unknown, o?: { signal?: AbortSignal }) =>
  new Promise<void>((resolve) => o?.signal?.addEventListener('abort', () => resolve()));

describe('llama-server stopping in the middle of a turn', () => {
  it('is started again from [local] and the step is retried', async () => {
    const s = await session(true);
    llama.script = [{ content: 'hello' }];
    await run(s, 'hi');
    llama.close();
    start.ensure.mockImplementation(async () => {
      await llama.start(port);
    });
    llama.script = [{ content: 'back again' }];
    const evs = await run(s, 'hi');
    expect(start.ensure).toHaveBeenCalledTimes(1);
    expect(start.ensure.mock.calls[0][0]).toMatchObject({ port });
    expect(evs.some((e) => e.type === 'notice' && /Lost the connection to llama-server/.test(e.text))).toBe(true);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'back again' });
  });

  it('that was never up is started, and the notice says that, not that a connection was lost', async () => {
    const s = await session(true);
    llama.close();
    start.ensure.mockImplementation(async () => {
      await llama.start(port);
    });
    llama.script = [{ content: 'good morning' }];
    const notices = (await run(s, 'hi')).filter((e) => e.type === 'notice');
    expect(notices).toEqual([{ type: 'notice', text: 'Starting llama-server…', tone: 'info' }]);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'good morning' });
  });

  it('that was up all along and drops the first message is a lost connection, not a start', async () => {
    const s = await session(true);
    start.ensure.mockResolvedValue(undefined);
    llama.script = [{ dropConnection: true }, { content: 'back again' }];
    const notices = (await run(s, 'hi')).filter((e) => e.type === 'notice');
    expect(notices).toEqual([expect.objectContaining({ text: expect.stringMatching(/^Lost the connection/) })]);
  });

  it('that was up when quail last asked is a lost connection, on the first message too', async () => {
    const s = await session(true);
    expect(await llamaHealth(port)).toBe('ok');
    llama.close();
    start.ensure.mockImplementation(async () => {
      await llama.start(port);
    });
    llama.script = [{ content: 'back again' }];
    const notices = (await run(s, 'hi')).filter((e) => e.type === 'notice');
    expect(notices).toEqual([expect.objectContaining({ text: expect.stringMatching(/^Lost the connection/) })]);
  });

  it('ends the turn with why when it cannot be started', async () => {
    const s = await session(true);
    llama.close();
    start.ensure.mockRejectedValue(new Error('llama-server stopped while starting (exit code 1).'));
    await expect(run(s, 'hi')).rejects.toThrow(/stopped while starting/);
    await llama.start(port);
  });

  it('Stop ends the wait for it to start again, and the turn with it', async () => {
    const s = await session(true);
    llama.close();
    start.ensure.mockImplementation(untilStop);
    const stop = new AbortController();
    const turn = expect(run(s, 'hi', stop.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(start.ensure).toHaveBeenCalled());
    stop.abort();
    await turn;
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: INTERRUPTED_NOTE });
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

describe('llama-server stopping before a summary (compaction)', () => {
  const turns = (n: number) =>
    Array.from({ length: n }, (_, i) => [
      { role: 'user' as const, kind: 'owner' as const, content: `question ${i} ${'x'.repeat(400)}` },
      { role: 'assistant' as const, content: `answer ${i} ${'y'.repeat(400)}` },
    ]).flat();
  const summary = JSON.stringify({ task: 't', constraints: [], decisions: [], files: [], progress: 'p' });

  it('starts it again and summarizes, as the main loop would', async () => {
    const s = await session(true);
    await run(s, 'hi');
    s.conversation.apply({ kind: 'append', messages: [...turns(6)] });
    llama.close();
    start.ensure.mockImplementation(async () => {
      await llama.start(port);
    });
    llama.script = [{ content: summary }];
    expect(await s.compact(new AbortController().signal, { budget: 2000 })).toBe('compacted');
    expect(start.ensure).toHaveBeenCalledTimes(1);
  });

  it('Stop ends the wait for it to start again, as it ends the summary itself', async () => {
    const s = await session(true);
    await run(s, 'hi');
    s.conversation.apply({ kind: 'append', messages: [...turns(6)] });
    llama.close();
    start.ensure.mockImplementation(untilStop);
    const stop = new AbortController();
    const compacted = expect(s.compact(stop.signal, { budget: 2000 })).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(start.ensure).toHaveBeenCalled());
    stop.abort();
    await compacted;
    await llama.start(port);
  });

  it("doesn't end the turn when it can't be reached: the summary is unfinished and the turn goes on", async () => {
    const s = await session(false);
    await run(s, 'hi');
    s.conversation.apply({ kind: 'append', messages: [...turns(6)] });
    llama.close();
    expect(await s.compact(new AbortController().signal, { budget: 2000 })).toBe('unfinished');
    await llama.start(port);
  });
});
