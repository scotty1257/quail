import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SetupProvider from '../src/cli/setupprovider';
import { type Config, DEFAULTS } from '../src/config';
import { credentialsPath } from '../src/config/credentials';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { loadHistory } from '../src/ui/history';
import { FakeOllama, held } from './fake-ollama';

/*
 * /connect in the running terminal app, with the provider's check held back until the test lets it answer: what
 * closing the box while it runs leaves behind.
 */
const check = vi.hoisted(() => ({
  answer: Promise.resolve() as Promise<unknown>,
  result: { ok: true, detail: 'key accepted' },
  asked: 0,
}));
vi.mock('../src/cli/setupprovider', async (original) => ({
  ...(await original<typeof SetupProvider>()),
  verifyKey: async () => {
    check.asked++;
    await check.answer;
    return check.result;
  },
}));

const fake = new FakeOllama();
beforeAll(async () => {
  await fake.start();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  const dir = mkdtempSync(join(tmpdir(), 'quail-app-connect-'));
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', join(dir, 't.db'));
  vi.stubEnv('OPENROUTER_API_KEY', '');
  check.answer = Promise.resolve();
  check.result = { ok: true, detail: 'key accepted' };
  check.asked = 0;
});

const ESC = '\x1b';
const CTRL_C = '\x03';
const CTRL_G = '\x07';
const CHECKING = 'Checking the key…';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(done: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

/** The app in chat mode, at its prompt. */
async function started() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30 }) as unknown as NodeJS.WriteStream;
  let frame = '';
  const write = stdout.write.bind(stdout);
  stdout.write = ((chunk: string) => {
    frame = String(chunk);
    return write(chunk);
  }) as typeof stdout.write;
  const plain = () => frame.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-connect-cwd-'));
  const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
  const ink = render(createElement(App, { session, version: 'test', fullscreen: true }), {
    stdin,
    stdout,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const open = async () => {
    stdin.push('/connect openrouter');
    await until(() => plain().includes('› /connect openrouter'), 'the command');
    stdin.push('\r');
    await until(() => plain().includes('Connect openrouter'), 'the box');
  };
  await until(() => plain().includes('Message quail'), 'the prompt');
  return { plain, open, press: (keys: string) => stdin.push(keys), stop: () => ink.unmount() };
}

/** The app with its /connect box open and holding `sk-1`. */
async function connecting() {
  const a = await started();
  await a.open();
  a.press('sk-1');
  await until(() => a.plain().includes('key ••••'), 'the key');
  return a;
}

describe('/connect in the terminal app', { timeout: 30_000 }, () => {
  it.each([
    ['Esc', ESC],
    ['ctrl+c', CTRL_C],
  ])('saves nothing and says nothing when %s closes the box while the key is checked', async (_name, key) => {
    const { until: answer, release } = held();
    check.answer = answer;
    const a = await connecting();
    try {
      a.press('\r');
      await until(() => a.plain().includes(CHECKING) && check.asked === 1, 'the check');
      a.press(key);
      await until(() => !a.plain().includes('Connect openrouter'), 'the box to close');
      // Opened again before the first check is back: its answer must not close this box either.
      await a.open();
      release();
      await wait(100);
      expect(existsSync(credentialsPath())).toBe(false);
      expect(a.plain()).not.toContain('Connected openrouter');
      expect(a.plain()).toContain('Connect openrouter');
    } finally {
      a.stop();
    }
  });

  it('sends and saves nothing of a key typed ahead of the box, and leaves it in the prompt', async () => {
    const a = await started();
    try {
      a.press('/connect openrouter\rsk-ahead\r');
      await until(() => a.plain().includes('Connect openrouter'), 'the box');
      await wait(100);
      expect(JSON.stringify(fake.requests)).not.toContain('sk-ahead');
      expect(loadHistory()).toEqual(['/connect openrouter']);
      expect(a.plain()).toContain('› sk-ahead');
      expect(check.asked).toBe(0);
    } finally {
      a.stop();
    }
  });

  it('opens no editor on a key, which would put it in a file, and says why', async () => {
    const opened = join(mkdtempSync(join(tmpdir(), 'quail-app-connect-editor-')), 'opened');
    vi.stubEnv('VISUAL', `touch ${opened} &&  true`);
    const a = await connecting();
    try {
      a.press(CTRL_G);
      await until(() => a.plain().includes('no editor here: it would save your key in a file'), 'the reason');
      expect(existsSync(opened)).toBe(false);
      expect(a.plain()).toContain('key ••••');
    } finally {
      a.stop();
    }
  });

  it('saves an accepted key and says so', async () => {
    const a = await connecting();
    try {
      a.press('\r');
      await until(() => a.plain().includes('Connected openrouter: key accepted.'), 'the notice');
      expect(JSON.parse(readFileSync(credentialsPath(), 'utf8'))).toMatchObject({ openrouter: 'sk-1' });
    } finally {
      a.stop();
    }
  });

  it('keeps the box open with the reason when the key is refused', async () => {
    check.result = { ok: false, detail: 'unauthorized' };
    const a = await connecting();
    try {
      a.press('\r');
      await until(() => a.plain().includes('unauthorized — try again, or esc to cancel'), 'the reason');
      expect(existsSync(credentialsPath())).toBe(false);
    } finally {
      a.stop();
    }
  });
});
