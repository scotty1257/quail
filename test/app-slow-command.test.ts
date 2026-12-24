import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { FollowupQueue } from '../src/interaction/followups';
import type * as Mcp from '../src/mcp';
import { promptCommands } from '../src/mcp/prompts';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { FakeOllama, held } from './fake-ollama';
import { WAITS_FOR_GATE } from './shell-gate';

/*
 * A custom command whose shell part takes a moment, in the terminal app: what is typed after it runs after it. /slow
 * waits until the test opens its gate, and the MCP prompt /files:summary until `serverAnswers`.
 */
let serverAnswers = Promise.resolve();
vi.mock('../src/mcp', async (original) => ({
  ...(await original<typeof Mcp>()),
  mcpPromptCommands: () =>
    promptCommands([
      {
        name: 'files',
        prompts: [{ name: 'summary' }],
        getPrompt: async () => {
          await serverAnswers;
          return 'Sum up the files.';
        },
      },
    ]),
}));

const fake = new FakeOllama();
let cwd = '';
let quit: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-app-slow-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  vi.stubEnv('SHELL', '/bin/sh');
  mkdirSync(join(data, 'commands'));
  writeFileSync(join(data, 'commands', 'slow.md'), `Slow command. !\`${WAITS_FOR_GATE}\``);
  await fake.start();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(() => {
  fake.reset();
  serverAnswers = Promise.resolve();
  cwd = mkdtempSync(join(tmpdir(), 'quail-app-slow-cwd-'));
});
afterEach(async () => {
  // First, whatever the test did, so its command does not wait on.
  openGate();
  await quit?.();
  quit = undefined;
  rmSync(cwd, { recursive: true, force: true });
});

const openGate = () => writeFileSync(join(cwd, 'gate'), '');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = (check: () => boolean, what: string) =>
  vi.waitFor(
    () => {
      if (!check()) throw new Error(`timed out waiting for ${what}`);
    },
    { timeout: 10_000, interval: 20 },
  );
const started = () => until(() => existsSync(join(cwd, 'started')), 'the shell part');

/** What the row of a command says while its message is being written. */
const PREPARING = 'preparing the command: ';

/** What each request asked last, oldest first. */
const asked = () =>
  fake.requests.map((r) => {
    const last = (r as { messages: { role: string; content: string }[] }).messages.findLast((m) => m.role === 'user');
    return ['Slow command.', 'first', 'after'].find((words) => last?.content.includes(words));
  });

async function openApp() {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const out = new PassThrough();
  let screen = '';
  out.on('data', (chunk) => {
    screen = String(chunk);
  });
  const stdout = Object.assign(out, { columns: 120, rows: 40 }) as unknown as NodeJS.WriteStream;
  const followups = new FollowupQueue();
  const app = render(createElement(App, { session, version: 'test', showBanner: false, followups }), {
    stdin,
    stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  quit = async () => {
    app.unmount();
    await app.waitUntilExit();
  };
  await wait(200);
  return {
    session,
    followups,
    screen: () => screen,
    press: (key: string) => stdin.push(key),
    closed: () => app.waitUntilExit(),
    async type(line: string) {
      stdin.push(line);
      await wait(60);
      stdin.push('\r');
      await wait(60);
    },
  };
}

describe('a command whose shell part takes a moment, in the terminal', () => {
  it('runs before what is typed after it', { timeout: 20_000 }, async () => {
    const app = await openApp();
    fake.script = [{ content: 'One.' }, { content: 'Two.' }];
    await app.type('/slow ');
    await started();
    await app.type('after');
    await until(() => app.followups.length === 2, 'the message to wait');
    expect(app.screen()).toContain('queued: after');
    expect(fake.requests).toHaveLength(0);
    openGate();
    await until(() => fake.requests.length === 2, 'both turns');
    expect(asked()).toEqual(['Slow command.', 'after']);
    expect(JSON.stringify(fake.requests[0])).toContain('opened');
  });

  it('keeps its place behind a running turn, also when that ends first', { timeout: 20_000 }, async () => {
    const app = await openApp();
    fake.script = [
      { content: 'one two three four five six', delayMs: 60 },
      { content: 'Slow.' },
      { content: 'After.' },
    ];
    await app.type('first');
    await until(() => fake.requests.length === 1, 'the first turn');
    await app.type('/slow ');
    await app.type('after');
    expect(app.followups.waiting()).toEqual(['/slow ', 'after']);
    expect(app.screen()).toContain('queued: /slow');
    await until(() => app.screen().includes(`${PREPARING}/slow`), 'the command’s turn to come');
    await wait(100);
    expect(asked()).toEqual(['first']);
    openGate();
    await until(() => fake.requests.length === 3, 'every turn');
    expect(asked()).toEqual(['first', 'Slow command.', 'after']);
  });

  it.each([
    ['with nothing before it', []],
    ['after its turn came in the queue', ['first']],
  ])('is among what was not sent when quail quits while it is prepared, %s', { timeout: 20_000 }, async (_, before) => {
    const app = await openApp();
    fake.script = [{ content: 'One.', delayMs: 60 }];
    for (const line of before) {
      await app.type(line);
      await until(() => fake.requests.length === 1, 'the first turn');
    }
    await app.type('/slow ');
    await started();
    await until(() => app.screen().includes(`${PREPARING}/slow`), 'the command’s turn to come');
    await app.type('after');
    await app.type('/exit');
    await app.closed();
    expect(app.followups.waiting()).toEqual(['/slow ', 'after']);
    expect(asked()).toEqual(before);
  });

  it('comes back to the prompt with Escape, and what is typed after it goes', { timeout: 20_000 }, async () => {
    const app = await openApp();
    fake.script = [{ content: 'Yes.' }];
    await app.type('/slow ');
    await started();
    await app.type('after');
    app.press('\x1b');
    await until(() => fake.requests.length === 1, 'the next message');
    openGate();
    await wait(100);
    expect(asked()).toEqual(['after']);
    expect(app.screen()).toContain('› /slow');
    expect(app.screen()).not.toContain(PREPARING);
  });

  it('ends all its shell part started, when it comes back', { timeout: 20_000 }, async () => {
    // As WAITS_FOR_GATE, but in a child of the shell, which goes on when only the shell is ended.
    const counts = `(${WAITS_FOR_GATE.replace('sleep', 'echo x >> ticks; sleep')}) | cat`;
    writeFileSync(join(process.env.QUAIL_CONFIG_DIR ?? '', 'commands', 'piped.md'), `Slow command. !\`${counts}\``);
    const ticks = () => readFileSync(join(cwd, 'ticks'), 'utf8').length;
    const app = await openApp();
    await app.type('/piped ');
    await until(() => existsSync(join(cwd, 'ticks')), 'the shell part');
    app.press('\x1b');
    await until(() => app.screen().includes('› /piped'), 'the command in the prompt');
    await wait(100);
    const before = ticks();
    await wait(300);
    expect(ticks()).toBe(before);
  });

  it('stays out of a new conversation, which has to wait for it', { timeout: 20_000 }, async () => {
    const app = await openApp();
    const before = app.session.id;
    await app.type('/slow ');
    await started();
    await app.type('/clear');
    await until(() => app.screen().includes('/clear has to wait until quail is done'), 'the refusal');
    openGate();
    await until(() => fake.requests.length === 1, 'the command’s turn');
    expect(app.session.id).toBe(before);
  });
});

describe('an MCP prompt whose server takes a moment, in the terminal', () => {
  it('is on screen with why it waits, and Escape brings it back', { timeout: 20_000 }, async () => {
    const app = await openApp();
    const server = held();
    serverAnswers = server.until;
    await app.type('/files:summary ');
    await until(() => app.screen().includes(`${PREPARING}/files:summary`), 'the command on screen');
    expect(app.screen()).toContain('esc to edit');
    app.press('\x1b');
    await until(() => app.screen().includes('› /files:summary'), 'the command in the prompt');
    server.release();
    await wait(100);
    expect(fake.requests).toHaveLength(0);
    app.press('\r');
    await until(() => fake.requests.length === 1, 'the prompt, sent again');
    expect(JSON.stringify(fake.requests[0])).toContain('Sum up the files.');
  });
});
