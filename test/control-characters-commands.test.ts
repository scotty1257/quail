import { mkdtempSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../src/cli/args';
import { benchCommand } from '../src/cli/bench';
import { evalCommand } from '../src/cli/eval';
import { serveCommand } from '../src/cli/serve';
import { statsCommand } from '../src/cli/stats';
import { webCommand } from '../src/cli/web';
import { type Config, DEFAULTS } from '../src/config';
import * as store from '../src/store/db';
import { telemetryDir } from '../src/telemetry';

/*
 * What `quail bench`, `eval`, `stats`, `serve` and `web` print: names from a file, a model's name, a folder and an
 * error's words hold nothing a terminal acts on but colour. The servers' own error lines are here too.
 */

/** A name with a title, a link, a sequence that clears the screen and a return in it. */
const RAW = 'one\x1b]0;name\x07\x1b[2J\x1b]8;;https://other.test/\x07two\r\x08';

const mocks = vi.hoisted(() => ({ voiceOff: '', faked: true }));
vi.mock('../src/shutdown', async (original) => ({
  ...(await original<typeof import('../src/shutdown')>()),
  stopOnSignals: () => {},
}));
vi.mock('../src/engine/hub', async (original) => ({
  ...(await original<typeof import('../src/engine/hub')>()),
  SessionHub: class {
    voiceOff = () => mocks.voiceOff;
  },
}));
const listening = { address: () => ({ address: '127.0.0.1', port: 1 }) };
vi.mock('../src/web/server', async (original) => {
  const real = await original<typeof import('../src/web/server')>();
  const startWebServer: typeof real.startWebServer = async (...a) =>
    mocks.faked ? (listening as unknown as Server) : real.startWebServer(...a);
  return { ...real, startWebServer };
});
vi.mock('../src/serve', async (original) => {
  const real = await original<typeof import('../src/serve')>();
  const startServer: typeof real.startServer = async (...a) =>
    mocks.faked ? (listening as unknown as Server) : real.startServer(...a);
  return { ...real, startServer };
});

let printed = '';
let dir = '';

beforeEach(() => {
  printed = '';
  mocks.faked = true;
  dir = mkdtempSync(join(tmpdir(), 'quail-controls-commands-'));
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', join(dir, 'c.db'));
  vi.stubEnv('QUAIL_PROJECTS_DIR', join(dir, 'projects'));
  store.closeDb();
  const line = (...words: unknown[]) => {
    printed += `${words.join(' ')}\n`;
  };
  vi.spyOn(console, 'log').mockImplementation(line);
  vi.spyOn(console, 'error').mockImplementation(line);
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      printed += String(chunk);
      return true;
    });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
});
afterEach(() => {
  store.closeDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const args = (rest: string[], values: object = {}) => ({ rest, values }) as unknown as CliArgs;
const config = (over: Partial<Config> = {}): Config => ({ ...structuredClone(DEFAULTS), ...over });
/** What is left in the print that a terminal would act on, beside colour, as code points. */
const acts = () =>
  [...printed.replace(/\x1b\[[0-9;]*m/g, '')]
    .filter((c) => /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(c))
    .map((c) => c.charCodeAt(0));
const file = (name: string, value: unknown) => {
  writeFileSync(join(dir, name), JSON.stringify(value));
  return join(dir, name);
};

describe('quail bench', () => {
  it('a saved result’s names, and what it can’t read', async () => {
    await benchCommand(config(), args(['show', file('a.json', { label: RAW, model: RAW, backend: RAW })]));
    expect(printed).toContain('onetwo');
    await expect(benchCommand(config(), args([RAW]))).rejects.toThrow('exit 1');
    expect(printed).toContain('unknown subcommand "onetwo"');
    expect(acts()).toEqual([]);
  });
});

describe('quail eval', () => {
  it('the names in two saved runs, and the files’ own', async () => {
    const run = (pass: boolean) =>
      ['t1', `t2${RAW}`].map((task) => ({ model: RAW, task, suite: 's', pass, seconds: 1, tokens: 1 }));
    await evalCommand(config(), args(['compare', file('a\x1b]0;b\x07.json', run(false)), file('b.json', run(true))]));
    expect(printed).toContain('onetwo');
    expect(printed).toContain('a.json');
    expect(acts()).toEqual([]);
  });
});

describe('quail stats', () => {
  it('the names of the models and their backends', async () => {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(telemetryDir(), { recursive: true });
    const numbers = { promptTokens: 9, cachedTokens: 1, prefillMs: 1, decodeMs: 1, decodeTokens: 1, wallMs: 1 };
    const record = { v: 1, ts: new Date().toISOString(), session: 's', turn: 1, step: 0, stepType: 'user', ...numbers };
    const line = JSON.stringify({ ...record, model: RAW, backend: RAW, reasoningTokens: 0, parseFailures: 0 });
    writeFileSync(join(telemetryDir(), '2026-01-01.jsonl'), `${line}\n`);
    await statsCommand(config(), args([]));
    expect(printed).toContain('onetwo');
    expect(acts()).toEqual([]);
  });
});

describe('quail serve and quail web', () => {
  it('the folder they work in, and why there is no voice', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(`/tmp/${RAW}`);
    await serveCommand(config({ mcp: { servers: {} } as never }), args([], { token: 'test-token' }));
    expect(printed).toContain('sessions work in /tmp/onetwo');
    vi.mocked(process.cwd).mockRestore();
    mocks.voiceOff = `no model in /m/${RAW}`;
    await webCommand(config(), args([], { origin: 'http://localhost:4318' }));
    expect(printed).toContain('Voice is off: no model in /m/onetwo');
    expect(acts()).toEqual([]);
  });

  it('which voice quail web has, when it has one', async () => {
    mocks.voiceOff = '';
    await webCommand(config(), args([], { origin: 'http://localhost:4318' }));
    expect(printed).toContain('Voice is on: whisper.cpp hears and Qwen3-TTS speaks.');
  });

  it('an error either server reports once it is up', async () => {
    mocks.faked = false;
    const { startServer } = await import('../src/serve');
    const { startWebServer } = await import('../src/web/server');
    const options = { port: 0, origin: 'http://localhost:4318', staticDir: dir, hub: {} as never };
    const servers = [
      await startServer(config(), { port: 0, token: 'test-token', root: dir }),
      await startWebServer(config(), options),
    ];
    for (const server of servers) {
      server.emit('error', new Error(RAW));
      server.close();
    }
    expect(printed).toContain('quail serve: the server reported an error: onetwo');
    expect(printed).toContain('quail web: the server reported an error: onetwo');
    expect(acts()).toEqual([]);
  });
});
