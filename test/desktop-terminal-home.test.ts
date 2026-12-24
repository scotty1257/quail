import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBridge, DesktopCommand, TerminalBridge } from '../web/src/desktop';
import { windowCwd } from '../web/src/desktop';
import {
  carryHomeTerminal,
  HOME_TERMINAL,
  homeFolder,
  homeTerminalFolder,
  noteReported,
  setHomeFolder,
  whenReported,
} from '../web/src/terminal/home';
import {
  closeTerminal,
  commandsRunningIn,
  type Owned,
  shellsElsewhere,
  terminalRegistry,
  toggleTerminal,
} from '../web/src/terminal/live';
import { setTerminalOpen, terminalOpen, windowFull } from '../web/src/terminal/pane';
import { HomePage, startConversation } from '../web/src/views/Home';

/** A terminal that only records whether it was ended. */
function fake(cwd: string): Owned & { ended: boolean } {
  const t = {
    cwd,
    ended: false,
    phase: { kind: 'running' as const },
    mayEnd: async () => true,
    commands: async () => [],
    end() {
      t.ended = true;
    },
  };
  return t;
}

describe("the folder home's terminal opens in", () => {
  const roots = ['/Users/me/projects', '/Users/me/other'];

  it('is the picked project in Code and Work', () => {
    expect(homeTerminalFolder({ mode: 'code', project: '/Users/me/src/quail' }, roots)).toEqual({
      cwd: '/Users/me/src/quail',
    });
    expect(homeTerminalFolder({ mode: 'work', project: '/Users/me/src/quail' }, undefined)).toEqual({
      cwd: '/Users/me/src/quail',
    });
  });

  it('is the first root with no project, as a conversation started from home would be', () => {
    expect(homeTerminalFolder({ mode: 'code', project: '' }, roots)).toEqual({ cwd: '/Users/me/projects' });
    // A chat has no project, whatever the picker held.
    expect(homeTerminalFolder({ mode: 'chat', project: '/Users/me/src/quail' }, roots)).toEqual({
      cwd: '/Users/me/projects',
    });
  });

  it('says so rather than guessing while the folders are still loading, or when they failed to', () => {
    const loading = homeTerminalFolder({ mode: 'code', project: '' }, undefined);
    expect(loading).toEqual({ waiting: expect.stringMatching(/still loading/) });
    const failed = homeTerminalFolder({ mode: 'code', project: '' }, undefined, true);
    expect(failed).toEqual({ waiting: expect.stringMatching(/Retry/) });
    expect(homeTerminalFolder({ mode: 'code', project: '' }, [])).toEqual({
      waiting: expect.stringMatching(/QUAIL_PROJECTS_DIR/),
    });
  });
});

describe('the registry of live terminals', () => {
  it('gives an owner its running terminal again, and makes one only when it has none', () => {
    const r = terminalRegistry<ReturnType<typeof fake>>();
    const make = vi.fn(() => fake('/w'));
    const first = r.acquire('s', make);
    expect(r.acquire('s', make)).toBe(first);
    expect(make).toHaveBeenCalledTimes(1);
  });

  it('ends a terminal only when told to', () => {
    const r = terminalRegistry<ReturnType<typeof fake>>();
    const t = r.acquire('s', () => fake('/w'));
    r.end('s');
    expect(t.ended).toBe(true);
    expect(r.get('s')).toBeUndefined();
  });

  it('moves a terminal to a new owner with the shell still running', () => {
    const r = terminalRegistry<ReturnType<typeof fake>>();
    const t = r.acquire(HOME_TERMINAL, () => fake('/w'));
    expect(r.hand(HOME_TERMINAL, 's', '/w')).toBe(true);
    expect(r.get(HOME_TERMINAL)).toBeUndefined();
    expect(t.ended).toBe(false);
    const make = vi.fn(() => fake('/w'));
    expect(r.acquire('s', make)).toBe(t);
    expect(make).not.toHaveBeenCalled();
  });

  it('leaves the terminal where it is, running, when the new owner works in another folder', () => {
    const r = terminalRegistry<ReturnType<typeof fake>>();
    const t = r.acquire(HOME_TERMINAL, () => fake('/w'));
    expect(r.hand(HOME_TERMINAL, 's', '/elsewhere')).toBe(false);
    expect(t.ended).toBe(false);
    expect(r.get(HOME_TERMINAL)).toBe(t);
    expect(r.get('s')).toBeUndefined();
  });

  it('gives an owner its running terminal when its page now works in another folder', () => {
    const r = terminalRegistry<ReturnType<typeof fake>>();
    const had = r.acquire('s', () => fake('/w'));
    expect(r.acquire('s', () => fake('/v'))).toBe(had);
    expect(had.ended).toBe(false);
  });

  it('moves nothing when there is nothing to move', () => {
    const r = terminalRegistry<ReturnType<typeof fake>>();
    expect(r.hand(HOME_TERMINAL, 's', '/w')).toBe(false);
  });
});

describe("carrying home's terminal into the conversation it starts", () => {
  afterEach(() => {
    setTerminalOpen(HOME_TERMINAL, false);
    setTerminalOpen('s', false);
  });

  it('moves the shell and shows the conversation its terminal, and home no longer shows one', () => {
    const r = terminalRegistry<ReturnType<typeof fake>>();
    const t = r.acquire(HOME_TERMINAL, () => fake('/w'));
    setTerminalOpen(HOME_TERMINAL, true);
    expect(carryHomeTerminal('s', '/w', r)).toBe(true);
    expect(r.get('s')).toBe(t);
    expect(t.ended).toBe(false);
    expect(terminalOpen('s')).toBe(true);
    expect(terminalOpen(HOME_TERMINAL)).toBe(false);
  });

  it("leaves home's shell on home when the conversation opened in another folder, and opens it no terminal", () => {
    const r = terminalRegistry<ReturnType<typeof fake>>();
    const t = r.acquire(HOME_TERMINAL, () => fake('/w'));
    setTerminalOpen(HOME_TERMINAL, true);
    expect(carryHomeTerminal('s', '/v', r)).toBe(false);
    expect(t.ended).toBe(false);
    expect(terminalOpen('s')).toBe(false);
    expect(terminalOpen(HOME_TERMINAL)).toBe(true);
  });

  it('leaves everything alone when home has no shell', () => {
    const r = terminalRegistry<ReturnType<typeof fake>>();
    setTerminalOpen(HOME_TERMINAL, true);
    expect(carryHomeTerminal('s', '/w', r)).toBe(false);
    expect(terminalOpen('s')).toBe(false);
  });

  it('happens before the conversation shows, while home is still on screen', async () => {
    const shown: boolean[] = [];
    // The window's own registry: startConversation carries what home has there.
    const { liveTerminals } = await import('../web/src/terminal/live');
    const t = fake('/w');
    liveTerminals.acquire(HOME_TERMINAL, () => t as never);
    await startConversation(
      { open: async () => 's', show: () => void shown.push(liveTerminals.get('s') === (t as never)) },
      { cwd: '/w', mode: 'code' },
    );
    expect(shown).toEqual([true]);
    liveTerminals.end('s');
    expect(t.ended).toBe(true);
  });
});

describe('closing a terminal (the X, the toolbar button, View ▸ Terminal)', () => {
  type Fake = ReturnType<typeof fake>;
  /** The owner `s` with a terminal that is shown, and what the app answers when asked whether it may end. */
  const shown = (mayEnd: () => Promise<boolean>) => {
    const r = terminalRegistry<Fake>();
    const t = r.acquire('s', () => Object.assign(fake('/w'), { mayEnd }));
    setTerminalOpen('s', true);
    return { r, t };
  };
  afterEach(() => setTerminalOpen('s', false));

  it('hides the pane and ends the shell once the app says it may', async () => {
    const { r, t } = shown(async () => true);
    await closeTerminal('s', r);
    expect(t.ended).toBe(true);
    expect(r.get('s')).toBeUndefined();
    expect(terminalOpen('s')).toBe(false);
  });

  it('leaves the pane and the shell as they are after Cancel, or when the app could not be asked', async () => {
    for (const mayEnd of [async () => false, () => Promise.reject(new Error('no answer'))]) {
      const { r, t } = shown(mayEnd);
      await closeTerminal('s', r);
      expect(t.ended).toBe(false);
      expect(terminalOpen('s')).toBe(true);
    }
  });

  it('asks once however often it is told to close while the question is up', async () => {
    let answer = (_yes: boolean) => {};
    const mayEnd = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const { r, t } = shown(mayEnd);
    const first = closeTerminal('s', r);
    const second = toggleTerminal('s', r);
    expect(mayEnd).toHaveBeenCalledTimes(1);
    answer(true);
    await Promise.all([first, second]);
    expect(t.ended).toBe(true);
    // The second press didn't open it again.
    expect(terminalOpen('s')).toBe(false);
  });

  it('leaves alone a shell that moved to a conversation while the question was up', async () => {
    let answer = (_yes: boolean) => {};
    const { r, t } = shown(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const closing = closeTerminal('s', r);
    r.hand('s', 'other', '/w');
    answer(true);
    await closing;
    expect(t.ended).toBe(false);
  });

  it('hides a pane that has no shell yet, and toggling shows a hidden one', async () => {
    const r = terminalRegistry<Fake>();
    await toggleTerminal('s', r);
    expect(terminalOpen('s')).toBe(true);
    await toggleTerminal('s', r);
    expect(terminalOpen('s')).toBe(false);
  });
});

describe('what a page knows of its terminals', () => {
  const running = (commands: () => Promise<string[]>) => Object.assign(fake('/w'), { commands });

  it('names every command that runs in the conversations about to be deleted, and in no other', async () => {
    const r = terminalRegistry<Owned>();
    r.acquire('a', () => running(async () => ['npm run dev']));
    r.acquire('b', () => running(async () => []));
    r.acquire('c', () => running(async () => ['vim notes.md', 'sleep 9']));
    r.acquire('d', () => running(async () => ['top']));
    expect(await commandsRunningIn(['a', 'b', 'c', 'none'], r)).toEqual(['npm run dev', 'vim notes.md', 'sleep 9']);
  });

  it('says a command runs when the app could not be asked', async () => {
    const r = terminalRegistry<Owned>();
    r.acquire('a', () => running(() => Promise.reject(new Error('no answer'))));
    expect(await commandsRunningIn(['a'], r)).toEqual(['a command']);
  });

  it('lists whose shells run, but not the one asking or a shell that ended', () => {
    const r = terminalRegistry<Owned>();
    r.acquire(HOME_TERMINAL, () => fake('/w'));
    r.acquire('a', () => fake('/w'));
    r.acquire('ended', () => Object.assign(fake('/w'), { phase: { kind: 'exited', code: 0 } }));
    r.acquire('asking', () => Object.assign(fake('/w'), { phase: { kind: 'starting' } }));
    expect(shellsElsewhere('asking', r)).toEqual([HOME_TERMINAL, 'a']);
  });

  it('says where the shells are when the window has as many as it may', () => {
    const error = 'This window already has 8 terminals open. Close one to open another.';
    expect(windowFull(error, ['“Fix the parser”', '“Lisbon”', 'Home'])).toBe(
      `${error} They are in “Fix the parser”, “Lisbon” and Home.`,
    );
    expect(windowFull(error, ['Home'])).toBe(`${error} They are in Home.`);
    expect(windowFull(error, [])).toBe(error);
  });
});

describe('the folder a window reports, which the app lets a terminal open in', () => {
  it("is the conversation's on a conversation, home's on home, and none elsewhere", () => {
    expect(windowCwd('conversation', '/c', '/h')).toBe('/c');
    expect(windowCwd('home', undefined, '/h')).toBe('/h');
    expect(windowCwd('settings', undefined, '/h')).toBeUndefined();
  });

  it("holds home's terminal back until the window has reported its folder, and only so long", async () => {
    let opened = false;
    const waiting = whenReported('/reported').then(() => {
      opened = true;
    });
    await Promise.resolve();
    expect(opened).toBe(false);
    noteReported('/reported');
    await waiting;
    expect(opened).toBe(true);
    // Once reported, a folder needs no second report.
    await whenReported('/reported');
    vi.useFakeTimers();
    try {
      const late = whenReported('/never', 100);
      vi.advanceTimersByTime(100);
      await late;
    } finally {
      vi.useRealTimers();
    }
  });

  it('home keeps its folder in a store the window reads', () => {
    setHomeFolder('/h');
    expect(homeFolder()).toBe('/h');
    setHomeFolder(undefined);
    expect(homeFolder()).toBeUndefined();
  });
});

describe('the home page and the terminal', () => {
  const terminal: TerminalBridge = {
    open: async () => ({ ok: true, id: 't1' }),
    resize: () => {},
    close: () => {},
    mayClose: async () => true,
    commands: async () => [],
  };
  const bridge = (o: Partial<DesktopBridge> = {}) =>
    ({ onCommand: (_fn: (c: DesktopCommand) => void) => () => {}, ...o }) as DesktopBridge;
  const page = () =>
    renderToStaticMarkup(
      createElement(HomePage, { request: (() => new Promise(() => {})) as never, onStart: async () => {} }),
    );

  afterEach(() => {
    setTerminalOpen(HOME_TERMINAL, false);
    vi.unstubAllGlobals();
  });

  it('offers nothing new in quail web, which has no bridge', () => {
    setTerminalOpen(HOME_TERMINAL, true);
    const out = page();
    expect(out).not.toContain('terminal');
    expect(out).not.toContain('conversation-row');
  });

  it('offers a button in the app, and once open a pane that says it is waiting for the folder', () => {
    vi.stubGlobal('quailDesktop', bridge({ terminal }));
    const closed = page();
    expect(closed).toContain('aria-label="Show the terminal"');
    expect(closed).not.toContain('terminal-pane');
    setTerminalOpen(HOME_TERMINAL, true);
    const open = page();
    expect(open).toContain('aria-label="Hide the terminal"');
    expect(open).toMatch(
      /<div class="conversation-row"><div class="home-stage"><canvas[^>]*><\/canvas><div class="home" data-mode="chat">/,
    );
    expect(open).toMatch(/<div class="conversation-side"[^>]*><section class="terminal-pane" aria-label="Terminal">/);
    // The request never answers, so home doesn't know its folder yet.
    expect(open).toMatch(/still loading/);
  });
});
