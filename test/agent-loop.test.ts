import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactNotice } from '../src/agent/compaction';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama } from './fake-ollama';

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
    expect(s.messages.filter((m) => m.role === 'tool').at(-1)?.content).toMatch(/already made this exact call/);
  });

  it('stops two successful calls that alternate forever (an identical write, then the tests)', async () => {
    const s = await project();
    const same = call('write_file', { path: 'a.txt', content: 'v1' });
    fake.script = [...Array.from({ length: 8 }, () => [same, test]).flat(), { content: 'done' }];
    const evs = await collect(s.run('make the tests pass', { signal: sig(), approve: yes }));
    expect(ends(evs, 'run_command').length).toBeLessThanOrEqual(6);
    expect(notices(evs).some((t) => /Stopped a repeated/.test(t))).toBe(true);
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
  });
});

describe('/context before the first turn', () => {
  it('estimates the prefix without freezing it, so the first turn still builds it after beforeTurn', async () => {
    const s = await session('code');
    writeFileSync(join(s.cwd, 'early.ts'), 'export const a = 1;\n');
    const preview = s.contextSnapshot();
    expect(preview.system).toContain('early.ts');
    expect(preview.tools.length).toBeGreaterThan(0);
    // A file that appears between /context and the first message is in the prompt the first turn sends.
    writeFileSync(join(s.cwd, 'later.ts'), 'export const b = 2;\n');
    fake.script = [{ content: 'done' }];
    await collect(s.run('hi', { signal: sig(), approve: yes }));
    const system = fake.requests.at(-1)?.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(system).toContain('later.ts');
    expect(s.contextSnapshot().system).toBe(system);
  });
});

describe('watchdog outside the main loop', () => {
  async function stalled() {
    const s = await session('code', { watchdog: { requestSec: 0.3, maxTokens: 1000 } });
    s.messages = [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second question' },
      { role: 'assistant', content: 'second answer' },
    ];
    fake.script = [{ hang: true }];
    return s;
  }

  it('gives up on a compaction request that never answers', async () => {
    const s = await stalled();
    const before = [...s.messages];
    expect(await Promise.race([s.compact(sig()), later(3000, 'still waiting')])).toBe('unfinished');
    expect(s.messages).toEqual(before);
    expect(s.perf.watchdogTrips).toBe(1);
    // Past the trigger (0.78) but below the trim level (0.95): only the cooldown keeps it from summarizing again.
    s.lastPromptTokens = Math.round(s.contextBudget * 0.9);
    expect(s.shouldCompact()).toBe(false);
  });

  it('says a summary cut off mid-reply did not finish, and leaves the conversation alone', async () => {
    const s = await stalled();
    const before = [...s.messages];
    fake.script = [{ content: '{"task": "half', truncate: true }];
    const outcome = await s.compact(sig());
    expect(outcome).toBe('unfinished');
    expect(s.messages).toEqual(before);
    expect(compactNotice(outcome).text).toMatch(/didn't finish.*unchanged/);
  });

  it('says there is nothing to compact only when the conversation is too short', async () => {
    const s = await stalled();
    s.messages = s.messages.slice(0, 1);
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
    const { Checkpoints } = await import('../src/checkpoints');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-loop-proj-'));
    writeFileSync(join(cwd, 'a.txt'), 'v1');
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('before', 0);
    expect(cp?.sha).toMatch(/^[0-9a-f]{40}$/);
    writeFileSync(join(cwd, 'a.txt'), 'v2');
    await cps.restore(cp!);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v1');
  });

  it('says once when it cannot snapshot', async () => {
    gitConfig('[[[ not a git config\n');
    const s = await session('code', { checkpoints: true });
    fake.script = [{ content: 'one' }, { content: 'two' }];
    const first = await collect(s.run('one', { signal: sig(), approve: yes }));
    const second = await collect(s.run('two', { signal: sig(), approve: yes }));
    expect(notices(first)).toEqual([expect.stringMatching(/checkpoint[\s\S]*\/rewind/i)]);
    expect(notices(second)).toEqual([]);
  });

  it('starts snapshotting once the git problem is fixed, without a restart', async () => {
    gitConfig('[[[ not a git config\n');
    const { Checkpoints } = await import('../src/checkpoints');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-loop-proj-'));
    writeFileSync(join(cwd, 'a.txt'), 'v1');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('before', 0)).toBeUndefined();
    gitConfig('');
    expect((await cps.snapshot('before', 1))?.sha).toMatch(/^[0-9a-f]{40}$/);
  });
});
