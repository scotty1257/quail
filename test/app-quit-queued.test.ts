import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Ready from '../src/agent/ready';
import { type Config, DEFAULTS } from '../src/config';
import { FollowupQueue, unsentNote } from '../src/interaction/followups';
import { LET_GO_MS } from '../src/interaction/heldkey';
import { createSession } from '../src/modes';
import { commandsDir } from '../src/paths';
import { App } from '../src/ui/app';
import { FakeOllama } from './fake-ollama';
import { WAIT_FOR_GO } from './helpers';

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

/** The folders of the apps a test opened. */
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) writeFileSync(join(folder, 'go'), ''); // what a failed test left waiting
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
async function start(capture: 'off' | 'ask' = 'off') {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    local: { ...DEFAULTS.local, start: false, port: 9 },
    memory: { ...DEFAULTS.memory, capture },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-quit-cwd-'));
  folders.push(cwd);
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
  return { app, cwd, followups, session, type };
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
    writeFileSync(join(commandsDir(), 'slow.md'), `Check $1: !\`${WAIT_FOR_GO}; echo done\``);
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
      vi.stubEnv('QUAIL_CONFIG_DIR', undefined);
    }
  });
});

describe('sending a message again while quail is leaving', () => {
  it.each(['/retry', '/edit'])(
    '%s sends nothing once its hook ends behind the offer to remember things',
    async (line) => {
      fake.reset();
      const facts = JSON.stringify({ facts: ['Lives in Porto'] });
      fake.responder = (r) => ({ content: JSON.stringify(r).includes('"facts"') ? facts : 'Answered.' });
      const { app, cwd, session, type } = await start('ask');
      const answers = () => session.conversation.view.messages.filter((m) => m.role === 'assistant').length;
      try {
        for (const [i, line] of ['I live in Porto.', 'My name is Ann.'].entries()) {
          await type(line);
          await until(() => answers() === i + 1, 'the answer');
          await wait(300);
        }
        const waits = `touch asked; ${WAIT_FOR_GO}; touch ended`;
        session.settings.hooks.push({ event: 'UserPromptSubmit', command: waits });
        await type(line);
        if (line === '/edit') {
          await wait(LET_GO_MS); // or it would be the Enter that ran /edit, still held down
          await type(' with changes');
        }
        await until(() => existsSync(join(cwd, 'asked')), 'the hook');
        await type('/exit');
        await until(() => fake.requests.length === 3, 'the question what to remember');
        await wait(300);
        writeFileSync(join(cwd, 'go'), '');
        await until(() => existsSync(join(cwd, 'ended')), 'the end of the hook');
        await wait(300);
        expect(fake.requests).toHaveLength(3);
        expect(answers()).toBe(2);
      } finally {
        app.unmount();
      }
    },
  );
});

describe('unsentNote', () => {
  it('shows what was typed, so it can be copied into the next run', () => {
    expect(unsentNote([])).toBeUndefined();
    expect(unsentNote(['and then book the train'])).toBe('not sent: and then book the train');
    expect(unsentNote(['one', '/review src', 'two\nlines'])).toBe('not sent:\none\n/review src\ntwo\nlines');
  });

  it('holds what a paste into the prompt would keep, for a text that came another way', () => {
    expect(unsentNote(['a\x1b[31mred\x07'])).toBe('not sent: ared');
    expect(unsentNote(['one\rtwo \x1b]0;x\x07three \u202efour'])).toBe('not sent:\none\ntwo three four');
  });

  it('keeps every text whole, whatever the one before it ends with', () => {
    for (const unfinished of ['\x1b]0;x', '\x9d0;x', '\x1bPx', '\x90x'])
      expect(unsentNote([`one ${unfinished}`, 'two', 'three'])).toBe('not sent:\none \ntwo\nthree');
  });
});
