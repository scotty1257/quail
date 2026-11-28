import { existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { canSandbox } from '../src/tools/shell';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
const dir = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `quail-${name}-`)));

beforeAll(async () => {
  const data = dir('hook-sandbox-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

let home: string;
let project: string;
beforeEach(() => {
  fake.reset();
  home = dir('hook-sandbox-home');
  project = join(home, 'proj');
  mkdirSync(join(project, 'bin'), { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(home, '.config', 'quail'));
  vi.stubEnv('SHELL', '/bin/sh');
  // The sandbox denies writes to PATH folders inside the project, so a write to bin/ shows whether a command ran in it.
  vi.stubEnv('PATH', [join(project, 'bin'), '/usr/bin', '/bin'].join(':'));
});

/** A hook or check that leaves `bin/<name>` behind when it ran outside the sandbox. */
const plant = (name: string) => `echo planted > bin/${name}; true`;

async function runTurn(patch: Partial<Config>, auto: boolean, cwd = project) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: {
      verify: plant('verify'),
      afterEdit: plant('after-edit'),
      maxRounds: 1,
      auto: 'off',
      lspDiagnostics: false,
    },
    hooks: [
      { event: 'UserPromptSubmit', command: plant('prompt') },
      { event: 'PreToolUse', command: plant('pre') },
      { event: 'PostToolUse', command: plant('post') },
      { event: 'Stop', command: plant('stop') },
    ],
    ...patch,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  const s = await createSession({ config, mode: 'code', cwd, model: 'small' });
  s.auto = auto;
  fake.script = [
    { tool_calls: [{ function: { name: 'write_file', arguments: { path: 'x.txt', content: 'x' } } }] },
    { content: 'done' },
  ];
  const evs: AgentEvent[] = [];
  for await (const e of s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

const NAMES = ['prompt', 'pre', 'post', 'stop', 'verify', 'after-edit'];
const planted = () => NAMES.filter((n) => existsSync(join(project, 'bin', n)));

describe('hooks and checks in auto mode', () => {
  it.runIf(canSandbox)(
    'run inside the sandbox, like run_command',
    async () => {
      await runTurn({}, true);
      expect(existsSync(join(project, 'x.txt'))).toBe(true);
      expect(planted()).toEqual([]);
    },
    20_000,
  );

  it('run as before when auto mode is off', async () => {
    await runTurn({}, false);
    expect(planted()).toEqual(NAMES);
  }, 20_000);

  it('run as before when the sandbox is turned off', async () => {
    await runTurn({ sandbox: false }, true);
    expect(planted()).toEqual(NAMES);
  }, 20_000);

  it.runIf(canSandbox)(
    'say when the sandbox stopped a write',
    async () => {
      const fail = (name: string) => `echo planted > bin/${name}`;
      const evs = await runTurn(
        {
          checks: { verify: '', afterEdit: fail('check'), maxRounds: 1, auto: 'off', lspDiagnostics: false },
          hooks: [{ event: 'PostToolUse', command: fail('hook') }],
        },
        true,
      );
      const notices = evs.filter((e) => e.type === 'notice').map((e) => (e as { text: string }).text);
      expect(notices.join('\n')).toMatch(/auto mode's sandbox.*sandbox = false/);
      expect(fake.requests[1].messages.at(-1)!.content).toMatch(/auto mode's sandbox.*sandbox = false/);
    },
    20_000,
  );

  it.runIf(canSandbox)(
    'run outside the sandbox in the home folder, and say so once',
    async () => {
      mkdirSync(join(home, 'bin'));
      vi.stubEnv('PATH', [join(home, 'bin'), '/usr/bin', '/bin'].join(':'));
      const evs = await runTurn({}, true, home);
      expect(NAMES.filter((n) => existsSync(join(home, 'bin', n)))).toEqual(NAMES);
      const notices = evs.filter((e) => e.type === 'notice' && /home folder/.test((e as { text: string }).text));
      expect(notices).toHaveLength(1);
    },
    20_000,
  );
});
