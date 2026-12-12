import { describe, expect, it } from 'vitest';
import { guarded, nextMode, routeInput } from '../src/ui/keys';

describe('routeInput', () => {
  it('ignores a blank line', () => {
    expect(routeInput('   \n')).toEqual({ kind: 'empty' });
  });
  it('sends ! lines to the shell, trimmed', () => {
    expect(routeInput('  ! ls -la ')).toEqual({ kind: 'shell', cmd: 'ls -la' });
    expect(routeInput('!')).toEqual({ kind: 'shell', cmd: '' });
  });
  it('treats /word as a command', () => {
    expect(routeInput('/help')).toEqual({ kind: 'slash' });
    expect(routeInput('  /rename  my title ')).toEqual({ kind: 'slash' });
  });
  it('sends paths and // lines to the model', () => {
    expect(routeInput('/usr/bin/env is missing')).toEqual({ kind: 'message' });
    expect(routeInput('// a comment')).toEqual({ kind: 'message' });
    expect(routeInput('hello /help')).toEqual({ kind: 'message' });
  });
});

describe('nextMode', () => {
  const code = (auto: boolean, planMode: boolean) => ({ mode: 'code', auto, planMode });
  it('cycles ask first → auto → plan → ask first in code mode', () => {
    expect(nextMode(code(false, false), false)).toBe('toggle-auto');
    expect(nextMode(code(true, false), false)).toEqual({ auto: false, planMode: true });
    expect(nextMode(code(false, true), false)).toEqual({ auto: false, planMode: false });
  });
  it('toggles auto outside code mode and while an approval is showing', () => {
    expect(nextMode({ mode: 'chat', auto: false, planMode: false }, false)).toBe('toggle-auto');
    expect(nextMode(code(true, false), true)).toBe('toggle-auto');
  });
});

describe('guarded', () => {
  it('turns a command that throws or rejects into an error notice instead of an unhandled crash', async () => {
    const said: string[] = [];
    guarded(
      () => {
        throw new Error('boom');
      },
      (t) => said.push(t),
    );
    guarded(
      async () => {
        throw new Error('later');
      },
      (t) => said.push(t),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(said).toEqual(['boom', 'later']);
  });

  it('says nothing when the command succeeds', async () => {
    const said: string[] = [];
    guarded(
      async () => {},
      (t) => said.push(t),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(said).toEqual([]);
  });
});
