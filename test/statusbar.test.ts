import { describe, expect, it } from 'vitest';
import type { Session } from '../src/agent/session';
import { contextColor, modeParts, reuseColor, statusLineInput } from '../src/ui/statusbar';
import { theme } from '../src/ui/theme';

describe('statusLineInput', () => {
  it('hands the status-line command the session state with snake_case keys', () => {
    const s = {
      id: 'abc',
      mode: 'code',
      model: 'm:4b',
      cwd: '/p',
      auto: true,
      planMode: false,
      contextUsage: 0.25,
      gitBranch: 'main',
      worktree: { path: '/w', branch: 'quail/x' },
    } as unknown as Session;
    expect(JSON.parse(statusLineInput(s, 2))).toEqual({
      session_id: 'abc',
      mode: 'code',
      model: 'm:4b',
      cwd: '/p',
      auto: true,
      plan_mode: false,
      context_used: 0.25,
      git_branch: 'main',
      worktree: 'quail/x',
      jobs_running: 2,
    });
  });
});

describe('status bar colours', () => {
  it('colours cache reuse by how much was reused', () => {
    expect(reuseColor(0.9)).toBe(theme.ok);
    expect(reuseColor(0.6)).toBe(theme.warn);
    expect(reuseColor(0.2)).toBe(theme.err);
  });
  it('colours the context meter as it fills', () => {
    expect(contextColor(10)).toBe(theme.faint);
    expect(contextColor(60)).toBe(theme.warn);
    expect(contextColor(80)).toBe(theme.err);
  });
});

describe('modeParts', () => {
  const s = (over: Record<string, unknown>) =>
    ({ mode: 'code', auto: false, planMode: false, ...over }) as unknown as Session;
  it('names the mode, so chat and code can be told apart', () => {
    expect(modeParts(s({}))).toEqual({ mode: 'code', badge: 'ask first' });
    expect(modeParts(s({ mode: 'chat' }))).toEqual({ mode: 'chat' });
  });
  it('shows plan mode before auto, and auto in either mode', () => {
    expect(modeParts(s({ planMode: true, auto: true }))).toEqual({ mode: 'code', badge: 'plan' });
    expect(modeParts(s({ mode: 'chat', auto: true }))).toEqual({ mode: 'chat', badge: 'auto' });
  });
  it('leaves ask mode (one answer) unnamed', () => {
    expect(modeParts(s({ mode: 'ask' }))).toEqual({});
  });
});
