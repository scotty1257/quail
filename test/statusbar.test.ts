import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { render } from 'ink';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import {
  type BarState,
  contextColor,
  modeParts,
  reuseColor,
  StatusBar,
  statusGroups,
  statusLineInput,
} from '../src/ui/statusbar';
import { theme } from '../src/ui/theme';
import { assistantAtWork, assistantGone, goingOut, mail, mayDo, NOW, propose } from './fakes/assistant-rows';
import { watchWrites } from './helpers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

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

describe('what the assistant has for the owner', () => {
  const base: BarState = { model: 'm', think: false, ctxPct: 0, tokens: 0, jobs: 0, untrusted: false, netAsks: false };
  const said = (assistant: BarState['assistant']) =>
    statusGroups({ ...base, assistant })[1].map(({ segs }) => segs.map(({ text }) => text).join(''));

  beforeEach(assistantAtWork);
  afterEach(assistantGone);

  it('is how much waits, and when the next one goes out', () => {
    expect(said({ waiting: 2 })).toEqual(['2 waiting']);
    expect(said({ waiting: 0, next: NOW + 10 * 60_000 })).toEqual(['1 goes out 14:32']);
    expect(said({ waiting: 2, next: NOW + 10 * 60_000 })).toEqual(['2 waiting · 1 goes out 14:32']);
    expect(said({ waiting: 0, told: 1 })).toEqual(['1 for you']);
    expect(said({ waiting: 2, told: 3 })).toEqual(['3 for you · 2 waiting']);
    expect(said(undefined)).toEqual([]);
  });

  it('stays when the window has room for one row alone: something may go out that the owner would stop', () => {
    const [group] = statusGroups({ ...base, assistant: { waiting: 1 } })[1];
    expect(group.priority).toBeGreaterThanOrEqual(9);
  });

  /** The bar of a running terminal app, with the timers in the test's hands. */
  function mounted(on: boolean | undefined) {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: NOW });
    const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 30 }) as unknown as NodeJS.WriteStream;
    const frames: string[] = [];
    watchWrites(stdout, (chunk) => void frames.push(stripVTControlCharacters(chunk)));
    const session = {
      ...{
        mode: 'chat',
        auto: false,
        planMode: false,
        model: 'm',
        think: true,
        grounding: 'off',
        cwd: '/tmp',
        plan: [],
      },
      perf: { requests: 0, reuse: 0, promptTokens: 0, decodeTokens: 0 },
      ...{ settings: {}, egress: {}, privateTaint: () => undefined },
      config: { permissions: {}, ...(on !== undefined && { assistant: { on } }) },
    } as unknown as Session;
    const bar = { session, ctxPct: 0, modelReady: true, frame: 0, columns: 120, header: true };
    const show = (exitArmed: boolean) => createElement(StatusBar, { ...bar, exitArmed });
    const app = render(show(false), { stdout, debug: true, patchConsole: false });
    return { app, show, last: () => frames.at(-1) ?? '' };
  }

  it('is there soon after another quail wrote it, and gone once it is answered', async () => {
    const { app, last } = mounted(true);
    expect(last()).not.toContain('waiting');
    const card = propose(mail());
    goingOut(mail('Two.'), mayDo());
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(last()).toContain('1 waiting · 1 goes out 14:32'));
    const { getDb } = await import('../src/store/db');
    getDb().prepare("UPDATE effects SET state = 'declined' WHERE id = ?").run(card.id);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(last()).not.toContain('waiting'));
    app.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is there from the first moment, and outlives the line about ctrl+c', async () => {
    propose(mail());
    const { app, show, last } = mounted(true);
    await vi.waitFor(() => expect(last()).toContain('1 waiting'));
    app.rerender(show(true));
    await vi.waitFor(() => expect(last()).toContain('Press ctrl+c again'));
    app.rerender(show(false));
    await vi.waitFor(() => expect(last()).toContain('1 waiting'));
    app.unmount();
  });

  it.each([false, undefined])('is never looked for while the assistant is off (%s)', async (on) => {
    propose(mail());
    const { app, last } = mounted(on);
    expect(vi.getTimerCount()).toBe(0);
    expect(last()).not.toContain('waiting');
    app.unmount();
  });
});
