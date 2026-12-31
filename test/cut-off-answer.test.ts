import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

async function session(patch: Partial<Config> = {}, mode: 'code' | 'chat' | 'ask' = 'code') {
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
const _call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

describe('an answer cut off at the decode limit', () => {
  it('tells the user it was cut off', async () => {
    const s = await session();
    llama.script = [{ content: 'The three steps are: first, open the', doneReason: 'length' }];
    const evs = await run(s, 'explain');
    expect(notices(evs).join('\n')).toMatch(/limit|cut off|maxTokens/i);
  });

  it('says nothing about a reply that ended normally', async () => {
    const s = await session();
    llama.script = [{ content: 'All done.', doneReason: 'stop' }];
    expect(notices(await run(s, 'explain')).join('\n')).not.toMatch(/limit|cut off/i);
  });

  it('keeps the stored answer as the model wrote it', async () => {
    const s = await session();
    llama.script = [{ content: 'The three steps are: first, open the', doneReason: 'length' }];
    await run(s, 'explain');
    expect(s.conversation.view.messages.at(-1)?.content).toBe('The three steps are: first, open the');
  });
});

describe('a tool call written as text in a reply that hit the token limit', () => {
  it('runs a call whose JSON was complete', async () => {
    const s = await session();
    s.auto = true;
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    llama.script = [
      {
        content: '<tool_call>{"name":"read_file","arguments":{"path":"a.txt"}}</tool_call> and then I keep on writing',
        doneReason: 'length',
      },
      { content: 'ok' },
    ];
    await run(s, 'read a.txt');
    const sent = (llama.requests.at(-1) as { messages: { role: string; content: string }[] }).messages;
    expect(sent.find((m) => m.role === 'tool')?.content).toContain('hello');
  });
});

describe('/clear in code mode after midnight', () => {
  it("gives the new conversation today's date", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-03-01T12:00:00'));
      const s = await session();
      llama.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
      await run(s, 'hello');
      const { todayString } = await import('../src/clock');
      const before = todayString();
      vi.setSystemTime(new Date('2026-03-05T12:00:00'));
      // Mid-conversation the prompt stays byte-identical; the new date goes in the reminder.
      await run(s, 'still here');
      const system = (r: unknown) => (r as { messages: { role: string; content: string }[] }).messages[0].content;
      expect(system(llama.requests.at(-1))).toBe(system(llama.requests[0]));
      s.clear();
      await run(s, 'hello again');
      const sent = JSON.stringify((llama.requests.at(-1) as { messages: unknown }).messages);
      expect(sent).not.toContain(before);
      expect(sent).toContain(todayString());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the date in ask and chat mode', () => {
  type Sent = { messages: { role: string; content: string }[] };
  const sent = (r: unknown) => (r as Sent).messages;

  it.each(['chat', 'ask'] as const)('comes with each message and not in the prompt of %s mode', async (mode) => {
    const { todayString } = await import('../src/clock');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const [first, second] = ['2026-03-01T12:00:00', '2026-03-02T12:00:00'].map((t) => new Date(t));
      llama.script = [{ content: 'one' }, { content: 'two' }];
      vi.setSystemTime(first);
      await run(await session({}, mode), 'hello');
      vi.setSystemTime(second);
      await run(await session({}, mode), 'hello');
      const [before, after] = llama.requests.map(sent);
      expect(after[0]).toEqual(before[0]);
      expect(after[0]).toMatchObject({ role: 'system', content: expect.stringMatching(/date and time/) });
      expect(before.at(-1)?.content).toContain(`Current time: ${todayString(first)}`);
      expect(after.at(-1)?.content).toContain(`Current time: ${todayString(second)}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['chat', false],
    ['ask', false],
    ['code', true],
  ] as const)('past midnight, %s mode is reminded of the new date: %s', async (mode, reminded) => {
    const { todayString } = await import('../src/clock');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-03-01T23:50:00'));
      const s = await session({}, mode);
      llama.script = [{ content: 'one' }, { content: 'two' }];
      await run(s, 'hello');
      vi.setSystemTime(new Date('2026-03-02T00:10:00'));
      await run(s, 'still here');
      const message = sent(llama.requests.at(-1)).at(-1)?.content;
      expect(message?.includes(`Today is now ${todayString()}.`)).toBe(reminded);
      expect(message).toContain(todayString());
    } finally {
      vi.useRealTimers();
    }
  });
});
