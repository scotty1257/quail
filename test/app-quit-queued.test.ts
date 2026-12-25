import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Ready from '../src/agent/ready';
import { type Config, DEFAULTS } from '../src/config';
import { FollowupQueue, unsentNote } from '../src/interaction/followups';
import { createSession } from '../src/modes';
import { commandsDir } from '../src/paths';
import { App } from '../src/ui/app';
import { FakeOllama } from './fake-ollama';

/* Quitting the terminal app while a follow-up waits behind a turn, or while what was typed is still made ready. */
const fake = new FakeOllama();

/** A message with these words is never ready, as one whose picture waits for a vision check that doesn't end. */
const PICTURE = 'look at this picture';
vi.mock('../src/agent/ready', async (original) => {
  const real = await original<typeof Ready>();
  return {
    ...real,
    readyMessage: (...args: Parameters<typeof real.readyMessage>) =>
      args[1].text === PICTURE ? new Promise<never>(() => {}) : real.readyMessage(...args),
  };
});

beforeAll(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-app-quit-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string) {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

/** The app in a chat, with what it leaves in the queue, and a way to type a line. */
async function start() {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    local: { ...DEFAULTS.local, start: false, port: 9 },
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-quit-cwd-'));
  const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  Object.assign(stdout, { columns: 120, rows: 40 });
  const followups = new FollowupQueue();
  const props = { session, version: 'test', showBanner: false, followups };
  const app = render(createElement(App, props), {
    stdin,
    stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const type = async (line: string) => {
    stdin.push(line);
    await wait(60);
    stdin.push('\r');
    await wait(60);
  };
  await wait(200);
  return { app, cwd, followups, type };
}

describe('quitting with something not sent yet', () => {
  it('leaves a follow-up unsent and in the queue', async () => {
    fake.responder = () => ({ hang: true });
    const { app, followups, type } = await start();
    await type('Plan my trip to Porto.');
    await until(() => fake.requests.length > 0, 'the turn');
    await type('and then book the train');
    await until(() => followups.length === 1, 'the follow-up in the queue');
    await type('/exit');
    await app.waitUntilExit();
    await wait(100);
    expect(followups.waiting()).toEqual(['and then book the train']);
    expect(JSON.stringify(fake.requests)).not.toContain('book the train');
  });

  it('says a command whose shell part still ran, and a message still being checked', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-app-quit-own-')));
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(join(commandsDir(), 'slow.md'), 'Check $1: !`while [ ! -e go ]; do sleep 0.05; done; echo done`');
    fake.reset();
    const { app, cwd, followups, type } = await start();
    try {
      await type('/slow trains');
      await type(PICTURE);
      await type('/exit');
      await app.waitUntilExit();
      expect(followups.waiting()).toEqual(['/slow trains', PICTURE]);
      writeFileSync(join(cwd, 'go'), '');
      await wait(300);
      expect(fake.requests).toHaveLength(0);
    } finally {
      writeFileSync(join(cwd, 'go'), '');
      vi.stubEnv('QUAIL_CONFIG_DIR', undefined);
    }
  });
});

describe('unsentNote', () => {
  it('shows what was typed, so it can be copied into the next run', () => {
    expect(unsentNote([])).toBeUndefined();
    expect(unsentNote(['and then book the train'])).toBe('not sent: and then book the train');
    expect(unsentNote(['one', '/review src', 'two\nlines'])).toBe('not sent:\none\n/review src\ntwo\nlines');
    expect(unsentNote(['a\x1b[31mred\x07'])).toBe('not sent: a[31mred');
  });
});
