import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCliArgs } from '../src/cli/args';
import { COMMANDS } from '../src/cli/commands';
import { sessionCommand } from '../src/cli/session';
import { type Config, DEFAULTS } from '../src/config';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

// A value a subcommand can't use is refused in a sentence, and no model is asked for anything first.

const fake = new FakeOllama();
let printed = '';

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  const dir = mkdtempSync(join(tmpdir(), 'quail-cli-values-'));
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DB', join(dir, 't.db'));
  store.closeDb();
  printed = '';
  const keep = (...words: unknown[]) => {
    printed += `${stripVTControlCharacters(words.join(' '))}\n`;
    return true;
  };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(process.stderr, 'write').mockImplementation(keep);
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

/** Every model is a fake one, and quail may not start or ask the real llama-server. */
function config(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((role) => [role, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    local: { ...DEFAULTS.local, start: false },
    grounding: 'off',
    checkpoints: false,
    models,
  };
}

/** Runs `quail <words>`, as typed. */
const quail = async (...words: string[]) => {
  const args = parseCliArgs(words);
  await COMMANDS[args.sub as string](config(), args);
};

/** Runs `quail <words>`, which must exit 1 without asking the model server anything, and returns what it printed. */
async function refused(...words: string[]): Promise<string> {
  await expect(quail(...words)).rejects.toThrow('exit 1');
  expect(fake.requests).toEqual([]);
  return printed;
}

describe('quail code --output-format', () => {
  it('is refused at a terminal without -p, where the interface opens and prints no JSON', async () => {
    const terminal = [process.stdin, process.stdout].map((stream) => ({ stream, was: stream.isTTY }));
    for (const { stream } of terminal)
      Object.defineProperty(stream, 'isTTY', { value: true, configurable: true, writable: true });
    try {
      const run = sessionCommand(config(), parseCliArgs(['chat', '--output-format', 'json']));
      await expect(run).rejects.toThrow('exit 1');
    } finally {
      for (const { stream, was } of terminal) stream.isTTY = was;
    }
    expect(printed).toMatch(/--output-format is for headless runs: add -p "…"/);
  });
});

describe('quail stats --days', () => {
  it.each(['abc', '0', '-1', '1.5', '1e1'])('refuses %s instead of showing the last 7 days', async (days) => {
    expect(await refused('stats', `--days=${days}`)).toContain(
      `--days takes a whole number from 1 up (got "${days}").`,
    );
  });

  it('shows the days asked for, and 7 without the flag', async () => {
    await quail('stats', '--days', '3');
    await quail('stats');
    expect(printed).toMatch(/Last 3 days[\s\S]*Last 7 days/);
  });
});

describe('quail eval', () => {
  it('refuses a task it does not have, naming the ones it does', async () => {
    const said = await refused('eval', '--tasks', 'arithmetic,nope');
    expect(said).toMatch(/No task "nope"/);
    expect(said).toMatch(/fix-off-by-one.*arithmetic/);
  });

  it('names the tasks of the suite asked for', async () => {
    const said = await refused('eval', '--suite', 'ask', '--tasks', 'fix-off-by-one');
    expect(said).toMatch(/No task "fix-off-by-one".*arithmetic/);
    expect(said).not.toMatch(/remember-fact/);
  });

  it('refuses a suite it does not have, even beside one it does', async () => {
    expect(await refused('eval', '--suite', 'ask,nope')).toMatch(/No suite "nope".*code, assistant, ask, live, v06/);
  });

  it('refuses words it does not read, and options --suggest ignores', async () => {
    expect(await refused('eval', 'ask')).toMatch(/"ask".*--suite/);
    printed = '';
    expect(await refused('eval', '--suggest', '--suite', 'ask')).toMatch(/--suggest/);
  });

  it('refuses --runs 0 and a list of models with none in it', async () => {
    expect(await refused('eval', '--runs', '0')).toMatch(/--runs takes a whole number from 1 up/);
    printed = '';
    expect(await refused('eval', '--models', ',')).toMatch(/--models/);
  });

  it('runs only the tasks named', async () => {
    fake.responder = () => ({ content: '42' });
    await quail('eval', '--tasks', 'arithmetic, strict-json');
    const asked = new Set(fake.requests.map((r) => r.messages.find((m) => m.role === 'user')?.content));
    expect(asked.size).toBe(2);
  });
});

describe('quail bench', () => {
  it('refuses a task it does not have before the forced replay, not after it', async () => {
    expect(await refused('bench', 'run', '--tasks', 'nope')).toMatch(/nope.*fix-off-by-one/);
  });

  it('refuses a fixtures folder with no fixtures in it instead of skipping the replay', async () => {
    const said = await refused('bench', 'run', '--fixtures', '/nowhere/fixtures', '--tasks', 'fix-off-by-one');
    expect(said).toMatch(/no fixtures in \/nowhere\/fixtures/);
  });

  it.each(['8k,lots', '0', '-8k', '8kb'])('refuses --depths %s', async (depths) => {
    expect(await refused('bench', 'context', `--depths=${depths}`)).toMatch(/--depths.*8k,16k/);
  });

  it('says so when no depth fits the context, rather than that the model lost the facts', async () => {
    const said = await refused('bench', 'context', '--depths', '9000k');
    expect(said).toMatch(/no depth fits/);
    expect(said).not.toMatch(/loses facts/);
  });
});

describe('quail sessions', () => {
  it.each([[['0']], [['list', '0']]])('refuses to list none (%j) instead of listing 20', async (words) => {
    expect(await refused('sessions', ...words)).toMatch(/from 1 up/);
  });

  it.each(['0x10', '1e1', '1.5', '0', 'ten'])('refuses to prune by %s days', async (days) => {
    expect(await refused('sessions', 'prune', days)).toMatch(/Usage: quail sessions prune <days>/);
  });
});

describe('quail profile', () => {
  it.each([
    ['--ctx', '8k', /--ctx/],
    ['--ctx', '100', /--ctx/],
    ['--kv', 'q9', /--kv.*q8_0, f16, q4_0/],
    ['--parallel', 'two', /--parallel/],
    ['--keep-alive', 'soon', /--keep-alive/],
    ['--reasoning', 'some', /--reasoning is preserve or drop/],
  ])('refuses to pin with %s %s, before Ollama is asked for anything', async (flag, value, says) => {
    const show = vi.spyOn(globalThis, 'fetch');
    expect(await refused('profile', 'pin', 'small', flag, value)).toMatch(says);
    expect(show).not.toHaveBeenCalled();
  });

  it('refuses a --reasoning it would have saved as it was', async () => {
    const said = await refused('profile', 'llama', 'x', '--url', 'http://127.0.0.1:1', '--reasoning', 'some');
    expect(said).toMatch(/--reasoning is preserve or drop/);
  });
});
