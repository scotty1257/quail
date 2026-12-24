import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopEnvCheck } from '../src/doctor/desktop';

afterEach(() => vi.unstubAllEnvs());

describe('desktopEnvCheck', () => {
  it('is absent outside the desktop app', () => {
    vi.stubEnv('QUAIL_DESKTOP_ENV', '');
    expect(desktopEnvCheck()).toBeUndefined();
  });

  it('warns when the app fell back to a guessed environment', () => {
    vi.stubEnv('QUAIL_DESKTOP_ENV', 'fallback');
    expect(desktopEnvCheck()).toEqual({
      name: 'Shell environment',
      status: 'warn',
      detail: "Quail couldn't read your login shell's environment, so keys exported in ~/.zshrc are missing.",
      fix: "Run `zsh -ilc env` in a conversation's terminal (View ▸ Terminal): it must finish within 5 seconds. Then quit and reopen Quail.",
    });
  });

  it('is absent when the shell was read', () => {
    vi.stubEnv('QUAIL_DESKTOP_ENV', 'shell');
    expect(desktopEnvCheck()).toBeUndefined();
  });
});
