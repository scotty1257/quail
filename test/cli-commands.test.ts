import { describe, expect, it } from 'vitest';
import { COMMANDS, commandFor } from '../src/cli/commands';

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
