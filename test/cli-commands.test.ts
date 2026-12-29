import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMMANDS, commandFor, editDistance, mistypedCommand } from '../src/cli/commands';
import { keepCommand, keepUntilStopped } from '../src/cli/keep';
import { readConfig } from '../src/config';
import { configPath } from '../src/paths';
import { startRunning, stopRunning } from '../src/store/assistant';
import { closeDb } from '../src/store/db';
import { type FakeParts, fakeLock, fakeParts } from './fakes/keeper-parts';
import { realTempDir } from './helpers';

describe('commandFor', () => {
  it('finds each subcommand that runs without a session', () => {
    const names = ['models', 'memory', 'memories', 'sessions', 'doctor', 'shell-init', 'bench', 'profile', 'keep'];
    for (const name of [...names, 'assistant']) expect(commandFor(name)).toBe(COMMANDS[name]);
  });

  it('leaves session subcommands and prompt words to the chat start-up', () => {
    for (const word of [undefined, 'code', 'ask', 'chat', 'today', 'hello', 'toString', 'constructor'])
      expect(commandFor(word)).toBeUndefined();
  });
});

describe('editDistance', () => {
  it('counts a swap of neighbours as one edit', () => {
    expect(editDistance('modles', 'models')).toBe(1);
    expect(editDistance('doctr', 'doctor')).toBe(1);
    expect(editDistance('hello', 'help')).toBe(2);
    expect(editDistance('', 'ask')).toBe(3);
    expect(editDistance('same', 'same')).toBe(0);
  });
});

describe('mistypedCommand', () => {
  it('suggests the nearest subcommand for a lone mistyped word', () => {
    expect(mistypedCommand(['modles'])).toBe('models');
    expect(mistypedCommand(['sesions'])).toBe('sessions');
    expect(mistypedCommand(['doctr'])).toBe('doctor');
    expect(mistypedCommand(['shellinit'])).toBe('shell-init');
    expect(mistypedCommand(['cdoe'])).toBe('code');
    expect(mistypedCommand(['status'])).toBe('stats');
    expect(mistypedCommand(['memroy'])).toBe('memory');
  });

  it('treats anything else as a prompt', () => {
    // More than one word, or any flag: a prompt (or a subcommand's arguments).
    expect(mistypedCommand(['modles', 'please'])).toBeUndefined();
    expect(mistypedCommand(['-m', 'small', 'modles'])).toBeUndefined();
    expect(mistypedCommand(['modles', '--inline'])).toBeUndefined();
    // Real subcommands, and words too far from any.
    expect(mistypedCommand(['models'])).toBeUndefined();
    expect(mistypedCommand(['ask'])).toBeUndefined();
    expect(mistypedCommand(['hi'])).toBeUndefined();
    expect(mistypedCommand(['weather'])).toBeUndefined();
    // Short words allow one edit only, so common openers aren't read as typos of help or today.
    expect(mistypedCommand(['hello'])).toBeUndefined();
    expect(mistypedCommand(['todo'])).toBeUndefined();
    // Not a bare word: a question, a path, a capitalised sentence start.
    expect(mistypedCommand(['modles?'])).toBeUndefined();
    expect(mistypedCommand(['Models'])).toBeUndefined();
    expect(mistypedCommand(['./modles'])).toBeUndefined();
  });
});

describe('mistypedCommand on short words', () => {
  it('only takes a swap of two neighbouring letters as a typo, so one-word chats like "what" still run', async () => {
    const { mistypedCommand } = await import('../src/cli/commands');
    for (const word of ['what', 'cat', 'node', 'mode', 'task', 'hat'])
      expect(mistypedCommand([word]), word).toBeUndefined();
    expect(mistypedCommand(['cdoe'])).toBe('code');
    expect(mistypedCommand(['sak'])).toBe('ask');
  });
});

describe('quail --help', () => {
  it('lists every sessions subcommand, search included', async () => {
    const { HELP } = await import('../src/cli/help');
    expect(HELP).toContain('quail sessions [list|search|rm|prune]');
  });
});

describe('quail --help for the web', () => {
  it('lists every top-level command, quail web and quail remote included', async () => {
    const { HELP } = await import('../src/cli/help');
    const { COMMANDS } = await import('../src/cli/commands');
    for (const name of Object.keys(COMMANDS).filter((n) => n !== 'memories' && n !== 'help')) {
      expect(HELP, name).toContain(`quail ${name}`);
    }
    expect(HELP).toContain('quail remote login <address>');
    expect(HELP).toContain('quail web enroll');
  });
});

describe('quail --help copy', () => {
  it('points at /help inside quail, names the aliases, and says what doctor really checks', async () => {
    const { HELP } = await import('../src/cli/help');
    expect(HELP).toMatch(/\/help/);
    expect(HELP).toMatch(/memories/);
    expect(HELP).toMatch(/rm\|forget/);
    const doctor = HELP.split('\n').find((l) => l.includes('quail doctor'));
    expect(doctor).toMatch(/llama-server/);
    expect(doctor).toMatch(/MCP/);
    expect(doctor).not.toMatch(/check Ollama,/);
  });

  it('says everything `quail trust` covers', async () => {
    const { HELP } = await import('../src/cli/help');
    const trust = HELP.split('\n').find((l) => l.includes('quail trust'));
    for (const part of ['settings', 'instructions', 'agents', 'skills', 'language servers'])
      expect(trust).toContain(part);
  });
});

describe('quail memory rm', () => {
  it('without an id prints the usage and exits non-zero', async () => {
    const { memoryCommand } = await import('../src/cli/memory');
    const { DEFAULTS } = await import('../src/config');
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      // async since the shared /memory commands: the exit surfaces as a rejection.
      await expect(memoryCommand(DEFAULTS, { rest: ['rm'] } as never)).rejects.toThrow('exit 1');
      expect(String(err.mock.calls[0]?.[0])).toMatch(/Usage: quail memory rm <id>/);
    } finally {
      exit.mockRestore();
      err.mockRestore();
    }
  });
});

describe('quail keep', () => {
  const NOW = new Date(2026, 11, 28, 12).getTime();
  /** Each has to be true whatever led to the state it is said in. */
  const PAUSED =
    "Quail does nothing by itself now: the assistant is paused, or config.toml can't be read. When it is paused, quail assistant resume in another terminal goes on.";
  const ELSEWHERE =
    "This quail doesn't do the work yet: the Quail app or quail keep in another terminal does it already, or quail can't tell whether one does. It tries again every 30 seconds.";
  let printed: string[] = [];
  let complained: string[] = [];

  beforeEach(() => {
    vi.stubEnv('QUAIL_DB', join(realTempDir('keep'), 'quail.db'));
    vi.stubEnv('QUAIL_DATA_DIR', realTempDir('keep-data'));
    vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('keep-config'));
    vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('keep-state'), 'quail'));
    printed = [];
    complained = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void printed.push(line));
    vi.spyOn(process.stderr, 'write').mockImplementation((line) => complained.push(String(line)) > 0);
  });
  afterEach(() => {
    closeDb();
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const settings = (on: boolean) => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), `[assistant]\non = ${on}\n`);
  };

  /** Runs it on a fake Mac. `ctrlC` does what the first ctrl+c does, and `isOver` tells whether the command ended. */
  async function run(parts: FakeParts) {
    settings(true);
    const at = { ctrlC: async () => {}, isOver: false };
    void keepUntilStopped(readConfig(configPath()), parts, (stop) => {
      at.ctrlC = stop;
    }).then(() => {
      at.isOver = true;
    });
    await vi.waitFor(() => expect(printed).not.toEqual([]));
    await parts.clock.advance(0);
    return at;
  }

  it('says what it does, and that ctrl+c ends it, and lets go of the lock then', async () => {
    startRunning(NOW);
    const parts = fakeParts({ start: NOW });
    const at = await run(parts);
    expect(printed[0]).toMatch(/without the Quail app/);
    expect(printed[0]).toMatch(/ctrl\+c/);
    expect(printed.slice(1)).toEqual(['It works now.']);
    expect(parts.theLock.isTaken).toBe(true);
    await at.ctrlC();
    expect(parts.theLock.isTaken).toBe(false);
    expect(printed.at(-1)).toBe('Ending. What quail has begun is finished first, which can take a minute.');
  });

  it('says when it is paused and when it goes on, once each', async () => {
    const parts = fakeParts({ start: NOW });
    const at = await run(parts);
    expect(printed.slice(1)).toEqual([PAUSED]);
    startRunning(NOW);
    await parts.clock.advance(20_000);
    stopRunning(NOW);
    await parts.clock.advance(20_000);
    expect(printed.slice(2)).toEqual(['It works now.', PAUSED]);
    await at.ctrlC();
  });

  it('says the same when config.toml can’t be read, and the log names the file', async () => {
    startRunning(NOW);
    const parts = fakeParts({ start: NOW });
    const at = await run(parts);
    writeFileSync(configPath(), '[assistant\non = true');
    await parts.clock.advance(20_000);
    expect(printed.slice(1)).toEqual(['It works now.', PAUSED]);
    expect(parts.logged).toEqual([expect.stringContaining(configPath())]);
    await at.ctrlC();
  });

  it('says that another quail does the work, and takes over from it', async () => {
    startRunning(NOW);
    const lock = fakeLock();
    const other = lock.take();
    const parts = fakeParts({ start: NOW, lock });
    const at = await run(parts);
    expect(printed.slice(1)).toEqual([ELSEWHERE]);
    other?.release();
    await parts.clock.advance(31_000);
    expect(printed.at(-1)).toBe('It works now.');
    await at.ctrlC();
  });

  it('doesn’t claim that another quail does the work when nobody can tell', async () => {
    startRunning(NOW);
    const parts = fakeParts({ start: NOW });
    parts.lock = () => {
      throw new Error('EACCES: permission denied');
    };
    const at = await run(parts);
    expect(printed.slice(1)).toEqual([ELSEWHERE]);
    expect(parts.logged).toEqual([expect.stringContaining('EACCES: permission denied')]);
    await at.ctrlC();
  });

  it('ends by itself when the assistant is switched off meanwhile', async () => {
    startRunning(NOW);
    const parts = fakeParts({ start: NOW });
    const at = await run(parts);
    settings(false);
    await parts.clock.advance(1_000);
    await vi.waitFor(() => expect(at.isOver).toBe(true));
    expect(printed.at(-1)).toBe('The assistant was switched off, so this ends too.');
    expect(parts.theLock.isTaken).toBe(false);
  });

  it('does nothing while the assistant is off, and names the command that turns it on', async () => {
    settings(false);
    await keepCommand(readConfig(configPath()), { sub: 'keep', rest: [], values: {} } as never, 'darwin');
    expect(complained.join('')).toMatch(/Turn it on with quail assistant on/);
    expect(process.exitCode).toBe(1);
    expect(printed).toEqual([]);
  });

  it('is for a Mac, and takes no words', async () => {
    settings(true);
    const config = readConfig(configPath());
    await keepCommand(config, { sub: 'keep', rest: [], values: {} } as never, 'linux');
    expect(complained.join('')).toMatch(/on a Mac/);
    complained = [];
    await keepCommand(config, { sub: 'keep', rest: ['it', 'short'], values: {} } as never, 'darwin');
    expect(complained.join('')).toMatch(/quail chat keep it short/);
    expect(printed).toEqual([]);
  });
});
