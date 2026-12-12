import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { resizeClear } from '../src/ui/chrome';

describe('an inline-mode resize', () => {
  it('clears only the screen by default, keeping what was in the scrollback before quail started', () => {
    expect(DEFAULTS.ui.preserveScrollback).toBe(true);
    expect(resizeClear(true)).toBe('\x1b[2J\x1b[H');
    expect(resizeClear(true)).not.toContain('\x1b[3J');
  });

  it('wipes the scrollback too when ui.preserveScrollback is false, so the transcript never appears twice', () => {
    expect(resizeClear(false)).toBe('\x1b[2J\x1b[3J\x1b[H');
  });
});
