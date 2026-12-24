import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { stripContext } from '../src/interaction/strip';
import { FakeOllama } from './fake-ollama';

/** takeJobNotices, scripted: the reminder asks for notices once per step, so `noticeAt` picks the step that gets one. */
const jobs = vi.hoisted(() => ({ asked: 0, noticeAt: -1 }));
vi.mock('../src/tools/shell', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/tools/shell')>()),
  takeJobNotices: () =>
    jobs.asked++ === jobs.noticeAt ? ['Background job #1 (`npm run dev`) exited with code 1.'] : [],
}));

const fake = new FakeOllama();

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  jobs.asked = 0;
  jobs.noticeAt = -1;
});

async function session() {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-plan-reminder-'));
  for (const name of 'abcdefgh') writeFileSync(join(cwd, `${name}.txt`), name);
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  return createSession({ config, mode: 'code', cwd, model: 'small' });
}

async function collect(gen: AsyncGenerator<AgentEvent>) {
  for await (const _ of gen);
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const read = (name: string) => call('read_file', { path: `${name}.txt` });

/** The reminder on each request's newest message (the only place one is written), or '' when it carries none. */
function reminders(): string[] {
  return fake.requests.map((r) => r.messages.at(-1)!.content.match(/<reminder>[\s\S]*<\/reminder>/)?.[0] ?? '');
}

describe('the plan reminder', () => {
  it('waits four steps after a plan call, and starts counting again at the next one', async () => {
    const s = await session();
    fake.script = [
      call('plan', { steps: ['read', 'edit', 'test'] }),
      read('a'),
      read('b'),
      read('c'),
      call('plan', { start: 2 }),
      read('d'),
      read('e'),
      read('f'),
      { content: 'done' },
    ];
    await collect(s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' }));
    const r = reminders();
    expect(r).toHaveLength(9);
    // Request 0 is the user's message (no plan yet); 1–3 follow the first plan call, whose own result shows the plan.
    expect(r.slice(0, 4)).toEqual(['', '', '', '']);
    expect(r[4]).toMatch(/Your plan[\s\S]*\[ \] 1\. read/);
    // 5–7 follow the second plan call; the fourth step after it shows the plan as that call left it.
    expect(r.slice(5, 8)).toEqual(['', '', '']);
    expect(r[8]).toMatch(/Your plan[\s\S]*\[x\] 1\. read\n\[>\] 2\. edit/);
    // Every request still extends the one before byte for byte: a reminder is only ever added to the newest message.
    for (let i = 1; i < fake.requests.length; i++) {
      const prev = fake.requests[i - 1].messages.map((m) => JSON.stringify(m));
      expect(fake.requests[i].messages.map((m) => JSON.stringify(m)).slice(0, prev.length)).toEqual(prev);
    }
  });

  it.each([
    ['Plan', call('Plan', { steps: ['read', 'edit'] })],
    ['functions.plan', call('functions.plan', { steps: ['read', 'edit'] })],
    ['call_tool', call('call_tool', { name: 'plan', arguments: { steps: ['read', 'edit'] } })],
    ['call_tool, in another case', call('call_tool', { name: 'Plan', arguments: { steps: ['read', 'edit'] } })],
  ])('waits after a plan call made as %s too (#480)', async (_as, planned) => {
    const s = await session();
    fake.script = [planned, read('a'), read('b'), read('c'), { content: 'done' }];
    await collect(s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' }));
    const r = reminders();
    expect(s.plan).toHaveLength(2);
    expect(r.slice(0, 4)).toEqual(['', '', '', '']);
    expect(r[4]).toMatch(/Your plan[\s\S]*\[ \] 1\. read/);
  });

  it.each(['cut </reminder> at the end', 'write\n\n<reminder> first'])(
    'is taken off a saved message whole when a step names its tag: %j (#490)',
    async (text) => {
      const s = await session();
      s.plan = [{ text, status: 'in_progress' }];
      fake.script = [read('a'), { content: 'done' }];
      await collect(s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' }));
      expect(reminders()[0]).toContain('reminder] ');
      expect(stripContext(s.conversation.view.messages[0].content)).toBe('go');
    },
  );

  it('reminds of an open plan at the start of the next turn', async () => {
    const s = await session();
    fake.script = [call('plan', { steps: ['read', 'edit'] }), { content: 'planned' }, { content: 'next' }];
    const signal = new AbortController().signal;
    await collect(s.run('plan it', { signal, approve: async () => 'yes' }));
    await collect(s.run('carry on', { signal, approve: async () => 'yes' }));
    const r = reminders();
    expect(r[1]).toBe('');
    expect(r[2]).toMatch(/Your plan[\s\S]*\[ \] 1\. read/);
  });

  it('still sends a job notice on the step right after a plan call', async () => {
    const s = await session();
    jobs.noticeAt = 1;
    fake.script = [call('plan', { steps: ['read', 'edit'] }), { content: 'done' }];
    await collect(s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' }));
    const r = reminders();
    expect(r[1]).toMatch(/Background job #1/);
    expect(r[1]).not.toMatch(/Your plan/);
  });

  it('still sends the plan mode reminder on every new message', async () => {
    const s = await session();
    s.planMode = true;
    fake.script = [read('a'), { content: 'looked' }];
    await collect(s.run('look', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(reminders()[0]).toMatch(/PLAN MODE/);
  });
});
