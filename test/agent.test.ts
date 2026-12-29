import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { trustProject } from '../src/settings';
import { FakeOllama } from './fake-ollama';
import { isRunInSandbox } from './own-sandbox';

const fake = new FakeOllama();
let host = '';

beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-test-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
  host = fake.host;
});
afterAll(() => fake.close());
// idle() first: a request an aborted turn left on its way must not take this test's first scripted reply (#123).
beforeEach(async () => {
  await fake.idle();
  fake.reset();
});

async function session(mode: 'code' | 'chat', patch: Partial<Config> = {}) {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host,
    grounding: 'off',
    checkpoints: false,
    // These tests are about the handover; a consult (the default) is test/consult.test.ts's.
    escalation: 'handover',
    ...patch,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  return createSession({ config, mode, cwd, model: 'small' });
}

function testProfile() {
  const sections = {
    identity: 'Sam, a nurse.',
    work: 'Writes TypeScript.',
    preferences: 'Short answers.',
    people: 'Pepper the beagle.',
    routines: '',
    goals: '',
  };
  return { sections, builtAt: Date.now(), fromEvents: 0 };
}

/** Remove a stored profile so the next test starts without one. */
async function clearProfileAsync() {
  const { getDb } = await import('../src/store/db');
  getDb().exec('DELETE FROM memory_profile');
}
const clearProfile = () => clearProfileAsync();

async function collect(gen: AsyncGenerator<AgentEvent>) {
  const evs: AgentEvent[] = [];
  for await (const e of gen) evs.push(e);
  return evs;
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

/** An approve callback that always gives `answer`, first passing the request to `seen` (to count or record it). */
function answering(answer: ApprovalAnswer, seen: (r: ApprovalRequest) => void) {
  return async (r: ApprovalRequest) => {
    seen(r);
    return answer;
  };
}

describe('agent loop', () => {
  it('runs tools and feeds results back', async () => {
    const s = await session('code');
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    fake.script = [call('read_file', { path: 'a.txt' }), { content: 'It says hello.' }];
    const evs = await collect(
      s.run('what is in a.txt?', { signal: new AbortController().signal, approve: async () => 'yes' }),
    );
    expect(evs.some((e) => e.type === 'tool_end' && e.name === 'read_file' && !e.result.isError)).toBe(true);
    expect(fake.requests[1].messages.at(-1)).toMatchObject({ role: 'tool' });
    expect(fake.requests[1].messages.at(-1)!.content).toContain('hello');
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'It says hello.' });
  });

  it('says how much of each request is new to the server', async () => {
    const s = await session('code');
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    fake.script = [call('read_file', { path: 'a.txt' }), { content: 'done' }];
    const evs = await collect(
      s.run('read a.txt', { signal: new AbortController().signal, approve: async () => 'yes' }),
    );
    const reqs = evs.filter((e): e is Extract<AgentEvent, { type: 'request' }> => e.type === 'request');
    expect(reqs).toHaveLength(2);
    expect(reqs[0].newTokens).toBe(reqs[0].promptTokens); // nothing seen yet
    expect(reqs[1].promptTokens).toBeGreaterThan(reqs[0].promptTokens);
    expect(reqs[1].newTokens).toBeLessThan(reqs[1].promptTokens / 2); // only the tool call and result are new
  });

  it.each([
    ['Read', { file_path: 'a.txt' }],
    ['Read_File', { path: 'a.txt' }],
    ['functions.read_file', { path: 'a.txt' }],
    ['call_tool', { name: 'read_file', arguments: { path: 'a.txt' } }],
  ])('marks a re-read as unchanged when the first read was made as %s (#480)', async (name, args) => {
    const s = await session('code');
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    const again = call('read_file', { path: 'a.txt' });
    fake.script = [call(name, args), again, { content: 'ok' }];
    const evs = await collect(
      s.run('read a.txt', { signal: new AbortController().signal, approve: async () => 'yes' }),
    );
    const out = evs.flatMap((e) => (e.type === 'tool_end' && e.name === 'read_file' ? [e.result.output] : []));
    expect(out[0]).toMatch(/^1│hello/);
    expect(out[1]).toMatch(/^\(unchanged since you last read it\)\n[\s\S]*hello/);
  });

  it('marks a small re-read as unchanged, and reads the new text after it changes', async () => {
    const s = await session('code');
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    const ends = (evs: AgentEvent[]) =>
      evs.flatMap((e) => (e.type === 'tool_end' && e.name === 'read_file' ? [e.result.output] : []));
    fake.script = [call('read_file', { path: 'a.txt' }), call('read_file', { path: 'a.txt' }), { content: 'ok' }];
    let out = ends(
      await collect(s.run('read a.txt twice', { signal: new AbortController().signal, approve: async () => 'yes' })),
    );
    expect(out[0]).toContain('hello');
    expect(out[1]).toMatch(/^\(unchanged since you last read it\)\n[\s\S]*hello/);
    writeFileSync(join(s.cwd, 'a.txt'), 'changed');
    fake.script = [call('read_file', { path: 'a.txt' }), { content: 'ok' }];
    out = ends(
      await collect(s.run('read it again', { signal: new AbortController().signal, approve: async () => 'yes' })),
    );
    expect(out[0]).toContain('changed');
  });

  it('asks before writing unless auto mode, and honours "no"', async () => {
    const s = await session('code');
    let asked = 0;
    fake.script = [call('write_file', { path: 'x.txt', content: 'x' })];
    await collect(s.run('make x', { signal: new AbortController().signal, approve: answering('no', () => asked++) }));
    expect(asked).toBe(1);
    expect(() => readFileSync(join(s.cwd, 'x.txt'))).toThrow();

    s.auto = true;
    fake.script = [call('write_file', { path: 'x.txt', content: 'x' }), { content: 'ok' }];
    await collect(s.run('make x', { signal: new AbortController().signal, approve: answering('yes', () => asked++) }));
    expect(asked).toBe(1); // auto mode didn't ask
    expect(readFileSync(join(s.cwd, 'x.txt'), 'utf8')).toBe('x');
  });

  it('runs the command as the user edited it, and tells the model', async () => {
    const s = await session('code', { sandbox: false });
    fake.script = [call('run_command', { command: 'node -e "console.log(1+1)"' }), { content: 'ok' }];
    const evs = await collect(
      s.run('run it', {
        signal: new AbortController().signal,
        approve: async () => ({ edit: { command: 'echo edited' } }),
      }),
    );
    const end = evs.find((e): e is Extract<AgentEvent, { type: 'tool_end' }> => e.type === 'tool_end');
    expect(end?.label).toBe('echo edited');
    expect(end?.result.output).toContain('edited');
    const result = s.conversation.view.messages.find((m) => m.role === 'tool');
    expect(result?.content).toContain('[The user edited this call before running it: {"command":"echo edited"}]');
    expect(result?.content).not.toContain('\n2');
  });

  it.each([
    ['a value the tool doesn’t take', { command: 5 }, 'command: '],
    ['an argument the tool doesn’t have', { cmd: 'echo edited' }, 'run_command has no argument named cmd'],
    ['a layer round the arguments', { arguments: { command: 'echo edited' } }, 'no argument named arguments'],
    ['nothing at all', {}, 'the change is empty'],
    ['a change that is missing', undefined as never, 'the change is empty'],
  ])('runs neither the command nor the edit when the user changed it to %s, and goes on', async (_what, edit, why) => {
    const s = await session('code', { sandbox: false });
    const first = call('run_command', { command: 'echo one > ran.txt' });
    fake.script = [first, first, { content: 'ok' }];
    const asked: ApprovalRequest[] = [];
    const approve = async (r: ApprovalRequest): Promise<ApprovalAnswer> => (asked.push(r) === 1 ? { edit } : 'no');
    const evs = await collect(s.run('run it', { signal: new AbortController().signal, approve }));

    expect(() => readFileSync(join(s.cwd, 'ran.txt'))).toThrow();
    expect(evs.some((e) => e.type === 'tool_start')).toBe(false);
    // Nothing is remembered: the same command asks again, with every answer it had.
    expect([...s.allowed]).toEqual([]);
    expect(asked.map((r) => r.rule)).toEqual([asked[0].rule, asked[0].rule]);
    const end = evs.find((e) => e.type === 'tool_end');
    expect(end).toMatchObject({ label: 'echo one > ran.txt', result: { isError: true } });
    expect(evs.flatMap((e) => (e.type === 'notice' ? [e.text] : [])).join('\n')).toContain(why);
    const told = String(fake.requests[1].messages.at(-1)?.content);
    for (const words of [why, 'The user changed this run_command call', JSON.stringify(edit ?? {}), 'This is not a no'])
      expect(told).toContain(words);
    expect(told).not.toContain('declined');
  });

  it('says only that the call was stopped when the turn is stopped as a change that can’t be used comes in', async () => {
    const s = await session('code', { sandbox: false });
    fake.script = [call('run_command', { command: 'echo one > ran.txt' })];
    const stop = new AbortController();
    const approve = async (): Promise<ApprovalAnswer> => {
      stop.abort();
      return { edit: { command: 5 } };
    };
    const evs = await collect(s.run('run it', { signal: stop.signal, approve }));
    expect(existsSync(join(s.cwd, 'ran.txt'))).toBe(false);
    expect(evs.find((e) => e.type === 'tool_end')).toMatchObject({ result: { summary: 'interrupted' } });
    expect(evs.flatMap((e) => (e.type === 'notice' ? [e.text] : [])).join('\n')).not.toContain('goes on with the task');
  });

  it('runs neither in auto mode, where a command still asks', async () => {
    const s = await session('code', { sandbox: false });
    s.auto = true;
    writeFileSync(join(s.cwd, 'keep.txt'), 'kept');
    fake.script = [call('run_command', { command: 'rm -rf keep.txt' }), { content: 'ok' }];
    await collect(
      s.run('clean', { signal: new AbortController().signal, approve: async () => ({ edit: { command: null } }) }),
    );
    expect(readFileSync(join(s.cwd, 'keep.txt'), 'utf8')).toBe('kept');
    expect(fake.requests).toHaveLength(2);
  });

  it('always asks for dangerous commands, even in auto mode', async () => {
    const s = await session('code');
    s.auto = true;
    let reason = '';
    fake.script = [call('run_command', { command: 'rm -rf build' }), { content: 'ok' }];
    await collect(
      s.run('clean', {
        signal: new AbortController().signal,
        approve: answering('no', (r) => (reason = r.reason ?? '')),
      }),
    );
    expect(reason).toMatch(/delete/);
  });

  it('recovers tool calls written as text', async () => {
    const s = await session('code');
    writeFileSync(join(s.cwd, 'b.txt'), 'bee');
    fake.script = [
      { content: '<tool_call>{"name": "read_file", "arguments": {"path": "b.txt"}}</tool_call>' },
      { content: 'bee!' },
    ];
    const evs = await collect(s.run('read b', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(evs.some((e) => e.type === 'tool_end' && e.name === 'read_file')).toBe(true);
  });

  it('asks before a recovered call it would run unasked in auto mode, and runs a native one unasked', async () => {
    const asked: string[] = [];
    const approve = async (req: { tool: { name: string }; reason?: string }) => {
      asked.push(`${req.tool.name}: ${req.reason ?? ''}`);
      return 'yes' as const;
    };
    const s = await session('code');
    s.auto = true;
    fake.script = [
      { content: '<tool_call>{"name": "write_file", "arguments": {"path": "a.txt", "content": "x"}}</tool_call>' },
      call('write_file', { path: 'b.txt', content: 'y' }),
      { content: 'done' },
    ];
    await collect(s.run('write two', { signal: new AbortController().signal, approve: approve as never }));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^write_file: .*as text/);
    expect(existsSync(join(s.cwd, 'a.txt')) && existsSync(join(s.cwd, 'b.txt'))).toBe(true);
  });

  it('counts recovered calls as steps toward maxSteps', async () => {
    const s = await session('code', { maxSteps: 2 });
    writeFileSync(join(s.cwd, 'b.txt'), 'bee');
    const text = { content: '<tool_call>{"name": "read_file", "arguments": {"path": "b.txt"}}</tool_call>' };
    fake.script = [text, { content: text.content.replace('b.txt', './b.txt') }, text, { content: 'never' }];
    await collect(s.run('loop', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(fake.requests.length).toBeLessThanOrEqual(3);
  });

  it('escalates to the heavy model after repeated failures, then hands back', async () => {
    const s = await session('code', { escalateAfter: 2 });
    fake.script = [
      call('read_file', { path: 'nope1' }),
      call('read_file', { path: 'nope2' }),
      { content: 'fixed by the big one' },
    ];
    const evs = await collect(s.run('do it', { signal: new AbortController().signal, approve: async () => 'yes' }));
    const esc = evs.find((e) => e.type === 'escalated');
    expect(esc).toMatchObject({ from: 'small', to: 'big' });
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'small', 'big']);
    expect(s.model).toBe('small');
  });

  it('retries an empty reply on the heavy model', async () => {
    const s = await session('chat', { escalateAfter: 3 });
    fake.script = [{ content: '' }, { content: 'here you go' }];
    const evs = await collect(s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(evs.some((e) => e.type === 'escalated')).toBe(true);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ content: 'here you go' });
    expect(evs.some((e) => e.type === 'notice' && /empty reply/.test(e.text))).toBe(false);
  });

  it('takes an empty reply back without touching what was sent: the retry carries the reminder once', async () => {
    const s = await session('code', { escalateAfter: 3 });
    s.planMode = true;
    fake.script = [{ content: '' }, { content: 'here is what I found' }];
    const lineage = s.conversation.view.lineage;
    const evs = await collect(
      s.run('look around', { signal: new AbortController().signal, approve: async () => 'yes' }),
    );
    expect(evs.some((e) => e.type === 'escalated')).toBe(true);
    const retry = fake.requests.at(-1)!;
    expect(retry.model).toBe('big');
    expect(retry.messages.at(-1)!.content.split('PLAN MODE (read-only)')).toHaveLength(2);
    // The dropped reply was never sent: the conversation's lineage, and so the cached prefix, stand.
    expect(s.conversation.view.lineage).toBe(lineage);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ content: 'here is what I found' });
  });

  it('says why the turn ended when every reply was empty, and keeps no empty message', async () => {
    const s = await session('chat', { escalateAfter: 3 });
    fake.script = [{ content: '' }, { content: '' }, { content: '' }];
    const evs = await collect(s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(evs.some((e) => e.type === 'escalated')).toBe(true);
    expect(evs.some((e) => e.type === 'notice' && /empty reply/.test(e.text))).toBe(true);
    expect(
      s.conversation.view.messages.some((m) => m.role === 'assistant' && !m.content.trim() && !m.tool_calls?.length),
    ).toBe(false);
  });

  it('says why the turn ended on an empty reply when no heavy model is set', async () => {
    const s = await session('chat', { escalateAfter: 3 });
    (s as unknown as { config: Config }).config.models.heavy = '';
    fake.script = [{ content: '' }];
    const evs = await collect(s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' }));
    const notice = evs.find((e) => e.type === 'notice' && /empty reply/.test(e.text));
    expect(notice).toMatchObject({ type: 'notice', text: expect.stringContaining('models.heavy') });
  });

  it('says how to install the heavy model when an empty reply can not be retried on it', async () => {
    const s = await session('chat', { escalateAfter: 3 });
    (s as unknown as { config: Config }).config.models.heavy = 'not-pulled';
    fake.script = [{ content: '' }];
    const evs = await collect(s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' }));
    const notice = evs.find((e) => e.type === 'notice' && /empty reply/.test(e.text));
    expect(notice).toMatchObject({ type: 'notice', text: expect.stringContaining('ollama pull not-pulled') });
  });

  it('stops repeated identical calls', async () => {
    const s = await session('code', { escalateAfter: 0 });
    writeFileSync(join(s.cwd, 'c.txt'), 'c');
    fake.script = [
      call('read_file', { path: 'c.txt' }),
      call('read_file', { path: 'c.txt' }),
      call('read_file', { path: 'c.txt' }),
      { content: 'ok' },
    ];
    const evs = await collect(s.run('read', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(evs.some((e) => e.type === 'notice' && /repeated/.test(e.text))).toBe(true);
  });

  it('records an interrupted reply so the next turn is well-formed', async () => {
    const s = await session('chat');
    fake.script = [{ content: 'one two three four five six seven eight nine ten', delayMs: 40 }];
    const ac = new AbortController();
    // Stopped by the reply's first word, not by a timer: on a slow run a timer went off before the reply had begun.
    const untilFirstWord = async () => {
      for await (const e of s.run('count', { signal: ac.signal, approve: async () => 'yes' }))
        if (e.type === 'text') ac.abort();
    };
    await expect(untilFirstWord()).rejects.toThrow();
    const last = s.conversation.view.messages.at(-1)!;
    expect(last.role).toBe('assistant');
    expect(last.content).toMatch(/Interrupted/);
  });

  it('checkpoints and rewinds the project', async () => {
    const s = await session('code', { checkpoints: true });
    writeFileSync(join(s.cwd, 'keep.txt'), 'v1');
    fake.script = [
      call('read_file', { path: 'keep.txt' }), // write_file replaces only what the model has seen (#446)
      call('write_file', { path: 'keep.txt', content: 'v2' }),
      call('write_file', { path: 'new.txt', content: 'n' }),
      { content: 'ok' },
    ];
    s.auto = true;
    await collect(s.run('change things', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(readFileSync(join(s.cwd, 'keep.txt'), 'utf8')).toBe('v2');
    const cp = (await s.history.checkpoints())[0];
    const { changed } = await s.history.restore(cp);
    expect(changed.length).toBe(2);
    expect(readFileSync(join(s.cwd, 'keep.txt'), 'utf8')).toBe('v1');
    expect(() => readFileSync(join(s.cwd, 'new.txt'))).toThrow();
  });

  it('a rewind brings back a gitignored file that write_file changed (#49)', async () => {
    const s = await session('code', { checkpoints: true });
    writeFileSync(join(s.cwd, '.gitignore'), 'local.cfg\n');
    writeFileSync(join(s.cwd, 'local.cfg'), 'v1');
    fake.script = [
      call('read_file', { path: 'local.cfg' }),
      call('write_file', { path: 'local.cfg', content: 'v2' }),
      { content: 'ok' },
    ];
    s.auto = true;
    await collect(s.run('change it', { signal: new AbortController().signal, approve: async () => 'yes' }));
    await s.history.endTurn();
    await s.history.restore((await s.history.checkpoints())[0]);
    expect(readFileSync(join(s.cwd, 'local.cfg'), 'utf8')).toBe('v1');
  });

  it.skipIf(isRunInSandbox)(
    "counts the turn's tool writes as quail's, so a rewind restores them without asking (#105)",
    async () => {
      const s = await session('code', { checkpoints: true });
      writeFileSync(join(s.cwd, 'keep.txt'), 'v1');
      fake.script = [
        call('read_file', { path: 'keep.txt' }), // write_file replaces only what the model has seen (#446)
        call('write_file', { path: 'keep.txt', content: 'v2' }),
        call('run_command', { command: 'echo made > made.txt' }),
        { content: 'ok' },
      ];
      s.auto = true;
      await collect(s.run('change things', { signal: new AbortController().signal, approve: async () => 'yes' }));
      await s.history.endTurn();
      const plan = await s.history.planRestore((await s.history.checkpoints())[0]);
      expect(plan.changed.length).toBe(2);
      expect(plan.conflicts).toEqual([]);
    },
  );

  it("counts a subagent's writes as quail's when the turn is stopped while the subagent still works", async () => {
    const s = await session('code', { checkpoints: true });
    s.auto = true;
    fake.script = [
      call('task', { task: 'write x.txt', agent: 'general' }),
      call('write_file', { path: 'x.txt', content: 'x' }),
      { hang: true }, // the subagent's next step never answers: the owner presses Esc
    ];
    const stop = new AbortController();
    const running = collect(s.run('go', { signal: stop.signal, approve: async () => 'yes' }));
    const deadline = Date.now() + 10_000;
    while (fake.requests.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(join(s.cwd, 'x.txt'))).toBe(true);
    stop.abort();
    await expect(running).rejects.toThrow('Interrupted'); // the subagent's aborted request travels up the task call
    await s.history.checkpoints(); // the turn settled its checkpoint itself; a second settle would record the whole disk
    const plan = await s.history.planRestore((await s.history.checkpoints())[0]);
    expect(plan.changed.map((line) => line.split('\t').at(-1))).toEqual(['x.txt']);
    expect(plan.conflicts).toEqual([]);
  });
});

const yes = async () => 'yes' as const;
const sig = () => new AbortController().signal;

describe('a reply cut off at the token limit', () => {
  const cutOff = (calls: { function: { name: string; arguments: Record<string, unknown> } }[]) => ({
    tool_calls: calls,
    doneReason: 'length',
  });

  it('does not run the cut-off call, tells the model to write in parts, and notices the human', async () => {
    const s = await session('code');
    fake.script = [
      cutOff([{ function: { name: 'write_file', arguments: { path: 'big.txt', content: 'x' } } }]),
      { content: 'ok' },
    ];
    const evs = await collect(s.run('make big.txt', { signal: sig(), approve: yes }));
    expect(existsSync(join(s.cwd, 'big.txt'))).toBe(false);
    expect(fake.requests[1].messages.at(-1)!.content).toContain('cut off');
    // Ollama hands over parsed calls, so nothing is salvaged: the model is told to write the file in parts.
    expect(fake.requests[1].messages.at(-1)!.content).toContain('write_file and append: true');
    const notice = evs.find((e) => e.type === 'notice' && /token limit/.test(e.text));
    expect(notice).toMatchObject({ type: 'notice', text: expect.stringContaining('watchdog.maxTokens') });
  });

  it('runs the calls before the cut-off one, and not the cut-off one', async () => {
    const s = await session('code');
    fake.script = [
      cutOff([
        { function: { name: 'write_file', arguments: { path: 'first.txt', content: 'a' } } },
        { function: { name: 'write_file', arguments: { path: 'big.txt', content: 'x' } } },
      ]),
      { content: 'ok' },
    ];
    await collect(s.run('make two files', { signal: sig(), approve: yes }));
    expect(readFileSync(join(s.cwd, 'first.txt'), 'utf8')).toBe('a');
    expect(existsSync(join(s.cwd, 'big.txt'))).toBe(false);
  });

  it('runs a call from a reply that ended normally', async () => {
    const s = await session('code');
    fake.script = [call('write_file', { path: 'big.txt', content: 'x' }), { content: 'ok' }];
    await collect(s.run('make big.txt', { signal: sig(), approve: yes }));
    expect(readFileSync(join(s.cwd, 'big.txt'), 'utf8')).toBe('x');
  });
});

describe('plan mode', () => {
  it('refuses edits, then switches to auto with the approved plan', async () => {
    const s = await session('code');
    s.planMode = true;
    let asked: string | undefined;
    fake.script = [
      call('write_file', { path: 'a.txt', content: 'a' }),
      call('exit_plan', { plan: 'Goal: add a.txt\n1. Create a.txt\n2. Check it' }),
      call('write_file', { path: 'a.txt', content: 'a' }),
      { content: 'done' },
    ];
    const evs = await collect(
      s.run('add a file', { signal: sig(), approve: answering('always', (r) => (asked = r.tool.name)) }),
    );
    expect(evs.find((e) => e.type === 'tool_end' && e.name === 'write_file')).toMatchObject({
      result: { summary: 'plan mode: read-only' },
    });
    expect(asked).toBe('exit_plan'); // the later write didn't ask: auto mode
    expect(s.planMode).toBe(false);
    expect(s.auto).toBe(true);
    expect(s.plan.map((p) => p.text)).toEqual(['Create a.txt', 'Check it']);
    expect(readFileSync(join(s.cwd, 'a.txt'), 'utf8')).toBe('a');
    // Plan mode refuses writes but never changes the tool list: it is part of the cached prefix.
    const names = (i: number) => fake.requests[i].tools!.map((t) => t.function.name);
    expect(names(0)).toContain('exit_plan');
    expect(names(0)).toContain('write_file');
    expect(names(3)).toEqual(names(0));
    expect(fake.requests[0].messages.at(-1)!.content).toMatch(/PLAN MODE/);
    expect(fake.requests[3].messages.map((m) => m.content).join('\n')).toMatch(/\[>\] 1\. Create a\.txt/);
  });

  it('plan feedback keeps planning', async () => {
    const s = await session('code');
    s.planMode = true;
    fake.script = [call('exit_plan', { plan: '1. x' }), { content: 'ok, revising' }];
    await collect(s.run('do it', { signal: sig(), approve: async () => ({ feedback: 'also do y' }) }));
    expect(s.planMode).toBe(true);
    expect(fake.requests[1].messages.find((m) => m.role === 'tool')!.content).toMatch(/also do y/);
  });
});

describe('plan mode with a text plan', () => {
  it('offers a plan written as text for approval', async () => {
    const s = await session('code');
    s.planMode = true;
    let asked = '';
    fake.script = [
      { content: 'Plan:\n1. Edit math.js\n2. Run the tests' },
      call('plan', { done: 1 }),
      { content: 'done' },
    ];
    await collect(s.run('fix it', { signal: sig(), approve: answering('yes', (r) => (asked = r.tool.name)) }));
    expect(asked).toBe('exit_plan');
    expect(s.planMode).toBe(false);
    expect(s.auto).toBe(false);
    expect(s.plan.map((p) => p.status)).toEqual(['done', 'in_progress']);
    expect(fake.requests[1].messages.at(-1)!.content).toMatch(/^\[plan approved\][\s\S]*<reminder>/);
  });
  it('does not offer an answer with bullet points as a plan', async () => {
    const s = await session('code');
    s.planMode = true;
    let asked = '';
    fake.script = [{ content: "It's in two places:\n- settings.ts holds the rules\n- config.ts holds defaults" }];
    await collect(
      s.run('where are the rules?', { signal: sig(), approve: answering('yes', (r) => (asked = r.tool.name)) }),
    );
    expect(asked).toBe('');
    expect(s.planMode).toBe(true);
    expect(s.plan).toEqual([]);
  });
  it('still offers a numbered two-step reply as a plan', async () => {
    const s = await session('code');
    s.planMode = true;
    let asked = '';
    fake.script = [{ content: '1. Edit settings.ts\n2. Run the tests' }];
    await collect(s.run('fix it', { signal: sig(), approve: answering('yes', (r) => (asked = r.tool.name)) }));
    expect(asked).toBe('exit_plan');
    expect(s.planMode).toBe(false);
  });
});

describe('plan tool', () => {
  it('tracks progress and reminds the model', async () => {
    const s = await session('code');
    fake.script = [call('plan', { steps: ['read', 'edit', 'test'] }), call('plan', { done: 1 }), { content: 'ok' }];
    const evs = await collect(s.run('go', { signal: sig(), approve: yes }));
    expect(evs.filter((e) => e.type === 'plan').length).toBe(2);
    expect(s.plan.map((p) => p.status)).toEqual(['done', 'in_progress', 'pending']);
    // The call's own result shows the plan; the reminder waits a few steps (test/plan-reminder.test.ts).
    expect(fake.requests[2].messages.at(-1)!.content).toMatch(/^\[x\] 1\. read/);
    expect(fake.requests[2].messages.at(-1)!.content).not.toMatch(/<reminder>/);
    // Reminders are written into the history once, so every request extends the previous one byte for byte
    // (model servers can reuse their cached prefix).
    for (let i = 1; i < fake.requests.length; i++) {
      const prev = fake.requests[i - 1].messages.map((m) => JSON.stringify(m));
      const cur = fake.requests[i].messages.map((m) => JSON.stringify(m));
      expect(cur.slice(0, prev.length)).toEqual(prev);
    }
  });
});

describe('permissions', () => {
  it('deny rules block, allow rules skip the prompt', async () => {
    const s = await session('code', {
      permissions: {
        allow: ['write_file(ok/**)'],
        deny: ['run_command(git push*)'],
        ask: [],
        askNetworkAfterSecrets: true,
      },
    });
    let asked = 0;
    fake.script = [
      call('run_command', { command: 'git push origin main' }),
      call('write_file', { path: 'ok/a.txt', content: 'a' }),
      { content: 'ok' },
    ];
    const evs = await collect(s.run('go', { signal: sig(), approve: answering('yes', () => asked++) }));
    expect(evs.find((e) => e.type === 'tool_end' && e.name === 'run_command')).toMatchObject({
      result: { summary: 'blocked by permissions' },
    });
    expect(asked).toBe(0);
    expect(readFileSync(join(s.cwd, 'ok/a.txt'), 'utf8')).toBe('a');
  });

  it('"always allow in this project" saves a rule', async () => {
    const s = await session('code');
    let rule: string | undefined;
    let asked = 0;
    fake.script = [call('run_command', { command: 'npm run build' }), { content: 'ok' }];
    const approve = answering('project', (r) => {
      rule = r.rule;
      asked++;
    });
    await collect(s.run('build', { signal: sig(), approve }));
    expect(rule).toBe('run_command(npm run*)');
    const { loadSettings } = await import('../src/settings');
    expect(loadSettings(s.config, s.cwd).rules.allow).toContain('run_command(npm run*)');
    fake.script = [call('run_command', { command: 'npm run lint' }), { content: 'ok' }];
    await collect(s.run('lint', { signal: sig(), approve: answering('yes', () => asked++) }));
    expect(asked).toBe(1);
  });

  it('"don\'t ask again this session" for a command allows the command it names, not every command', async () => {
    const s = await session('code');
    const asked: string[] = [];
    const approve = (answer: ApprovalAnswer) => answering(answer, (r) => asked.push(String(r.args.command)));
    fake.script = [call('run_command', { command: 'npm run build' }), { content: 'ok' }];
    await collect(s.run('build', { signal: sig(), approve: approve('always') }));
    // The session remembers the pattern its label named (`npm run`), as the project answer would, and only for now.
    expect([...s.allowed]).toEqual(['run_command(npm run*)']);
    const { loadSettings } = await import('../src/settings');
    expect(loadSettings(s.config, s.cwd).rules.allow).not.toContain('run_command(npm run*)');
    fake.script = [
      call('run_command', { command: 'npm run lint' }),
      call('run_command', { command: 'touch made.txt' }),
      call('run_command', { command: 'rm -rf x' }),
      call('run_command', { command: 'npm run lint && touch also.txt' }),
      { content: 'ok' },
    ];
    await collect(s.run('go on', { signal: sig(), approve: approve('no') }));
    // `no` stops the turn, so each later command is its own turn: run the rest one at a time.
    expect(asked).toEqual(['npm run build', 'touch made.txt']);
    for (const command of ['rm -rf x', 'npm run lint && touch also.txt']) {
      fake.script = [call('run_command', { command }), { content: 'ok' }];
      await collect(s.run('go on', { signal: sig(), approve: approve('no') }));
    }
    expect(asked).toEqual(['npm run build', 'touch made.txt', 'rm -rf x', 'npm run lint && touch also.txt']);
  });

  it('"don\'t ask again this session" for a command with no pattern to name remembers nothing', async () => {
    // The answer is never offered for such a command; one that arrives anyway must not grant the whole tool.
    const s = await session('code');
    fake.script = [call('run_command', { command: 'touch a.txt && touch b.txt' }), { content: 'ok' }];
    await collect(s.run('go', { signal: sig(), approve: answering('always', () => {}) }));
    expect(s.allowed.size).toBe(0);
  });

  it('"don\'t ask again this session" for another tool still covers the whole tool', async () => {
    const s = await session('code');
    let asked = 0;
    fake.script = [
      call('write_file', { path: 'a.txt', content: 'a' }),
      call('write_file', { path: 'b.txt', content: 'b' }),
      { content: 'ok' },
    ];
    await collect(s.run('go', { signal: sig(), approve: answering('always', () => asked++) }));
    expect(asked).toBe(1);
    expect([...s.allowed]).toEqual(['write_file']);
  });
});

describe('checks and hooks', () => {
  it.skipIf(isRunInSandbox)('verify sends a failing turn back to the model', async () => {
    const s = await session('code', {
      checks: { verify: 'test -f ok.txt', afterEdit: '', maxRounds: 2, auto: 'off', lspDiagnostics: false },
    });
    s.auto = true;
    fake.script = [
      call('write_file', { path: 'x.txt', content: 'x' }),
      { content: 'done' },
      call('write_file', { path: 'ok.txt', content: 'k' }),
      { content: 'really done' },
    ];
    const evs = await collect(s.run('go', { signal: sig(), approve: yes }));
    const checks = evs.filter((e) => e.type === 'tool_end' && e.name === 'check');
    expect(checks.map((c) => (c as { result: { isError?: boolean } }).result.isError)).toEqual([true, false]);
    expect(
      s.conversation.view.messages.some((m) => m.role === 'user' && m.content.startsWith('[automatic check]')),
    ).toBe(true);
    expect(s.conversation.view.messages.at(-1)!.content).toBe('really done');
  });

  it('afterEdit failures are appended to the edit result', async () => {
    const s = await session('code', {
      checks: {
        verify: '',
        afterEdit: 'echo type error >&2; exit 1',
        maxRounds: 2,
        auto: 'off',
        lspDiagnostics: false,
      },
    });
    s.auto = true;
    fake.script = [call('write_file', { path: 'x.txt', content: 'x' }), { content: 'ok' }];
    const evs = await collect(s.run('go', { signal: sig(), approve: yes }));
    expect(fake.requests[1].messages.at(-1)!.content).toMatch(/automatic check[\s\S]*type error/);
    // The file was written, so the clients draw the call as a warning rather than a failure.
    expect(evs.find((e) => e.type === 'tool_end' && e.name === 'write_file')).toMatchObject({
      result: { summary: expect.stringMatching(/check failed$/), warning: true },
    });
  });

  it.skipIf(isRunInSandbox)('PreToolUse exit 2 blocks the call; PostToolUse gets the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-hook-'));
    const log = join(dir, 'log');
    const s = await session('code', {
      hooks: [
        { event: 'PreToolUse', match: 'run_command', command: 'echo "no commands today" >&2; exit 2' },
        { event: 'PostToolUse', match: 'write_file|edit_file', command: `echo "$QUAIL_TOOL $QUAIL_FILE" >> ${log}` },
      ],
    });
    s.auto = true;
    fake.script = [
      call('run_command', { command: 'ls' }),
      call('write_file', { path: 'h.txt', content: 'h' }),
      { content: 'ok' },
    ];
    const evs = await collect(s.run('go', { signal: sig(), approve: yes }));
    expect(evs.find((e) => e.type === 'tool_end' && e.name === 'run_command')).toMatchObject({
      result: { summary: 'blocked by hook' },
    });
    expect(fake.requests[1].messages.at(-1)!.content).toMatch(/no commands today/);
    expect(readFileSync(log, 'utf8')).toMatch(/write_file .*h\.txt/);
  });

  it.skipIf(isRunInSandbox)(
    'esc while a PreToolUse hook runs stops the call before it writes',
    async () => {
      // The hook says that it runs: esc after a fixed time can come before the model has even asked for the call.
      const s = await session('code', {
        hooks: [{ event: 'PreToolUse', command: 'touch hook-started; sleep 5; touch hook-finished' }],
      });
      s.auto = true;
      fake.script = [call('write_file', { path: 'late.txt', content: 'x' }), { content: 'ok' }];
      const wrote = (name: string) => existsSync(join(s.cwd, name));
      const ac = new AbortController();
      const turn = collect(s.run('go', { signal: ac.signal, approve: yes }));
      await vi.waitFor(() => expect(wrote('hook-started')).toBe(true), { timeout: 10_000 });
      ac.abort();
      await turn;
      expect(wrote('late.txt')).toBe(false);
      expect(wrote('hook-finished')).toBe(false); // stopped, not waited for
      expect(fake.requests).toHaveLength(1);
    },
    15_000,
  );

  it('a PreToolUse hook that finishes normally still lets the call run', async () => {
    const s = await session('code', { hooks: [{ event: 'PreToolUse', command: 'true' }] });
    s.auto = true;
    fake.script = [call('write_file', { path: 'ok.txt', content: 'x' }), { content: 'ok' }];
    await collect(s.run('go', { signal: sig(), approve: yes }));
    expect(existsSync(join(s.cwd, 'ok.txt'))).toBe(true);
  });

  it('a Stop hook can send the model back once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-stop-'));
    const flag = join(dir, 'flag');
    const s = await session('code', {
      hooks: [{ event: 'Stop', command: `test -f ${flag} || { touch ${flag}; echo "write a summary" >&2; exit 2; }` }],
    });
    fake.script = [{ content: 'done' }, { content: 'summary: done' }];
    await collect(s.run('go', { signal: sig(), approve: yes }));
    expect(fake.requests.length).toBe(2);
    expect(fake.requests[1].messages.at(-1)!.content).toMatch(/write a summary/);
  });
});

describe('subagents', () => {
  it('starts from the parent’s cached prefix, restricts tools by refusal, and returns a structured report', async () => {
    const s = await session('code');
    writeFileSync(join(s.cwd, 'secret.txt'), 'the answer is 42');
    fake.responder = (r) =>
      r.messages.at(-1)!.content.startsWith('[report]')
        ? { content: '{"conclusion":"The answer is 42","evidence":["secret.txt:1 says so"],"files":["secret.txt"]}' }
        : undefined;
    fake.script = [
      call('task', { task: 'find the answer', agent: 'explore' }),
      call('write_file', { path: 'x.txt', content: 'no' }),
      call('read_file', { path: 'secret.txt' }),
      { content: 'The answer is 42 (secret.txt:1).' },
      { content: 'It is 42.' },
    ];
    const evs = await collect(s.run('what is the answer?', { signal: sig(), approve: yes }));
    const child = fake.requests[1];
    // Same system prompt and tools as the parent: the server's cached prefix is reused.
    expect(child.messages[0]).toEqual(fake.requests[0].messages[0]);
    expect(child.tools).toEqual(fake.requests[0].tools);
    expect(child.messages.length).toBe(2); // system + brief/task only: no parent history
    // The parent's project block, then the brief: the shared prefix runs on through the block.
    const block = fake.requests[0].messages[1].content.split('</project_files>\n\n')[0];
    expect(child.messages[1].content.startsWith(`${block}</project_files>\n\n`)).toBe(true);
    expect(child.messages[1].content).toMatch(
      /<\/project_files>\n\n\[subagent: explore\][\s\S]*code exploration agent[\s\S]*Tools you may use here: read_file[\s\S]*Task: find the answer$/,
    );
    // A write tool exists in the shared list but is refused for this agent.
    expect(fake.requests[2].messages.at(-1)!.content).toMatch(/write_file isn't available to this agent/);
    expect(() => readFileSync(join(s.cwd, 'x.txt'))).toThrow();
    const end = evs.find((e) => e.type === 'tool_end' && e.name === 'task') as { result: { output: string } };
    expect(end.result.output).toBe(
      '[explore agent report]\nConclusion: The answer is 42\nEvidence:\n- secret.txt:1 says so\nFiles: secret.txt',
    );
    expect(evs.some((e) => e.type === 'tool_progress')).toBe(true);
    // The parent never saw the child's calls.
    expect(s.conversation.view.messages.some((m) => m.tool_name === 'read_file')).toBe(false);
  });

  it('falls back to the last answer when the report is not JSON', async () => {
    const s = await session('code');
    fake.responder = (r) => (r.messages.at(-1)!.content.startsWith('[report]') ? { content: 'sorry' } : undefined);
    fake.script = [
      call('task', { task: 'look', agent: 'explore' }),
      { content: 'Found it in a.ts:3.' },
      { content: 'ok' },
    ];
    const evs = await collect(s.run('go', { signal: sig(), approve: yes }));
    const end = evs.find((e) => e.type === 'tool_end' && e.name === 'task') as { result: { output: string } };
    expect(end.result.output).toBe('[explore agent report]\nFound it in a.ts:3.');
  });

  it.skipIf(isRunInSandbox)("a general subagent's edits are checked when the parent finishes", async () => {
    const s = await session('code', {
      checks: { verify: 'test -f ok.txt', afterEdit: '', maxRounds: 2, auto: 'off', lspDiagnostics: false },
    });
    s.auto = true;
    fake.responder = (r) =>
      r.messages.at(-1)!.content.startsWith('[report]')
        ? { content: '{"conclusion":"wrote x.txt","evidence":[],"files":["x.txt"]}' }
        : undefined;
    fake.script = [
      call('task', { task: 'write x.txt', agent: 'general' }),
      call('write_file', { path: 'x.txt', content: 'x' }),
      { content: 'wrote it' },
      { content: 'done' },
      call('write_file', { path: 'ok.txt', content: 'k' }),
      { content: 'really done' },
    ];
    const evs = await collect(s.run('go', { signal: sig(), approve: yes }));
    const checks = evs.filter((e) => e.type === 'tool_end' && e.name === 'check');
    expect(checks.map((c) => (c as { result: { isError?: boolean } }).result.isError)).toEqual([true, false]);
    expect(
      s.conversation.view.messages.some((m) => m.role === 'user' && m.content.startsWith('[automatic check]')),
    ).toBe(true);
    expect(s.conversation.view.messages.at(-1)!.content).toBe('really done');
  });

  it('an explore subagent adds no check', async () => {
    const s = await session('code', {
      checks: { verify: 'test -f ok.txt', afterEdit: '', maxRounds: 2, auto: 'off', lspDiagnostics: false },
    });
    s.auto = true;
    fake.responder = (r) =>
      r.messages.at(-1)!.content.startsWith('[report]')
        ? { content: '{"conclusion":"found it","evidence":[],"files":[]}' }
        : undefined;
    fake.script = [
      call('task', { task: 'look', agent: 'explore' }),
      { content: 'Found it in a.ts:3.' },
      { content: 'ok' },
    ];
    const evs = await collect(s.run('go', { signal: sig(), approve: yes }));
    expect(evs.some((e) => e.type === 'tool_end' && e.name === 'check')).toBe(false);
  });
});

describe('background jobs', () => {
  it('starts a job and reads its output later', async () => {
    const s = await session('code');
    s.auto = true;
    fake.script = [
      call('run_command', { command: 'echo starting; sleep 0.3; echo finished', background: true }),
      { content: 'started' },
    ];
    const evs = await collect(s.run('start it', { signal: sig(), approve: yes }));
    const start = evs.find((e) => e.type === 'tool_end' && e.name === 'run_command') as { result: { output: string } };
    const id = Number(start.result.output.match(/job #(\d+)/)![1]);
    await new Promise((r) => setTimeout(r, 600));
    fake.script = [call('jobs', { action: 'output', id }), { content: 'ok' }];
    await collect(s.run('check it', { signal: sig(), approve: yes }));
    expect(
      fake.requests.at(-1)!.messages.find((m) => m.role === 'tool' && m.content.includes('finished')),
    ).toBeTruthy();
  });
});

describe('git status per turn', () => {
  it('is sent on the first turn and again only when it changes', async () => {
    const { execFileSync } = await import('node:child_process');
    const s = await session('code');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: s.cwd });
    fake.script = [{ content: 'a' }, { content: 'b' }, { content: 'c' }];
    await collect(s.run('one', { signal: sig(), approve: yes }));
    await collect(s.run('two', { signal: sig(), approve: yes }));
    writeFileSync(join(s.cwd, 'new.txt'), 'n');
    await collect(s.run('three', { signal: sig(), approve: yes }));
    const users = s.conversation.view.messages.filter((m) => m.role === 'user').map((m) => m.content);
    expect(users[0]).toMatch(/^<project_files>\n[\s\S]*<\/project_files>\n\n<git_status>\nbranch: main/);
    expect(users[1]).toBe('two');
    expect(users[2]).toMatch(/new\.txt/);
    expect(s.system().content).not.toMatch(/uncommitted/);
  });
});

const require = createRequire(import.meta.url);
const SW_XML = `<?xml version="1.0"?><doc><members>
<member name="T:SolidWorks.Interop.sldworks.IModelDoc2"><summary>A SOLIDWORKS document.</summary></member>
<member name="M:SolidWorks.Interop.sldworks.IModelDoc2.SaveAs3(System.String,System.Int32,System.Int32)"><summary>Saves the document under a new name.</summary><param name="NewName">Full path</param><param name="SaveAsVersion">swSaveAsVersion_e</param><param name="Options">swSaveAsOptions_e</param><returns>0 on success</returns><remarks>Use <see cref="M:SolidWorks.Interop.sldworks.IModelDocExtension.SaveAs3"/> for more options.</remarks></member>
<member name="M:SolidWorks.Interop.sldworks.IModelDoc2.EditRebuild3"><summary>Rebuilds only features that need it.</summary></member>
</members></doc>`;

/** A temp TypeScript project that uses quail's own TypeScript 7 (tsc + its native language server). */
function tsProject(dir: string) {
  const { mkdirSync, symlinkSync } = require('node:fs') as typeof import('node:fs');
  mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
  symlinkSync(join(process.cwd(), 'node_modules/typescript'), join(dir, 'node_modules/typescript'));
  symlinkSync(join(process.cwd(), 'node_modules/.bin/tsc'), join(dir, 'node_modules/.bin/tsc'));
  writeFileSync(
    join(dir, 'tsconfig.json'),
    '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2022","module":"esnext"},"include":["*.ts"]}',
  );
  trustProject(dir); // the project's own tsc --lsp only starts once the project is trusted
}

describe('small-model quality features', () => {
  it('keeps the system prompt byte-stable and sends per-turn facts with the message', async () => {
    const s = await session('chat');
    fake.script = [{ content: 'hi' }, { content: 'hi again' }];
    await collect(s.run('hello', { signal: sig(), approve: yes }));
    await new Promise((r) => setTimeout(r, 1100));
    await collect(s.run('again', { signal: sig(), approve: yes }));
    expect(fake.requests[0].messages[0].content).toBe(fake.requests[1].messages[0].content);
    expect(fake.requests[0].messages[0].content).not.toMatch(/\d{1,2}:\d{2}/); // no clock in the system prompt
    expect(fake.requests[1].messages.at(-1)!.content).toMatch(/^<context>\nCurrent time:/);
  });

  it('chat context carries the profile and relevant memories', async () => {
    const { storeProfile } = await import('../src/memory/profile');
    const store = await import('../src/store/db');
    store.addMemory('Has a beagle named Pepper.');
    storeProfile(testProfile());
    const s = await session('chat');
    fake.script = [{ content: 'hi' }];
    await collect(s.run('how is pepper', { signal: sig(), approve: yes }));
    const sent = String(fake.requests[0].messages.at(-1)!.content);
    expect(sent).toMatch(/^<context>\nCurrent time: .*\nAbout the user:\nIdentity: Sam, a nurse\./);
    expect(sent).toMatch(/Relevant memories:\n- Has a beagle named Pepper\. \(#\d+\)/);
    await clearProfile();
  });

  it('code context is unchanged when there is no profile', async () => {
    await clearProfile();
    const s = await session('code');
    fake.script = [{ content: 'ok' }];
    await collect(s.run('look around', { signal: sig(), approve: yes }));
    expect(String(fake.requests[0].messages.at(-1)!.content)).not.toMatch(/About the user/);
  });

  it('each request still extends the one before with a profile present, and code mode leaves it out', async () => {
    const { storeProfile } = await import('../src/memory/profile');
    storeProfile(testProfile());
    const s = await session('code');
    fake.script = [call('list_files', {}), { content: 'one' }, { content: 'two' }];
    await collect(s.run('first', { signal: sig(), approve: yes }));
    await collect(s.run('second', { signal: sig(), approve: yes }));
    for (const r of fake.requests) expect(JSON.stringify(r.messages)).not.toMatch(/About the user|about_user/);
    expect(fake.requests[0].messages[0].content).toBe(fake.requests.at(-1)!.messages[0].content);
    for (let i = 1; i < fake.requests.length; i++) {
      const prev = fake.requests[i - 1].messages.map((m) => JSON.stringify(m));
      const cur = fake.requests[i].messages.map((m) => JSON.stringify(m));
      expect(cur.slice(0, prev.length)).toEqual(prev);
    }
    await clearProfile();
  });

  it('ask context carries the short profile', async () => {
    const { storeProfile } = await import('../src/memory/profile');
    storeProfile(testProfile());
    const s = await session('ask' as 'code');
    fake.script = [{ content: 'ok' }];
    await collect(s.run('what is a monad', { signal: sig(), approve: yes }));
    const sent = String(fake.requests[0].messages.at(-1)!.content);
    expect(sent).toMatch(
      /<context>\nCurrent time: .*\nAbout the user:\nIdentity: Sam, a nurse\.\nWork: Writes TypeScript\.\nPreferences: Short answers\.\n<\/context>/,
    );
    await clearProfile();
  });

  it.skipIf(isRunInSandbox)(
    'reports compiler errors right after an edit and runs the detected build before finishing',
    async () => {
      const s = await session('code');
      tsProject(s.cwd);
      writeFileSync(
        join(s.cwd, 'math.ts'),
        'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
      );
      s.auto = true;
      fake.script = [
        call('edit_file', { path: 'math.ts', old_string: 'return a + b;', new_string: 'return `${a}${b}`;' }),
        { content: 'done' },
        call('edit_file', { path: 'math.ts', old_string: 'return `${a}${b}`;', new_string: 'return a + b;' }),
        { content: 'fixed' },
      ];
      const evs = await collect(s.run('change add', { signal: sig(), approve: yes }));
      // 1. the edit result carries the language server's error
      expect(fake.requests[1].messages.at(-1)!.content).toMatch(
        /compiler errors in math\.ts[\s\S]*math\.ts:2:\d+: error[\s\S]*not assignable to type 'number'/,
      );
      // 2. the detected build (tsc) failed the first "done" and passed after the fix
      const checks = evs.filter((e) => e.type === 'tool_end' && e.name === 'check') as {
        label: string;
        result: { isError?: boolean };
      }[];
      expect(checks[0].label).toMatch(/tsc --noEmit/);
      expect(checks.map((c) => !!c.result.isError)).toEqual([true, false]);
      expect(s.conversation.view.messages.at(-1)!.content).toBe('fixed');
    },
    60000,
  );

  it('asks before running a detected build when not in auto mode', async () => {
    const s = await session('code');
    tsProject(s.cwd);
    writeFileSync(join(s.cwd, 'a.ts'), 'export const a = 1;\n');
    const asked: string[] = [];
    fake.script = [call('edit_file', { path: 'a.ts', old_string: '= 1', new_string: '= 2' }), { content: 'done' }];
    await collect(s.run('bump', { signal: sig(), approve: answering('yes', (r) => asked.push(r.label)) }));
    expect(asked).toEqual(['a.ts', expect.stringMatching(/tsc --noEmit/)]);
  }, 60000);

  it('injects exact API docs for names in the message and offers api_docs', async () => {
    const s = await session('code', { checks: { ...DEFAULTS.checks, auto: 'off' } });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(s.cwd, '.quail/apidocs'), { recursive: true });
    writeFileSync(join(s.cwd, '.quail/apidocs/sldworks.xml'), SW_XML);
    const { createSession } = await import('../src/modes');
    const s2 = createSession({ config: s.config, mode: 'code', cwd: s.cwd, model: 'small' });
    fake.script = [{ content: 'ok' }];
    await collect(s2.run('save the part with IModelDoc2.SaveAs3', { signal: sig(), approve: yes }));
    const user = fake.requests[0].messages.at(-1)!.content;
    expect(user).toMatch(
      /<api_reference>[\s\S]*IModelDoc2\.SaveAs3\(string NewName, int SaveAsVersion, int Options\)[\s\S]*Returns: 0 on success/,
    );
    expect(fake.requests[0].tools!.map((t) => t.function.name)).toContain('api_docs');
  });

  it('turns SEARCH/REPLACE blocks written as text into edits', async () => {
    const s = await session('code', { checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false } });
    s.auto = true;
    writeFileSync(join(s.cwd, 'greet.py'), 'def greet():\n    return "hi"\n');
    fake.script = [
      {
        content:
          'greet.py\n```python\n<<<<<<< SEARCH\n    return "hi"\n=======\n    return "hello"\n>>>>>>> REPLACE\n```',
      },
      { content: 'done' },
    ];
    await collect(s.run('say hello', { signal: sig(), approve: yes }));
    expect(readFileSync(join(s.cwd, 'greet.py'), 'utf8')).toBe('def greet():\n    return "hello"\n');
  });
});

describe('clear', () => {
  it('/clear drops the plan, so the next request shows none', async () => {
    const s = await session('code');
    s.plan = [{ text: 'refactor the parser', status: 'pending' }];
    s.clear();
    expect(s.plan).toEqual([]);
    fake.script = [{ content: 'hi' }];
    await collect(s.run('hello', { signal: sig(), approve: yes }));
    expect(JSON.stringify(fake.requests.at(-1)!.messages)).not.toContain('refactor the parser');
  });
});

describe('/undo and the conversation it is typed in (#223)', () => {
  const run = async (s: Awaited<ReturnType<typeof session>>) => {
    s.auto = true;
    await collect(s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' }));
  };

  it('reverts what its subagent wrote, and nothing after /clear', async () => {
    const { undoLast } = await import('../src/tools/edit');
    const s = await session('code');
    const file = join(s.cwd, 'x.txt');
    fake.script = [
      call('task', { task: 'write x.txt', agent: 'general' }),
      call('write_file', { path: 'x.txt', content: 'hi' }),
      { content: 'wrote it' },
      { content: '{"conclusion":"done","evidence":[],"files":[]}' },
      { content: 'ok' },
    ];
    await run(s);
    expect(existsSync(file)).toBe(true);
    const id = s.id;
    s.clear();
    expect(await undoLast(s.id)).toBeUndefined();
    expect(await undoLast(id)).toMatchObject({ ok: true });
    expect(existsSync(file)).toBe(false);
  });
});
