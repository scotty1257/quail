import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactNotice } from '../src/agent/compaction';
import { Conversation } from '../src/agent/conversation';
import type { ApprovalRequest } from '../src/agent/events';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama, held, renderFake } from './fake-ollama';
import { digestReply, isDigestRequest, isDroppedTurnsRequest } from './side-requests';

const fake = new FakeOllama();

// Set for the whole file (vi.stubEnv would be undone by the afterEach below), and put back afterwards.
const saved = { QUAIL_DATA_DIR: process.env.QUAIL_DATA_DIR, QUAIL_DB: process.env.QUAIL_DB };
beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-loop-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
});
afterAll(() => {
  fake.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(() => fake.reset());
afterEach(() => {
  vi.unstubAllEnvs();
});

function config(patch: Partial<Config> = {}): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    // These tests are about the handover; a consult (the default) is test/consult.test.ts's.
    escalation: 'handover',
    ...patch,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
}

async function session(mode: 'code' | 'chat', patch: Partial<Config> = {}, model = 'small') {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-loop-proj-'));
  return createSession({ config: config(patch), mode, cwd, model });
}

async function collect(gen: AsyncGenerator<AgentEvent>) {
  const evs: AgentEvent[] = [];
  for await (const e of gen) evs.push(e);
  return evs;
}

const sig = () => new AbortController().signal;
const yes = async () => 'yes' as const;
const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const ends = (evs: AgentEvent[], name: string) =>
  evs.filter((e): e is Extract<AgentEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.name === name);
const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
/** Resolves with `value` after `ms`: raced against a request that should have been cancelled by then. */
const later = <T>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));
/** A compaction summary: a request for structured output that is not a digest of old tool output. */
const isSummary = (r: Parameters<typeof isDigestRequest>[0] & { format?: unknown }) =>
  !!r.format && !isDigestRequest(r);

describe('repeated-call guard', () => {
  // A project with a "test suite" that prints a.txt: an exec command, like `npm test`.
  async function project() {
    const s = await session('code', { escalateAfter: 0 });
    s.auto = true;
    writeFileSync(join(s.cwd, 'a.txt'), 'v1');
    writeFileSync(join(s.cwd, 'check.js'), "console.log('a.txt is', require('fs').readFileSync('a.txt', 'utf8'))");
    return s;
  }
  const test = call('run_command', { command: 'node check.js' });
  const edit = (from: string, to: string) => call('edit_file', { path: 'a.txt', old_string: from, new_string: to });

  it('runs the same command again after the files changed in between', async () => {
    const s = await project();
    fake.script = [test, edit('v1', 'v2'), test, edit('v2', 'v3'), test, { content: 'done' }];
    const evs = await collect(s.run('make the tests pass', { signal: sig(), approve: yes }));
    const runs = ends(evs, 'run_command');
    expect(runs.map((e) => e.result.output.match(/a\.txt is v\d/)?.[0])).toEqual([
      'a.txt is v1',
      'a.txt is v2',
      'a.txt is v3',
    ]);
    expect(notices(evs).some((t) => /repeated/.test(t))).toBe(false);
  });

  it('still stops a command repeated with nothing changed in between', async () => {
    const s = await project();
    fake.script = [test, test, test, { content: 'done' }];
    const evs = await collect(s.run('run the tests', { signal: sig(), approve: yes }));
    expect(ends(evs, 'run_command')).toHaveLength(2);
    expect(notices(evs)).toContain('Stopped a repeated run_command call');
    expect(s.conversation.view.messages.filter((m) => m.role === 'tool').at(-1)?.content).toMatch(
      /already made this exact call/,
    );
  });

  it('stops two successful calls that alternate forever (an identical write, then the tests)', async () => {
    const s = await project();
    const same = call('write_file', { path: 'a.txt', content: 'v1' });
    fake.script = [...Array.from({ length: 8 }, () => [same, test]).flat(), { content: 'done' }];
    const evs = await collect(s.run('make the tests pass', { signal: sig(), approve: yes }));
    expect(ends(evs, 'run_command').length).toBeLessThanOrEqual(6);
    expect(notices(evs).some((t) => /Stopped a repeated/.test(t))).toBe(true);
  });

  // #347: the seventh run was refused although every run had said something new.
  it('runs the same command, and reads the same file, after every one of many edits', async () => {
    const s = await project();
    const read = call('read_file', { path: 'a.txt' });
    const rounds = [1, 2, 3, 4, 5, 6, 7, 8];
    fake.script = [...rounds.flatMap((n) => [edit(`v${n}`, `v${n + 1}`), test, read]), { content: 'done' }];
    const evs = await collect(s.run('make the tests pass', { signal: sig(), approve: yes }));
    expect(ends(evs, 'run_command').map((e) => e.result.output.match(/a\.txt is v\d/)?.[0])).toEqual(
      rounds.map((n) => `a.txt is v${n + 1}`),
    );
    expect(ends(evs, 'read_file')).toHaveLength(rounds.length);
    expect(notices(evs).some((t) => /repeated/.test(t))).toBe(false);
  });

  it('stops a command that says the same after every edit, though it prints how long it took', async () => {
    const s = await project();
    writeFileSync(
      join(s.cwd, 'check.js'),
      'const t = process.hrtime()[1]; console.log(`19 tests failed\\nTime: ${t / 1e9} s\\n# duration_ms ${t / 1e6}`)',
    );
    const rounds = [1, 2, 3, 4, 5, 6, 7, 8];
    fake.script = [...rounds.flatMap((n) => [edit(`v${n}`, `v${n + 1}`), test]), { content: 'done' }];
    const evs = await collect(s.run('make the tests pass', { signal: sig(), approve: yes }));
    expect(ends(evs, 'run_command')).toHaveLength(6);
    expect(notices(evs)).toContain('Stopped a repeated run_command call');
  });

  it('stops a command that goes back and forth between the same two outputs', async () => {
    const s = await project();
    const rounds = Array.from({ length: 6 }, () => [edit('v1', 'v2'), test, edit('v2', 'v1'), test]).flat();
    fake.script = [...rounds, { content: 'done' }];
    const evs = await collect(s.run('make the tests pass', { signal: sig(), approve: yes }));
    expect(ends(evs, 'run_command').length).toBeLessThanOrEqual(8);
    expect(notices(evs)).toContain('Stopped a repeated run_command call');
  });

  it('does not count calls that were refused', async () => {
    const s = await session('code');
    s.planMode = true;
    const write = call('write_file', { path: 'a.txt', content: 'a' });
    fake.script = [write, write, call('exit_plan', { plan: '1. Create a.txt' }), write, { content: 'done' }];
    const evs = await collect(s.run('add a.txt', { signal: sig(), approve: async () => 'always' }));
    expect(ends(evs, 'write_file').map((e) => e.result.summary)).toEqual([
      'plan mode: read-only',
      'plan mode: read-only',
      expect.not.stringMatching(/read-only/),
    ]);
    expect(readFileSync(join(s.cwd, 'a.txt'), 'utf8')).toBe('a');
  });
});

describe("tool calls named after another harness's tools", () => {
  it('runs bash as run_command and tells the model the real name', async () => {
    const s = await session('code', { escalateAfter: 0 });
    s.auto = true;
    fake.script = [call('bash', { command: 'echo hi' }), { content: 'done' }];
    const evs = await collect(s.run('say hi', { signal: sig(), approve: yes }));
    expect(ends(evs, 'run_command')).toHaveLength(1);
    const result = s.conversation.view.messages.find((m) => m.role === 'tool');
    expect(result?.content).toMatch(/^\(ran as run_command\)\nhi/);
    expect(result?.tool_name).toBe('bash');
  });
});

describe('tool calls whose name is spelled another way (#317)', () => {
  it('runs a native functions.read_file without a strike, and keeps it under the name quail knows', async () => {
    const s = await session('code', { escalateAfter: 1 });
    writeFileSync(join(s.cwd, 'a.txt'), 'the text');
    fake.script = [call('functions.read_file', { path: 'a.txt' }), { content: 'done' }];
    const evs = await collect(s.run('read a.txt', { signal: sig(), approve: yes }));
    expect(ends(evs, 'read_file').map((e) => e.result.isError ?? false)).toEqual([false]);
    expect(evs.some((e) => e.type === 'escalated')).toBe(false);
    const [asked, result] = s.conversation.view.messages.slice(-3);
    expect(asked.tool_calls?.map((c) => c.function.name)).toEqual(['read_file']);
    expect(result).toMatchObject({ role: 'tool', tool_name: 'read_file' });
    expect(result.content).toContain('the text');
  });

  it('keeps a native functions.bash under a name a hosted API takes back', async () => {
    const s = await session('code', { escalateAfter: 1 });
    s.auto = true;
    fake.script = [call('functions.bash', { command: 'echo hi' }), { content: 'done' }];
    const evs = await collect(s.run('say hi', { signal: sig(), approve: yes }));
    expect(ends(evs, 'run_command').map((e) => e.result.isError ?? false)).toEqual([false]);
    const [asked, result] = s.conversation.view.messages.slice(-3);
    expect(asked.tool_calls?.map((c) => c.function.name)).toEqual(['run_command']);
    expect(result).toMatchObject({ role: 'tool', tool_name: 'run_command' });
  });

  it('runs a bash call written as text, after asking', async () => {
    const s = await session('code', { escalateAfter: 1 });
    s.auto = true;
    fake.script = [
      { content: 'Making it.\n{"name":"bash","arguments":{"command":"mkdir made"}}' },
      { content: 'done' },
    ];
    const asked: string[] = [];
    const approve = async (r: ApprovalRequest) => {
      asked.push(r.tool.name);
      return 'yes' as const;
    };
    const evs = await collect(s.run('make a folder', { signal: sig(), approve }));
    expect(asked).toEqual(['run_command']);
    expect(ends(evs, 'run_command').map((e) => e.result.isError ?? false)).toEqual([false]);
    expect(existsSync(join(s.cwd, 'made'))).toBe(true);
    expect(s.conversation.view.messages.find((m) => m.role === 'assistant')).toMatchObject({
      content: 'Making it.',
      tool_calls: [{ function: { name: 'run_command', arguments: { command: 'mkdir made' } } }],
    });
  });
});

describe('escalation', () => {
  it('does not escalate on failures with a successful step between them', async () => {
    const s = await session('code', { escalateAfter: 2 });
    writeFileSync(join(s.cwd, 'ok.txt'), 'ok');
    fake.script = [
      call('read_file', { path: 'missing1.txt' }),
      call('read_file', { path: 'ok.txt' }),
      call('read_file', { path: 'missing2.txt' }),
      { content: 'done' },
    ];
    const evs = await collect(s.run('look around', { signal: sig(), approve: yes }));
    expect(evs.some((e) => e.type === 'escalated')).toBe(false);
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'small', 'small', 'small']);
  });

  it('escalates on consecutive failing steps', async () => {
    const s = await session('code', { escalateAfter: 2 });
    fake.script = [
      call('read_file', { path: 'missing1.txt' }),
      call('read_file', { path: 'missing2.txt' }),
      { content: 'done' },
    ];
    const evs = await collect(s.run('look around', { signal: sig(), approve: yes }));
    expect(evs.find((e) => e.type === 'escalated')).toMatchObject({ from: 'small', to: 'big' });
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'small', 'big']);
  });
});

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i} lorem ipsum dolor sit amet.`).join(' ');
/** Earlier turns of plain talk, each about 4K tokens. */
const history = (turns: number) =>
  Array.from({ length: turns }, (_, i) => [
    { role: 'user' as const, content: `question ${i}: ${words(300)}` },
    { role: 'assistant' as const, content: `answer ${i}: ${words(300)}` },
  ]).flat();

describe('escalating to a heavy model with a smaller context', () => {
  // Like qwen3.5:4b at num_ctx 131072 handing over to gpt-oss:20b at 32768; here 'big' gets 16384.
  const windows = { context: { default: 131072, big: 16384 } };
  const summary = JSON.stringify({ task: 'look around', constraints: [], decisions: [], files: [], progress: 'read' });
  const failing = [call('read_file', { path: 'missing1.txt' }), call('read_file', { path: 'missing2.txt' })];
  const promptTokens = (r: Parameters<typeof renderFake>[0]) => Math.ceil(renderFake(r).length / 4);

  it('compacts on the small model first when the conversation would overflow the heavy one', async () => {
    const s = await session('code', { ...windows, escalateAfter: 2 });
    s.conversation = Conversation.load({ messages: history(12) });
    expect(promptTokens({ messages: [...s.conversation.view.messages] })).toBeGreaterThan(s.budgetFor('big'));
    fake.responder = (r) => (isSummary(r) ? { content: summary } : undefined);
    fake.script = [...failing, { content: 'done' }];
    const evs = await collect(s.run('look around', { signal: sig(), approve: yes }));
    expect(fake.requests.map((r) => [r.model, isSummary(r)])).toEqual([
      ['small', false],
      ['small', false],
      ['small', true], // the summary, on the model whose window holds the whole history
      ['big', false],
    ]);
    const heavy = fake.requests[3];
    expect(heavy.options?.num_ctx).toBe(16384);
    expect(promptTokens(heavy)).toBeLessThan(s.budgetFor('big'));
    const types = evs.map((e) => e.type).filter((t) => ['compacting', 'compacted', 'escalated'].includes(t));
    expect(types).toEqual(['compacting', 'compacted', 'escalated']);
  });

  it('escalates without compacting when the conversation already fits', async () => {
    const s = await session('code', { ...windows, escalateAfter: 2 });
    s.conversation = Conversation.load({ messages: history(1) });
    fake.script = [...failing, { content: 'done' }];
    const evs = await collect(s.run('look around', { signal: sig(), approve: yes }));
    expect(fake.requests.map((r) => [r.model, isSummary(r)])).toEqual([
      ['small', false],
      ['small', false],
      ['big', false],
    ]);
    expect(evs.some((e) => e.type === 'compacting')).toBe(false);
  });

  it('stays on the small model, and says why, when the summary does not finish', async () => {
    const s = await session('code', { ...windows, escalateAfter: 2 });
    s.conversation = Conversation.load({ messages: history(12) });
    fake.responder = (r) => (isSummary(r) ? { content: '{"task": "half', truncate: true } : undefined);
    fake.script = [...failing, { content: 'done' }];
    const evs = await collect(s.run('look around', { signal: sig(), approve: yes }));
    expect(evs.some((e) => e.type === 'escalated')).toBe(false);
    expect(fake.requests.map((r) => r.model)).not.toContain('big');
    expect(notices(evs)).toContain(
      "Didn't hand this turn to big: the conversation is bigger than its context (num_ctx 16384). Raise [context] for it or /compact.",
    );
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'done' });
  });

  // As in the turn loop: a stalled server is not asked for a summary again at the very next step.
  it('holds off the next automatic summary for the cooldown when the handover summary does not finish', async () => {
    const compaction = { trigger: 0.2, target: 0.35, cooldownSteps: 4 };
    const s = await session('code', { ...windows, escalateAfter: 1, compaction });
    s.conversation = Conversation.load({ messages: history(12) });
    fake.responder = (r) => (isSummary(r) ? { content: '{"task": "half', truncate: true } : undefined);
    const both = {
      tool_calls: [
        { function: { name: 'read_file', arguments: { path: 'missing1.txt' } } },
        { function: { name: 'read_file', arguments: { path: 'missing2.txt' } } },
      ],
    };
    fake.script = [both, { content: 'done' }];
    const evs = await collect(s.run('look around', { signal: sig(), approve: yes }));
    expect(notices(evs).filter((t) => /Didn't hand this turn/.test(t))).toHaveLength(1);
    // The step after the handover is past the trigger on the small model: only the cooldown keeps it from summarising.
    expect(s.contextUsage).toBeGreaterThan(compaction.trigger);
    expect(fake.requests.map((r) => [r.model, isSummary(r)])).toEqual([
      ['small', false],
      ['small', true],
      ['small', false],
    ]);
  });

  it('hands over only once every tool call of the step has its result', async () => {
    const s = await session('code', { ...windows, escalateAfter: 1 });
    s.conversation = Conversation.load({ messages: history(12) });
    fake.responder = (r) => (isSummary(r) ? { content: summary } : undefined);
    const both = {
      tool_calls: [
        { function: { name: 'read_file', arguments: { path: 'missing1.txt' } } },
        { function: { name: 'read_file', arguments: { path: 'missing2.txt' } } },
      ],
    };
    fake.script = [both, { content: 'done' }];
    await collect(s.run('look around', { signal: sig(), approve: yes }));
    expect(fake.requests.map((r) => [r.model, isSummary(r)])).toEqual([
      ['small', false],
      ['small', true],
      ['big', false],
    ]);
    // A strict OpenAI-style server rejects a request with a tool call left unanswered.
    for (const r of fake.requests)
      r.messages.forEach((m, i) => {
        const n = m.tool_calls?.length ?? 0;
        expect(r.messages.slice(i + 1, i + 1 + n).every((t) => t.role === 'tool')).toBe(true);
      });
    const summaryReq = fake.requests[1].messages;
    expect(summaryReq.filter((m) => m.role === 'tool')).toHaveLength(2);
  });

  it('does not ask for another summary when the same turn gives a second empty reply', async () => {
    const checks = { ...DEFAULTS.checks, auto: 'off' as const, lspDiagnostics: false, finishGate: true };
    const s = await session('code', { ...windows, escalateAfter: 2, checks });
    s.conversation = Conversation.load({ messages: history(12) });
    fake.responder = (r) => (isSummary(r) ? { content: '{"task": "half', truncate: true } : undefined);
    // An edit, then an empty reply; the finish gate sends it back and it is empty again.
    fake.script = [call('write_file', { path: 'a.txt', content: 'a' }), { content: '' }, { content: '' }];
    const evs = await collect(s.run('add a.txt', { signal: sig(), approve: yes }));
    expect(notices(evs).some((t) => /Finish check/.test(t))).toBe(true);
    expect(fake.requests.filter(isSummary)).toHaveLength(1);
    expect(notices(evs).filter((t) => /Didn't hand this turn/.test(t))).toHaveLength(1);
  });
});

describe('compaction past the window', () => {
  it('in a chat with no tool output, drops whole old turns so the request fits num_ctx and keeps the summary (#16)', async () => {
    const s = await session('chat', { context: { default: 8192 }, escalateAfter: 0 });
    // Plain talk, far over 8192 tokens as the fake server counts them.
    s.conversation = Conversation.load({
      messages: history(6),
      summary: 'Task: plan the trip. Decisions: train, not plane.',
    });
    s.lastPromptTokens = 8000;
    // The summary of the dropped turns fails, so they go as they are.
    fake.responder = (r) => (isDroppedTurnsRequest(r) ? { error: { status: 500, message: 'no' } } : undefined);
    fake.script = [{ content: 'sure' }];
    const evs = await collect(s.run('go on', { signal: sig(), approve: yes }));
    const sent = fake.requests.at(-1)!;
    const chars = sent.messages.reduce((a: number, m: { content: string }) => a + m.content.length, 0);
    expect(chars / 4).toBeLessThan(8192);
    expect(sent.messages[0].role).toBe('system');
    expect(sent.messages.find((m: { role: string }) => m.role === 'user')!.content).toMatch(
      /<conversation_summary>[\s\S]*train, not plane/,
    );
    expect(sent.messages.at(-1)!.content).toMatch(/go on/);
    expect(notices(evs).some((t) => /dropped the \d+ oldest turns?/.test(t))).toBe(true);
    expect(notices(evs).some((t) => /no old tool output left/.test(t))).toBe(false);
  });

  it('says once that the context is full when there is no tool output left to drop', async () => {
    const s = await session('code', { context: { default: 8192 }, escalateAfter: 0 });
    fake.script = [call('read_file', { path: 'missing.txt' }), { content: 'done' }];
    // One turn that fits the window but not with room for the reply: no older turn to drop either.
    const evs = await collect(s.run(`go on ${words(480)}`, { signal: sig(), approve: yes }));
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests.some(isSummary)).toBe(false);
    expect(notices(evs).filter((t) => /no old tool output left/.test(t))).toEqual([
      "The conversation nearly fills small's context (num_ctx 8192) and there is no old tool output left to drop. Raise [context] for small to give it more room.",
    ]);
  });

  it('sends the start and end of a turn that is over the window by itself, which Ollama would cut in silence', async () => {
    const s = await session('code', { context: { default: 8192 }, escalateAfter: 0 });
    s.lastPromptTokens = 8000;
    fake.script = [call('read_file', { path: 'missing.txt' }), { content: 'done' }];
    const typed = `go on ${words(4000)} and that is all`;
    const evs = await collect(s.run(typed, { signal: sig(), approve: yes }));
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests.some(isSummary)).toBe(false);
    for (const r of fake.requests) {
      const sent = r.messages.find((m) => m.role === 'user')!.content;
      expect(sent).toMatch(/go on [\s\S]*\n\[… \d+ characters left out …\]\n[\s\S]* and that is all/);
      expect(sent.length).toBeLessThan(typed.length);
    }
    // Said once, and not that the context is full as well.
    expect(notices(evs).filter((t) => /left out the middle of your message/.test(t))).toHaveLength(1);
    expect(notices(evs).filter((t) => /no old tool output left/.test(t))).toEqual([]);
    // The conversation keeps what was typed.
    expect(s.conversation.view.messages[0].content).toContain(typed);
  });

  it('drops old tool output instead of asking for a summary that cannot fit', async () => {
    const s = await session('code', { context: { default: 8192 } });
    const big = Array.from({ length: 400 }, (_, i) => `line ${i}: lorem ipsum dolor sit amet`).join('\n');
    const read = (path: string) => ({
      role: 'assistant' as const,
      content: '',
      tool_calls: [{ function: { name: 'read_file', arguments: { path } } }],
    });
    s.conversation = Conversation.load({
      messages: [
        { role: 'user', content: 'read them' },
        read('a'),
        { role: 'tool', tool_name: 'read_file', content: big },
        read('b'),
        { role: 'tool', tool_name: 'read_file', content: big },
        { role: 'assistant', content: 'read both' },
      ],
    });
    // Measured on gpt-oss:20b at num_ctx 32768: 32K-token prompts got summary requests cut off at exactly 32768.
    s.lastPromptTokens = 8000; // past num_ctx minus the reply's room (8192 − 2048)
    fake.responder = (r) => (isDigestRequest(r) ? digestReply(r) : undefined);
    fake.script = [{ content: 'done' }];
    const evs = await collect(s.run('go on', { signal: sig(), approve: yes }));
    expect(fake.requests.some(isSummary)).toBe(false);
    expect(evs.some((e) => e.type === 'compacting')).toBe(false);
    expect(notices(evs)).toContain('Context nearly full — compacted older tool output');
    expect(fake.requests.filter(isDigestRequest)).toHaveLength(1);
    expect(s.conversation.view.messages[2].content).toMatch(/^\[earlier output of read_file, compacted from 400 lines/);
    expect(s.conversation.view.messages[4].content).toBe(big);
    // A notice nobody marked stays a warning.
    const dropped = evs.find((e) => e.type === 'notice' && e.text.startsWith('Context nearly full'));
    expect(dropped).not.toHaveProperty('tone');
  });
});

describe('system prompt', () => {
  it('is built after beforeTurn has finished (the repo map is ready by then)', async () => {
    const { Session } = await import('../src/agent/session');
    let mapReady = false;
    const s = new Session({
      config: config(),
      mode: 'chat',
      cwd: mkdtempSync(join(tmpdir(), 'quail-loop-proj-')),
      model: 'small',
      tools: [],
      systemPrompt: () => (mapReady ? 'prompt with the tree-sitter map' : 'prompt with the regex map'),
      async *beforeTurn() {
        yield { type: 'notice', text: 'indexing' };
        await later(50, undefined);
        mapReady = true;
        return undefined;
      },
    });
    fake.script = [{ content: 'hi' }];
    await collect(s.run('hello', { signal: sig(), approve: yes }));
    expect(fake.requests[0].messages[0].content).toBe('prompt with the tree-sitter map');
  });
});

describe('thinking-toggle detector', () => {
  // A history big enough that a cold request evaluates far more than the toggle check's floor.
  const big = Array.from({ length: 300 }, (_, i) => `line ${i}: lorem ipsum dolor sit amet`).join('\n');

  it('does not blame the think toggle for the cold first request of the heavy model', async () => {
    const s = await session('code', { escalateAfter: 1, context: { default: 32768 } });
    s.think = true;
    writeFileSync(join(s.cwd, 'big.txt'), big);
    fake.script = [
      call('read_file', { path: 'big.txt' }), // user step: thinks
      call('read_file', { path: 'missing.txt' }), // after a good read: no thinking; it fails and escalates
      { content: 'done' }, // after a failure, on the heavy model: thinks, and the heavy model starts cold
    ];
    const evs = await collect(s.run('read big.txt', { signal: sig(), approve: yes }));
    expect(fake.requests.map((r) => [r.model, r.think])).toEqual([
      ['small', true],
      ['small', false],
      ['big', true],
    ]);
    expect(notices(evs).filter((t) => /re-read the whole conversation/.test(t))).toEqual([]);
  });

  it('still spots a template that re-reads everything when the think flag changes', async () => {
    const s = await session('code', { escalateAfter: 0, context: { default: 32768 } }, 'tiny');
    s.think = true;
    fake.thinkInTemplate = true;
    writeFileSync(join(s.cwd, 'big.txt'), big);
    fake.script = [
      call('read_file', { path: 'big.txt' }),
      call('read_file', { path: 'missing.txt' }),
      { content: 'done' }, // thinking switches back on with little new content, and everything is read again
    ];
    const evs = await collect(s.run('read big.txt', { signal: sig(), approve: yes }));
    expect(notices(evs).filter((t) => /re-read the whole conversation/.test(t))).toHaveLength(1);
    // quail switched thinking itself and handled the cost (thinking stays fixed): a chip, not a sentence to act on.
    const toggled = evs.find((e) => e.type === 'notice' && /re-read the whole conversation/.test(e.text));
    expect(toggled).toMatchObject({ tone: 'info', topic: 'thinking', chip: 'Thinking changed' });
  });

  it('explains the re-read in full when the owner switched thinking during the turn', async () => {
    const s = await session('code', { escalateAfter: 0, context: { default: 32768 } }, 'tiny');
    s.config.thinking.policy = 'fixed'; // quail never switches it per step, so only the owner's switch can
    s.think = true;
    fake.thinkInTemplate = true;
    writeFileSync(join(s.cwd, 'big.txt'), big);
    fake.script = [
      call('read_file', { path: 'big.txt' }),
      call('read_file', { path: 'missing.txt' }),
      { content: 'done' },
    ];
    let seen = 0;
    fake.responder = () => {
      if (++seen === 2) s.think = false; // turned off while the second reply streams, after the big read is cached
      return undefined;
    };
    const evs = await collect(s.run('read big.txt', { signal: sig(), approve: yes }));
    expect(fake.requests.map((r) => r.think)).toEqual([true, true, false]);
    const toggled = evs.find((e) => e.type === 'notice' && /re-read the whole conversation/.test(e.text));
    expect(toggled).toMatchObject({ tone: 'info', topic: 'thinking' });
    expect(toggled).not.toHaveProperty('chip');
    expect(toggled).toMatchObject({ text: expect.stringMatching(/^Switching thinking made tiny re-read/) });
  });
});

describe('/context before the first turn', () => {
  it('estimates the prefix without freezing it, and the first message lists the files as they are then', async () => {
    const s = await session('code');
    writeFileSync(join(s.cwd, 'early.ts'), 'export const a = 1;\n');
    const preview = s.contextSnapshot();
    expect(preview.system).not.toContain('early.ts'); // the files ride in the first message's <project_files>
    expect(preview.tools.length).toBeGreaterThan(0);
    // A file that appears between /context and the first message is in the list the first turn sends.
    writeFileSync(join(s.cwd, 'later.ts'), 'export const b = 2;\n');
    fake.script = [{ content: 'done' }];
    await collect(s.run('hi', { signal: sig(), approve: yes }));
    const sent = fake.requests.at(-1)?.messages ?? [];
    expect(sent.find((m) => m.role === 'user')?.content).toMatch(/^<project_files>[\s\S]*later\.ts/);
    expect(s.contextSnapshot().system).toBe(sent.find((m) => m.role === 'system')?.content);
  });

  it('says whether /compact has anything to do in a conversation opened again, without freezing the prefix', async () => {
    const s = await session('chat', { context: { default: 8192 } });
    expect(s.nothingToCompact).toBe(true);
    const turn = (n: number) => [
      { role: 'user', content: `question ${n}` },
      { role: 'assistant', content: 'lorem ipsum '.repeat(1500) },
    ];
    s.conversation = Conversation.load({ messages: [turn(1), turn(2), turn(3)].flat() });
    expect(s.nothingToCompact).toBe(false);
    expect(s.offersSearch).toBeUndefined(); // the prefix is not there yet
  });
});

describe('watchdog outside the main loop', () => {
  /** Its first turn is longer than a compaction of this window keeps, so there is something to summarize. */
  async function stalled() {
    const s = await session('code', {
      watchdog: { requestSec: 0.3, maxTokens: 1000 },
      context: { default: 8192 },
    });
    s.conversation = Conversation.load({
      messages: [
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: `first answer ${words(100)}` },
        { role: 'user', content: 'second question' },
        { role: 'assistant', content: 'second answer' },
      ],
    });
    fake.script = [{ hang: true }];
    return s;
  }

  it('gives up on a compaction request that never answers', async () => {
    const s = await stalled();
    const before = [...s.conversation.view.messages];
    expect(await Promise.race([s.compact(sig()), later(3000, 'still waiting')])).toBe('unfinished');
    expect(s.conversation.view.messages).toEqual(before);
    expect(s.perf.watchdogTrips).toBe(1);
    // Past the trigger (0.78) but below the trim level (0.95). A /compact that gave up changed nothing, so it holds
    // off no automatic summary; an automatic one that gives up waits out the cooldown in the turn loop
    // (compaction.test.ts).
    s.lastPromptTokens = Math.round(s.contextBudget * 0.9);
    expect(s.shouldCompact()).toBe('summarize');
  });

  it('says a summary cut off mid-reply did not finish, and leaves the conversation alone', async () => {
    const s = await stalled();
    const before = [...s.conversation.view.messages];
    fake.script = [{ content: '{"task": "half', truncate: true }];
    const outcome = await s.compact(sig());
    expect(outcome).toBe('unfinished');
    expect(s.conversation.view.messages).toEqual(before);
    expect(compactNotice(outcome).text).toMatch(/didn't finish.*unchanged/);
  });

  // doneReason 'length' means the 2048-token cap ended the reply; the half-written JSON is no summary.
  it('leaves the conversation alone when the summary stops at its token limit', async () => {
    const s = await stalled();
    const before = [...s.conversation.view.messages];
    const { lineage } = s.conversation.view;
    fake.script = [{ content: '{"task":"ship it","constraints":["never touch prod', doneReason: 'length' }];
    expect(await s.compact(sig())).toBe('unfinished');
    expect(s.conversation.view.messages).toEqual(before);
    // No compaction was applied, so the cached prefix still stands.
    expect(s.conversation.view.lineage).toBe(lineage);
    expect(s.conversation.view.summary).toBe('');
    expect(s.conversation.view.pinned).toEqual({ task: '', constraints: [], decisions: [], files: [], progress: '' });
  });

  it('says there is nothing to compact when the conversation is too short', async () => {
    const s = await stalled();
    s.conversation = Conversation.load({ messages: s.conversation.view.messages.slice(0, 1) });
    const outcome = await s.compact(sig());
    expect(outcome).toBe('nothing');
    expect(compactNotice(outcome).text).toBe('Nothing to compact yet');
    expect(compactNotice('compacted')).toEqual({ text: 'Conversation summarized', tone: 'ok' });
  });

  it('gives up on a subagent report that never answers', async () => {
    const s = await stalled();
    expect(await Promise.race([s.report(sig()), later(3000, 'still waiting')])).toBeUndefined();
    expect(s.perf.watchdogTrips).toBe(1);
  });
});

describe('checkpoints', () => {
  /** A global git config the shadow repository must not trip over. */
  function gitConfig(text: string) {
    const file = join(mkdtempSync(join(tmpdir(), 'quail-gitconfig-')), 'gitconfig');
    writeFileSync(file, text);
    vi.stubEnv('GIT_CONFIG_GLOBAL', file);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  }

  it('snapshots even when the user signs every commit', async () => {
    gitConfig('[commit]\n\tgpgsign = true\n[tag]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/gpg\n');
    const { Checkpoints } = await import('../src/git/checkpoints');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-loop-proj-'));
    writeFileSync(join(cwd, 'a.txt'), 'v1');
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('before', 0);
    expect(cp?.sha).toMatch(/^[0-9a-f]{40}$/);
    writeFileSync(join(cwd, 'a.txt'), 'v2');
    await cps.restore(cp!);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v1');
  });

  /** Put a plain file where `cwd`'s checkpoint repository goes, so snapshots fail until unblock() removes it. */
  function blockCheckpoints(cwd: string) {
    const dir = join(process.env.QUAIL_DATA_DIR!, 'checkpoints');
    mkdirSync(dir, { recursive: true });
    const repo = join(dir, `${createHash('sha1').update(cwd).digest('hex').slice(0, 16)}.git`);
    writeFileSync(repo, 'not a repository');
    return () => rmSync(repo);
  }

  it('says once when it cannot snapshot', async () => {
    const s = await session('code', { checkpoints: true });
    blockCheckpoints(s.cwd);
    fake.script = [{ content: 'one' }, { content: 'two' }];
    const first = await collect(s.run('one', { signal: sig(), approve: yes }));
    const second = await collect(s.run('two', { signal: sig(), approve: yes }));
    expect(notices(first)).toEqual([expect.stringMatching(/checkpoint[\s\S]*\/rewind/i)]);
    expect(notices(second)).toEqual([]);
  });

  it('starts snapshotting once the git problem is fixed, without a restart', async () => {
    const { Checkpoints } = await import('../src/git/checkpoints');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-loop-proj-'));
    writeFileSync(join(cwd, 'a.txt'), 'v1');
    const unblock = blockCheckpoints(cwd);
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('before', 0)).toBeUndefined();
    unblock();
    expect((await cps.snapshot('before', 1))?.sha).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('saving during a long turn', () => {
  it('saves after every tool step, so a turn cut off later keeps the work before it', async () => {
    const { loadSessionById } = await import('../src/store/db');
    const s = await session('code', { escalateAfter: 0 });
    s.auto = true;
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    const { until, release } = held();
    fake.script = [call('read_file', { path: 'a.txt' }), { content: 'done', until }];
    const running = collect(s.run('read a.txt', { signal: sig(), approve: yes }));
    await vi.waitFor(() => expect(fake.requests).toHaveLength(2));
    // The second request is still being answered: the first step's tool result is already on disk.
    const saved = loadSessionById(s.id);
    expect(saved?.messages.some((m) => m.role === 'tool' && m.content.includes('hello'))).toBe(true);
    release();
    await running;
  });
});
