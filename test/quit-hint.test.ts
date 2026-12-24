import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { tempDir } from './helpers';

const HINT = 'Press ctrl+c again to quit';
const CTRL_C = '\x03';

beforeAll(() => {
  const data = tempDir('quit-hint');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
});
afterAll(() => vi.unstubAllEnvs());

/** The app in inline mode, where the last frame Ink draws stays in the terminal after quail has gone. */
function inlineApp() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  Object.assign(stdout, { columns: 100, rows: 30 });
  const frames: string[] = [];
  const write = stdout.write.bind(stdout) as (...args: unknown[]) => boolean;
  // The callback goes through too: Ink has exited once the terminal has taken its last write.
  stdout.write = ((...args: unknown[]) => {
    frames.push(String(args[0]));
    return write(...args);
  }) as typeof stdout.write;
  stdout.resume();
  const config = structuredClone(DEFAULTS);
  config.models = { ...config.models, chat: 'small', fast: 'small', heavy: 'small' };
  config.memory = { ...config.memory, capture: 'off' };
  const session = createSession({ config, mode: 'chat', cwd: tempDir('quit-hint-cwd'), model: 'small' });
  const ink = render(createElement(App, { session, version: 'test' }), {
    stdin,
    stdout,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  /** The last frame with the prompt box in it: what is left on the screen. */
  const screen = () => frames.findLast((f) => f.includes('Message quail')) ?? '';
  return { ink, screen, press: (keys: string) => void stdin.push(keys) };
}

it('leaves no "ctrl+c again to quit" behind when ctrl+c twice has quit', async () => {
  const { ink, screen, press } = inlineApp();
  try {
    await vi.waitFor(() => expect(screen()).toContain('Message quail'));
    press(CTRL_C);
    await vi.waitFor(() => expect(screen()).toContain(HINT));
    press(CTRL_C);
    await ink.waitUntilExit();
    expect(screen()).toContain('Message quail');
    expect(screen()).not.toContain(HINT);
  } finally {
    ink.unmount();
  }
});
