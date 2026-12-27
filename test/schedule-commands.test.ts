import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../src/cli/args';
import { listText, scheduleCommand } from '../src/cli/schedule';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { closeDb } from '../src/store/db';
import { addSchedule, listSchedules, noteEnded, noteStarted, scheduleById } from '../src/store/schedules';
import type * as surfaces from '../src/util/surface';
import { fakeLaunchd } from './fake-launchd';
import { FakeOllama } from './fake-ollama';
import { tempDir } from './helpers';

/** `quail schedule` and `/schedule`, with a launchd and a program of their own. */
const mac = vi.hoisted(() => ({ launchd: undefined as unknown, surface: 'terminal' }));
vi.mock('../src/schedule/launchd', async (original) => ({
  ...(await original<typeof import('../src/schedule/launchd')>()),
  macLaunchd: () => mac.launchd,
}));
vi.mock('../src/schedule/program', async (original) => ({
  ...(await original<typeof import('../src/schedule/program')>()),
  quailProgram: () => ['/bin/sh', '/bin/cat'],
}));
vi.mock('../src/util/surface', async (original) => ({
  ...(await original<typeof surfaces>()),
  surface: () => mac.surface,
}));

let printed: string[];
let platform: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', join(tempDir('schedule-commands'), 'quail'));
  mac.launchd = fakeLaunchd();
  mac.surface = 'terminal';
  printed = [];
  vi.spyOn(console, 'log').mockImplementation((line) => void printed.push(String(line)));
  vi.spyOn(process.stderr, 'write').mockImplementation((line) => printed.push(String(line)) > 0);
  platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
});
afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  closeDb();
});

const config: Config = structuredClone(DEFAULTS);
const cli = async (...rest: string[]) => {
  printed = [];
  await scheduleCommand(config, { rest } as unknown as CliArgs);
  return printed.join('\n').trim();
};

describe('quail schedule', () => {
  it('makes, lists and removes one', async () => {
    expect(await cli()).toMatch(/^No schedules yet\..*\n {2}quail schedule add "weekdays 8:00"/);
    expect(await cli('add', 'weekdays 8:00', 'What is due?')).toMatch(/^✓ Schedule 1 runs weekdays 8:00, next /);
    noteStarted(1);
    noteEnded(1, { session: 'abcdef0123456789' });
    expect(await cli()).toMatch(
      /^1 {2}weekdays 8:00 {2}What is due\?\n {3}next .* · answered .* \(quail -r abcdef01\)$/,
    );
    expect(process.exitCode).toBeUndefined();
    expect(await cli('rm', '1')).toMatch(/^✓ Schedule 1 is removed/);
    expect(listSchedules()).toEqual([]);
  });

  it('ends with 1 and a sentence when it can’t', async () => {
    expect(await cli('add', '8am', 'What is due?')).toMatch(
      /✗ "8am What" is not a time quail knows|✗ "8am.*Use one of: hourly/,
    );
    expect(process.exitCode).toBe(1);
  });

  it('says where schedules are on a computer without launchd', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(await cli('add', 'hourly', 'news')).toMatch(/Schedules run on a Mac/);
    expect(process.exitCode).toBe(1);
    expect(listSchedules()).toEqual([]);
  });

  it('prints nothing a terminal would act on, whatever a server had to say', () => {
    const row = {
      id: 1,
      timing: 'hourly',
      prompt: 'a\u001b]0;x\u0007b',
      next: 'next',
      last: 'failed: \u001b[2J',
      wrong: true,
    };
    expect(listText([row]).replace(/\u001b\[[\d;]*m/g, '')).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
  });
});

/** Runs a slash command and returns what it said and the notices, by tone. */
async function slash(line: string, over: Partial<CommandHost> = {}) {
  const said: string[] = [];
  const notices: [string, string | undefined][] = [];
  const host = {
    ...{ atThisMachine: true, busy: () => false, session: () => ({ config }) },
    ...{ say: (text: string) => said.push(text), notice: (text: string, tone?: string) => notices.push([text, tone]) },
    ...over,
  } as unknown as CommandHost;
  expect(await runCommand(host, line)).toBe('ran');
  return { said, notices };
}

describe('/schedule', () => {
  it('does the same in a conversation', async () => {
    expect((await slash('/schedule')).said[0]).toContain('`/schedule add "weekdays 8:00"');
    const added = await slash('/schedule add "mon,thu 18:00" "Is *anything* due?"');
    expect(added.notices).toEqual([[expect.stringMatching(/^Schedule 1 runs mon,thu 18:00/), 'ok']]);
    expect(listSchedules()[0].prompt).toBe('Is *anything* due?');
    const [list] = (await slash('/schedule list')).said;
    expect(list).toMatch(/^\*\*Schedules\*\*\n\n- `1` \*\*mon,thu 18:00\*\* Is \\\*anything\\\* due\?/);
    expect((await slash('/schedule add weekday 8:00 x')).notices[0]).toEqual([
      expect.stringContaining('Use one of: hourly'),
      'warn',
    ]);
    expect((await slash('/schedule rm 1')).notices[0][1]).toBe('ok');
  });

  it('says that schedules run on the Mac to whoever isn’t at it', async () => {
    const text = expect.stringMatching(/^Schedules run on the Mac.*Quail\.app/);
    const add = '/schedule add hourly news';
    expect((await slash(add, { atThisMachine: undefined })).notices).toEqual([[text, 'warn']]);
    expect((await slash(add, { atThisMachine: false })).notices).toEqual([[text, 'warn']]);
    mac.surface = 'web';
    expect((await slash(add)).notices).toEqual([[text, 'warn']]);
    expect(listSchedules()).toEqual([]);
  });
});

describe('/schedule from a client of the engine', () => {
  const fake = new FakeOllama();
  beforeAll(() => fake.start());
  afterAll(() => fake.close());

  /** The notices after typing `line` in a new conversation, in Quail.app's window (`operator`) or in a browser. */
  async function typed(line: string, operator: boolean) {
    const cwd = realpathSync(tempDir('schedule-hub'));
    const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
    const hub = new SessionHub({ config: { ...config, host: fake.host, models }, roots: [cwd] });
    const frames: Frame[] = [];
    const conn = hub.attach({ send: (f) => frames.push(f) }, { operator });
    const request = (method: string, params: object) =>
      conn.handle({ kind: 'request', requestId: method, method, params } as Extract<Frame, { kind: 'request' }>);
    await request('session.open', { cwd, mode: 'chat' });
    const opened = frames.find((f) => f.kind === 'reply');
    const sessionId = (opened as { result?: { sessionId: string } }).result?.sessionId;
    await request('command.invoke', { sessionId, line });
    await hub.closeAll();
    return frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'notice' ? [f.event.text] : []));
  }

  it('makes one for the desktop app’s own window, and none for a browser', async () => {
    expect(await typed('/schedule add hourly news', false)).toEqual([
      expect.stringMatching(/^Schedules run on the Mac/),
    ]);
    expect(listSchedules()).toEqual([]);
    expect(await typed('/schedule add hourly news', true)).toEqual([expect.stringMatching(/^Schedule 1 runs hourly/)]);
    expect(listSchedules()).toMatchObject([{ timing: 'hourly', prompt: 'news' }]);
  });
});

/**
 * The run launchd starts, as a process of its own: with the program built from the sources, the environment a plist
 * gives, and the fake notifier.
 */
describe.runIf(process.platform === 'darwin')('quail schedule fire', () => {
  const repo = resolve(import.meta.dirname, '..');
  // In dist/ (ignored by git) so the bundle's imports resolve against node_modules, as headless.test.ts does.
  const bundle = join(repo, 'dist', `schedule-fire-${process.pid}.mjs`);
  beforeAll(async () => {
    await build({
      ...{ entryPoints: [join(repo, 'src', 'cli.tsx')], outfile: bundle, bundle: true, platform: 'node' },
      ...{ format: 'esm', target: 'node22', packages: 'external', jsx: 'automatic', logLevel: 'error' },
    });
  }, 60_000);
  afterAll(() => rmSync(bundle, { force: true }));

  it('says in a notification what is wrong with a config.toml that can’t be read', () => {
    const home = tempDir('schedule-fire');
    const conf = join(home, 'config');
    mkdirSync(conf);
    writeFileSync(join(conf, 'config.toml'), 'models = "never closed\n');
    vi.stubEnv('QUAIL_DATA_DIR', join(home, 'data', 'quail'));
    const id = addSchedule({ timing: 'daily 8:00', prompt: 'news', above: 0 });
    closeDb();
    const seen = join(home, 'seen');
    const notifier = join(home, 'osascript');
    writeFileSync(notifier, `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\n`);
    chmodSync(notifier, 0o755);
    const r = spawnSync(process.execPath, [bundle, 'schedule', 'fire', String(id)], {
      env: {
        ...{ PATH: process.env.PATH, HOME: home, QUAIL_CONFIG_DIR: conf, QUAIL_DATA_DIR: join(home, 'data', 'quail') },
        ...{ QUAIL_LAUNCHCTL_BIN: process.env.QUAIL_LAUNCHCTL_BIN, QUAIL_OSASCRIPT_BIN: notifier },
      },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(seen, 'utf8')).toMatch(/Schedule 1 \(daily 8:00\) failed: .*config\.toml/);
    expect(scheduleById(id)?.failure).toMatch(/config\.toml/);
  }, 60_000);
});
