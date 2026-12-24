import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { FollowupQueue } from '../src/interaction/followups';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { FakeOllama } from './fake-ollama';
import { WAITS_FOR_GATE } from './shell-gate';

/*
 * A custom command whose shell part takes a moment, in the terminal app: what is typed after it runs after it. /slow
 * waits until the test opens its gate.
 */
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
    await until(() => app.followups.length === 1, 'the message to wait');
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
    await until(() => app.followups.length === 1, 'the command’s turn to come');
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
    if (before.length) await until(() => app.followups.length === 0, 'the command’s turn to come');
    await app.type('after');
    await app.type('/exit');
    await app.closed();
    expect(app.followups.waiting()).toEqual(['/slow ', 'after']);
    expect(asked()).toEqual(before);
  });

  it('stops with Escape, and what is typed after it goes', { timeout: 20_000 }, async () => {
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
    expect(app.screen()).toContain('Interrupted');
  });
});
