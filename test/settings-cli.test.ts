import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandFor } from '../src/cli/commands';
import { settingsCommand } from '../src/cli/settings';
import { DEFAULTS } from '../src/config';

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('quail settings', () => {
  it('is a subcommand, not the start of a chat prompt', () => {
    expect(commandFor('settings')).toBe(settingsCommand);
  });

  it('without a terminal, points to quail config and exits 1', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const was = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
      await settingsCommand(structuredClone(DEFAULTS));
    } finally {
      process.stdin.isTTY = was;
    }
    expect(error).toHaveBeenCalledWith(expect.stringContaining('quail config list, get or set'));
    expect(process.exitCode).toBe(1);
  });
});
