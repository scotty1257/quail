import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { lookBefore, printedTaint } from '../src/agent/egress';
import { type Config, DEFAULTS } from '../src/config';
import { envValues } from '../src/tools/envvalues';
import { FakeOllama } from './fake-ollama';
import { fullscreenApp, until } from './fullscreen-app';
import { realTempDir, stubHome } from './helpers';
import { isRunInSandbox } from './own-sandbox';

/*
 * A folder in the project that never answers, such as a network drive that is gone: the look for environment files
 * gives up on it, quail goes on meanwhile, and the command runs.
 */

/** Folders whose listing never comes until the test lets go of them. */
const hanging = vi.hoisted(() => ({ folders: new Map<string, Promise<void>>(), asked: [] as string[] }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof FsPromises>();
  const readdir = async (path: string, o: { withFileTypes: true }) => {
    hanging.asked.push(path);
    await hanging.folders.get(path);
    return real.readdir(path, o);
  };
  return { ...real, readdir, default: { ...real, readdir } };
});

const fake = new FakeOllama();
beforeAll(async () => {
  await fake.start();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});

let project: string;
let letGo: () => void;
beforeEach(() => {
  fake.reset();
  const home = realTempDir('env-hang');
  stubHome(home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(home, 'config'));
  vi.stubEnv('QUAIL_DATA_DIR', join(home, 'data'));
  vi.stubEnv('QUAIL_DB', join(home, 't.db'));
  project = join(home, 'proj');
  for (const folder of ['drive', 'src']) mkdirSync(join(project, folder), { recursive: true });
  writeFileSync(join(project, '.env'), 'API_KEY=invented\n');
  writeFileSync(join(project, 'src/.env'), 'SRC_KEY=invented\n');
  hanging.asked = [];
  hanging.folders.set(join(project, 'drive'), new Promise((resolve) => (letGo = resolve)));
});
afterEach(() => {
  letGo();
  hanging.folders.clear();
});

const asksForDrive = () => hanging.asked.filter((path) => path === join(project, 'drive')).length;

it('gives up on the folder after half a second, and quail goes on meanwhile', async () => {
  let ticks = 0;
  const clock = setInterval(() => ticks++, 20);
  const started = performance.now();
  const look = await envValues(project);
  clearInterval(clock);
  expect(performance.now() - started).toBeLessThan(2000);
  expect(ticks).toBeGreaterThan(5);
  expect(look.isComplete).toBe(false);
  expect([...look.values.keys()]).toContain('.env');
});

it('does not ask the folder again while it has not answered, and looks in the others', async () => {
  await envValues(project);
  const started = performance.now();
  const look = await envValues(project);
  expect(performance.now() - started).toBeLessThan(400);
  expect(asksForDrive()).toBe(1);
  expect(look.isComplete).toBe(false);
  expect([...look.values.keys()].sort()).toEqual(['.env', 'src/.env']);
  letGo();
  await vi.waitFor(async () => expect((await envValues(project)).isComplete).toBe(true));
});

it('looks in the project folder itself also when two others never answer', async () => {
  const other = join(project, 'other');
  mkdirSync(other);
  let free = () => {};
  hanging.folders.set(other, new Promise((resolve) => (free = resolve)));
  try {
    await envValues(project);
    await envValues(project);
    const look = await envValues(project);
    expect([...look.values.keys()]).toEqual(['.env']);
    expect(look.isComplete).toBe(false);
  } finally {
    free();
  }
});

it('asks the folder once for several commands at the same time', async () => {
  const looks = await Promise.all([1, 2, 3, 4].map(() => envValues(project)));
  expect(asksForDrive()).toBe(1);
  for (const { values } of looks) expect([...values.keys()]).toContain('.env');
});

it('says so when a project has more folders than it looks in', async () => {
  letGo();
  await vi.waitFor(async () => expect((await envValues(project)).isComplete).toBe(true));
  for (let i = 0; i < 200; i++) mkdirSync(join(project, `d${i}`));
  expect((await envValues(project)).isComplete).toBe(false);
});

it('keeps what the words of the command say when the look was not finished', async () => {
  const args = { command: 'cat src/.env; rm src/.env' };
  const before = await lookBefore('run_command', args, { cwd: project });
  writeFileSync(join(project, 'src/.env'), '');
  expect(await printedTaint('run_command', '', project, undefined, before)).toMatch(/src\/\.env/);
  const other = await lookBefore('run_command', { command: 'ls src' }, { cwd: project });
  expect(await printedTaint('run_command', 'a.ts', project, undefined, other)).toBeUndefined();
});

async function session() {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    autoApprove: true,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small', agent: 'small' },
  };
  return createSession({ config, mode: 'code', cwd: project, model: 'small' });
}

const calls = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

it.each([
  ['the model', [calls('run_command', { command: 'echo ran > out.txt' })]],
  [
    'a subagent',
    [
      calls('task', { task: 'Run the command.', agent: 'general' }),
      calls('run_command', { command: 'echo ran > out.txt' }),
    ],
  ],
])('does not run a command of %s that is stopped during the look', async (_, script) => {
  const s = await session();
  fake.script = [...script, { content: 'done' }];
  const stop = new AbortController();
  const turn = (async () => {
    for await (const _event of s.run('go', { signal: stop.signal, approve: async () => 'yes' })) {
    }
  })();
  await vi.waitFor(() => expect(asksForDrive()).toBe(1), 10_000);
  stop.abort();
  stop.abort();
  await turn;
  expect(existsSync(join(project, 'out.txt'))).toBe(false);
  const { messages } = s.conversation.view;
  const asked = messages.flatMap((m) => m.tool_calls ?? []);
  expect(asked).toHaveLength(1);
  expect(messages.filter((m) => m.role === 'tool')).toHaveLength(1);
});

it.skipIf(isRunInSandbox)('runs a command of the model', async () => {
  const s = await session();
  const command = 'f=API; grep -h "$f" .e""nv; echo ran > out.txt';
  fake.script = [{ tool_calls: [{ function: { name: 'run_command', arguments: { command } } }] }, { content: 'done' }];
  for await (const _ of s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' })) {
  }
  expect(existsSync(join(project, 'out.txt'))).toBe(true);
  expect(s.egress.taint).toMatch(/\.env/);
});

it('stops a typed command that has not started yet', { timeout: 30_000 }, async () => {
  const a = await fullscreenApp(fake, { columns: 100, rows: 30 });
  try {
    a.session.cwd = project;
    await a.press('!echo ran > out.txt\r');
    await until(() => asksForDrive() > 0, 'the look to reach the drive');
    await a.press('\u001b');
    await until(() => a.has('Nothing was run'), 'the command to stop');
    expect(existsSync(join(project, 'out.txt'))).toBe(false);
  } finally {
    a.stop();
  }
});
