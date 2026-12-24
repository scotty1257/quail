import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { FakeOllama } from './fake-ollama';

/*
 * Slash commands in the running terminal app, for what the page has to match (test/desktop-commands.test.ts): what a
 * stopped turn leaves behind, and what can be typed while an approval waits.
 */
const fake = new FakeOllama();

beforeAll(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-app-commands-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
});

const CTRL_C = '\x03';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

/** The app in a code project, with ways to press keys and read the last frame without its colours. */
async function app() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = 120;
  stdout.rows = 40;
  let frame = '';
  const write = stdout.write.bind(stdout);
  stdout.write = ((chunk: string) => {
    frame = String(chunk);
    return write(chunk);
  }) as typeof stdout.write;
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    local: { ...DEFAULTS.local, start: false, port: 9 },
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', code: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-commands-cwd-'));
  const session = createSession({ config, mode: 'code', cwd, model: 'small' });
  const ink = render(createElement(App, { session, version: 'test', fullscreen: true }), {
    stdin,
    stdout,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const plain = () => frame.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const send = async (keys: string) => {
    stdin.push(keys);
    await wait(60);
  };
  const type = async (line: string) => {
    await send(line);
    await until(() => plain().includes(`› ${line}`), `${line} in the prompt box`);
    await send('\r');
  };
  await until(() => plain().includes('›'), 'the prompt');
  await wait(200);
  return { session, plain, send, type, stop: () => ink.unmount() };
}

describe('the terminal, for what the page has to match', { timeout: 30_000 }, () => {
  it('takes no command while an approval waits: the card has the keys, so /auto and /plan change nothing', async () => {
    const a = await app();
    try {
      fake.script = [
        { tool_calls: [{ function: { name: 'run_command', arguments: { command: 'touch made' } } }] },
        { content: 'Left it.' },
      ];
      await a.type('make a file');
      await until(() => a.plain().includes('touch made') && a.plain().includes('Yes'), 'the approval');
      await wait(200); // the card takes the keys in an effect, after the first frame that shows it
      await a.send('/auto on');
      await a.send('/plan on');
      expect(a.plain()).not.toContain('/auto on');
      expect(a.plain()).not.toContain('/plan on');
      expect([a.session.auto, a.session.planMode]).toEqual([false, false]);
      expect(fake.requests).toHaveLength(1);
    } finally {
      await a.send(CTRL_C); // answers no, and stops the turn
      a.stop();
    }
  });
});
