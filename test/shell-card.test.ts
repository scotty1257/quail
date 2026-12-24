import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import type { ToolResult } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { FakeOllama } from './fake-ollama';
import { tempDir } from './helpers';

/** The cards of real commands, through the tool and, for a failing compile, through the tool runner. */
const run = async (command: string, cwd = tempDir('shell-card'), timeout_sec?: number): Promise<ToolResult> => {
  const ctx = { cwd, config: structuredClone(DEFAULTS), signal: new AbortController().signal };
  return (await runCommandTool.run({ command, timeout_sec } as never, ctx as never)) as ToolResult;
};

beforeEach(() => vi.stubEnv('SHELL', '/bin/sh'));
afterEach(() => vi.unstubAllEnvs());

describe('run_command cards', () => {
  it('leaves the output and summary as they were', async () => {
    const r = await run("echo '[1,2,3]'");
    expect(r.card).toEqual({ kind: 'json', text: '[1,2,3]' });
    expect(r.output).toBe('[1,2,3]\n[exit 0]');
    expect(r.summary).toBe('exit 0 · 1 line');
    expect(r.display).toBe('[1,2,3]');
    expect(r.isError).toBe(false);
  });

  it('tells the detectors that the command failed', async () => {
    const cwd = tempDir('shell-card-warn');
    writeFileSync(join(cwd, 'build.sh'), "echo 'a.c:1:2: warning: unused'; exit $1");
    expect((await run('sh build.sh 0', cwd)).card?.kind).toBe('problems');
    expect((await run('sh build.sh 1', cwd)).card).toBeUndefined();
  });

  it('gives a lone value no card', async () => {
    expect((await run('echo 42')).card).toBeUndefined();
  });

  it('makes a table of a real git log piped to head, and none of git status', async () => {
    const cwd = tempDir('shell-card-git');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'first');
    git('commit', '-q', '--allow-empty', '-m', 'second');
    const log = await run('git log --oneline | head', cwd);
    expect(log.card).toMatchObject({ kind: 'table', columns: [{ label: 'Commit' }, { label: 'Subject' }] });
    expect(log.card?.kind === 'table' && log.card.rows).toHaveLength(2);
    expect((await run('git log', cwd)).card).toMatchObject({ kind: 'table', rows: expect.any(Array) });
    expect((await run('git status', cwd)).card).toBeUndefined();
  });

  it('gives a stopped command no card: its output is only part of it', async () => {
    const r = await run("echo '[1,2,3]'; sleep 5", undefined, 0.3);
    expect(r.output).toContain('timed out');
    expect(r.card).toBeUndefined();
  }, 10_000);

  it('gives output the tool itself had to cut no card', async () => {
    const r = await run("echo 'a.c:1:1: error: x'; yes abcdefghi | head -n 250000; echo 'a.c:2:1: error: y'");
    expect(r.card).toBeUndefined();
  }, 20_000);
});

describe('a compile that fails, in a conversation', () => {
  const fake = new FakeOllama();
  beforeAll(() => fake.start());
  afterAll(() => fake.close());

  it('keeps its problems card', async () => {
    const { createSession } = await import('../src/modes');
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      memory: { ...DEFAULTS.memory, capture: 'off' },
      models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
    };
    const cwd = tempDir('shell-card-run');
    const script = 'for i in $(seq 1 40); do echo "src/a.ts($i,5): error TS2345: Bad $i."; done; exit 2';
    writeFileSync(join(cwd, 'build.sh'), script);
    const command = 'sh build.sh';
    const s = await createSession({ config, mode: 'code', cwd, model: 'small' });
    fake.script = [
      { tool_calls: [{ function: { name: 'run_command', arguments: { command } } }] },
      { content: 'Done.' },
    ];
    const events: AgentEvent[] = [];
    for await (const ev of s.run('build it', { signal: new AbortController().signal, approve: async () => 'yes' }))
      events.push(ev);
    const end = events.find((e) => e.type === 'tool_end');
    const result = end?.type === 'tool_end' ? end.result : undefined;
    expect(result?.isError).toBe(true);
    expect(result?.card?.kind === 'problems' && result.card.items).toHaveLength(40);
  }, 20_000);
});
