import { describe, expect, it, vi } from 'vitest';
import { COMMANDS, commandFor, editDistance, mistypedCommand } from '../src/cli/commands';

describe('commandFor', () => {
  it('finds each subcommand that runs without a session', () => {
    for (const name of ['models', 'memory', 'memories', 'sessions', 'doctor', 'shell-init', 'bench', 'profile'])
      expect(commandFor(name)).toBe(COMMANDS[name]);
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
