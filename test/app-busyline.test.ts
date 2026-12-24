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
import { FakeOllama, held } from './fake-ollama';
import { watchWrites } from './helpers';

/*
 * The line above the prompt while quail works, in the running terminal app, when a turn moves to the heavy model and
 * comes back (#474).
 */
const fake = new FakeOllama();

beforeAll(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-app-busyline-'));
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

/** A terminal Ink can read keys from and draw to. In debug mode every write is a whole frame. */
function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = 120;
  stdout.rows = 40;
  let frame = '';
  watchWrites(stdout, (chunk) => {
    frame = chunk;
  });
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
  return { stdin, stdout, last: () => plain(frame) };
}

const until = (check: () => boolean, what: string) =>
  vi.waitFor(() => expect(check(), what).toBe(true), { timeout: 10_000, interval: 20 });

describe('the busy line', { timeout: 30_000 }, () => {
  it('stops calling in the big bird once the small model has the turn back', async () => {
    const big = held();
    const small = held();
    // An empty reply hands the turn over; the heavy model's own empty reply hands it back.
    fake.script = [
      { content: '' },
      { content: '', until: big.until },
      { content: 'All done here.', until: small.until },
    ];
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      escalateAfter: 3,
      escalation: 'handover',
      memory: { ...DEFAULTS.memory, capture: 'off' },
      models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'big' },
    };
    const cwd = mkdtempSync(join(tmpdir(), 'quail-app-busyline-cwd-'));
    const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
    const { stdin, stdout, last } = terminal();
    const app = render(createElement(App, { session, version: 'test', showBanner: false }), {
      stdin,
      stdout,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    stdin.write('say hi');
    await until(() => last().includes('say hi'), 'the typed message');
    stdin.write('\r');
    await until(() => last().includes('Calling in the big bird'), 'the heavy model to be called in');
    expect(session.model).toBe('big');
    big.release();
    await until(() => last().includes('small carries on with the turn'), 'the turn to come back');
    await until(() => !last().includes('Calling in the big bird'), 'the line to stop naming the heavy model');
    expect(session.model).toBe('small');
    expect(last()).not.toContain('All done here.');
    small.release();
    await until(() => last().includes('All done here.'), 'the answer');
    app.unmount();
  });
});
