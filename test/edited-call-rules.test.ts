import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama, type Reply } from './fake-ollama';
import { realTempDir, stubHome } from './helpers';

/** What happens to a call the owner changes before allowing it: it is judged like a new one, but never asked about. */
const fake = new FakeOllama();
beforeAll(async () => {
  const data = realTempDir('edited-rules-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

let project: string;
beforeEach(() => {
  fake.reset();
  const home = realTempDir('edited-rules-home');
  stubHome(home);
  project = join(home, 'proj');
  mkdirSync(project);
  writeFileSync(join(project, 'keep.txt'), 'kept');
});
afterEach(() => {
  fake.responder = undefined;
});

const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const run = (command: string) => call('run_command', { command });
const edited = (command: string): ApprovalAnswer => ({ edit: { command } });

async function session(over: Partial<Config> = {}): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small', agent: 'small' },
    ...over,
  };
  return createSession({ config, mode: 'code', cwd: project, model: 'small' });
}

/** Run one turn, giving `answers` in order and then no; what it asked, and what the owner and the model were told. */
async function turn(s: Session, script: Reply[], answers: ApprovalAnswer[]) {
  fake.script = [...script, { content: 'done' }];
  const asked: ApprovalRequest[] = [];
  const events: AgentEvent[] = [];
  const approve = async (r: ApprovalRequest) => answers[asked.push(r) - 1] ?? ('no' as const);
  for await (const ev of s.run('go', { signal: new AbortController().signal, approve, interactive: true }))
    events.push(ev);
  const told = String(s.conversation.view.messages.find((m) => m.role === 'tool')?.content);
  const notices = events.flatMap((e) => (e.type === 'notice' ? [e.text] : [])).join('\n');
  return { asked: asked.map((r) => r.label), events, told, notices };
}

const kept = () => existsSync(join(project, 'keep.txt'));

describe('a command changed before it is allowed (#544)', () => {
  it('is not run when a deny rule covers it, and quail names the rule', async () => {
    const s = await session();
    s.settings.rules = { ...s.settings.rules, deny: ['run_command(ls*)', 'run_command(rm*)'] };
    const { asked, events, told, notices } = await turn(s, [run('echo one > ran.txt')], [edited('rm keep.txt')]);
    expect(kept()).toBe(true);
    expect(existsSync(join(project, 'ran.txt'))).toBe(false);
    expect(asked).toEqual(['echo one > ran.txt']);
    expect(notices).toContain('Nothing was run');
    for (const text of [notices, told]) expect(text).toContain('run_command(rm*)');
    expect(told).toContain('rm keep.txt');
    expect(told).toContain('This is not a no');
    expect(events.some((e) => e.type === 'tool_start')).toBe(false);
  });

  it('goes through the PreToolUse hooks, which see an unchanged one once', async () => {
    const s = await session();
    const log = join(project, 'hook.log');
    const hook = `echo "$QUAIL_COMMAND" >> ${log}; case "$QUAIL_COMMAND" in rm*) echo "no removing" >&2; exit 2;; esac`;
    s.settings.hooks = [{ event: 'PreToolUse', command: hook }];
    const seen = () => readFileSync(log, 'utf8').trim().split('\n');

    await turn(s, [run('echo a > a')], ['yes']);
    await turn(s, [run('echo b > b')], [edited('echo b > b')]);
    expect(seen()).toEqual(['echo a > a', 'echo b > b']);

    const { asked, notices, told } = await turn(await sameHooks(s), [run('echo c > c')], [edited('rm keep.txt')]);
    expect(kept()).toBe(true);
    expect(asked).toEqual(['echo c > c']);
    expect(seen().slice(2)).toEqual(['echo c > c', 'rm keep.txt']);
    for (const text of [notices, told]) expect(text).toContain('no removing');
    expect(notices).toContain('hook');
  });

  it('is not run in plan mode when it changes something', async () => {
    const s = await session();
    s.planMode = true;
    s.settings.rules = { ...s.settings.rules, ask: ['run_command(ls*)'] };
    const { asked, notices } = await turn(s, [run('ls')], [edited('rm keep.txt')]);
    expect(asked).toEqual(['ls']);
    expect(kept()).toBe(true);
    expect(notices).toContain('plan mode is read-only');
  });

  it('runs without a second question, as the command it is now', async () => {
    const s = await session();
    s.settings.rules = { ...s.settings.rules, ask: ['run_command(ls*)', 'run_command(rm*)'] };
    const { asked, events } = await turn(s, [run('ls')], [edited('rm keep.txt')]);
    expect(asked).toEqual(['ls']);
    expect(kept()).toBe(false);
    expect(events.find((e) => e.type === 'tool_start')).toMatchObject({ label: 'rm keep.txt', risk: 'exec' });
  });
});

/** A new session with the hooks of `s`, so its first tool result is this turn's. */
async function sameHooks(s: Session): Promise<Session> {
  const next = await session();
  next.settings.hooks = s.settings.hooks;
  return next;
}

it('says from a subagent too that a changed command was not run (#544)', async () => {
  const s = await session();
  fake.responder = (r) => (r.messages.at(-1)?.content.startsWith('[report]') ? { content: 'none' } : undefined);
  const script = [call('task', { task: 'write it', agent: 'general' }), run('echo one > ran.txt'), { content: 'ok' }];
  const { events, notices } = await turn(s, script, [{ edit: { command: 5 } }]);
  expect(existsSync(join(project, 'ran.txt'))).toBe(false);
  expect(notices).toMatch(/general agent: Nothing was run: .*can't run as you changed it/);
  const at = (type: string) => events.findIndex((e) => e.type === type);
  expect(at('notice')).toBeLessThan(events.findIndex((e) => e.type === 'tool_end' && e.name === 'task'));
});

describe('the build check quail offers, changed before it is allowed (#544)', () => {
  /** A project whose build quail finds, and a session that edits it. */
  async function building(): Promise<Session> {
    writeFileSync(join(project, 'tsconfig.json'), '{}');
    mkdirSync(join(project, 'node_modules/.bin'), { recursive: true });
    writeFileSync(join(project, 'node_modules/.bin/tsc'), '#!/bin/sh\n');
    chmodSync(join(project, 'node_modules/.bin/tsc'), 0o755);
    return session({ checks: { ...DEFAULTS.checks, auto: 'build', lspDiagnostics: false } });
  }
  const write = (path: string) => call('write_file', { path, content: 'x' });
  const checks = (events: AgentEvent[]) =>
    events.flatMap((e) => (e.type === 'tool_start' && e.name === 'check' ? [e.label] : []));

  it('runs as changed, and after later edits without asking again', async () => {
    const s = await building();
    const first = await turn(s, [write('a.txt')], ['yes', edited('echo checked >> check.log')]);
    expect(first.asked).toHaveLength(2);
    expect(checks(first.events)).toEqual(['echo checked >> check.log']);
    const second = await turn(s, [write('b.txt')], ['yes']);
    expect(second.asked).toHaveLength(1);
    expect(readFileSync(join(project, 'check.log'), 'utf8')).toBe('checked\nchecked\n');
  });

  it('is not run when a deny rule covers it, and quail says so', async () => {
    const s = await building();
    s.settings.rules = { ...s.settings.rules, deny: ['run_command(rm*)'] };
    const { events, notices } = await turn(s, [write('a.txt')], ['yes', edited('rm keep.txt')]);
    expect(checks(events)).toEqual([]);
    expect(kept()).toBe(true);
    expect(notices).toContain('run_command(rm*)');
  });

  it('is not run when a PreToolUse hook blocks it, and quail says what the hook said', async () => {
    const s = await building();
    const block = 'case "$QUAIL_COMMAND" in rm*) echo "no removing" >&2; exit 2;; esac';
    s.settings.hooks = [{ event: 'PreToolUse', command: block }];
    const { events, notices } = await turn(s, [write('a.txt')], ['yes', edited('rm keep.txt')]);
    expect(checks(events)).toEqual([]);
    expect(kept()).toBe(true);
    expect(notices).toContain('no removing');
  });

  it('is not remembered as allowed when the turn is stopped while a hook judges it', async () => {
    const s = await building();
    const judging = join(project, 'judging');
    const slow = `case "$QUAIL_COMMAND" in *checked*) touch ${judging}; sleep 20;; esac`;
    s.settings.hooks = [{ event: 'PreToolUse', command: slow }];
    fake.script = [write('a.txt'), { content: 'done' }];
    const stop = new AbortController();
    const poll = setInterval(() => existsSync(judging) && stop.abort(), 20);
    const answers: ApprovalAnswer[] = ['yes', edited('echo checked >> check.log')];
    const events: AgentEvent[] = [];
    const approve = async () => answers.shift() ?? 'no';
    for await (const ev of s.run('go', { signal: stop.signal, approve, interactive: true })) events.push(ev);
    clearInterval(poll);
    expect(stop.signal.aborted).toBe(true);
    expect(checks(events)).toEqual([]);
    expect((await turn(s, [write('b.txt')], ['yes', 'no'])).asked).toHaveLength(2);
    expect(existsSync(join(project, 'check.log'))).toBe(false);
  });
});
