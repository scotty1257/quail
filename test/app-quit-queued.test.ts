import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { FollowupQueue, unsentNote } from '../src/interaction/followups';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { FakeOllama } from './fake-ollama';

/* Quitting the terminal app while a turn runs and a follow-up waits behind it. */
const fake = new FakeOllama();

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

describe('quitting with a follow-up queued', () => {
  it('leaves it unsent and in the queue', async () => {
    fake.responder = () => ({ hang: true });
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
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
    };
    await wait(200);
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
});

describe('unsentNote', () => {
  it('shows what was typed, so it can be copied into the next run', () => {
    expect(unsentNote([])).toBeUndefined();
    expect(unsentNote(['and then book the train'])).toBe('not sent: and then book the train');
    expect(unsentNote(['one', '/review src', 'two\nlines'])).toBe('not sent:\none\n/review src\ntwo\nlines');
    expect(unsentNote(['a\x1b[31mred\x07'])).toBe('not sent: a[31mred');
  });
});
