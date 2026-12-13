import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EngineChild, EngineSupervisor, LogTail, restartDelayMs } from '../electron/engineproc';
import { linkAction } from '../electron/links';
import type { EngineToMain, MainToEngine } from '../electron/messages';
import { asOpenedFolder, MAX_RECENT, recentFrom, withOpened, withoutFolder } from '../electron/recent';
import { APP_ORIGIN, schemeTarget } from '../electron/scheme';
import { asWindowState, MAX_WINDOWS, pagePath, restorable, visibleBounds } from '../electron/windows';

describe('linkAction', () => {
  it('sends http, https and mailto links to the default browser', () => {
    expect(linkAction('https://example.com')).toBe('external');
    expect(linkAction('http://example.com/a?b=c')).toBe('external');
    expect(linkAction('mailto:a@b.c')).toBe('external');
  });

  it("keeps the app's own pages inside the window", () => {
    expect(linkAction('quail://app/c/x')).toBe('internal');
    expect(linkAction(`${APP_ORIGIN}/`)).toBe('internal');
  });

  it('refuses everything else, so nothing else can navigate a window', () => {
    for (const url of [
      'quail://other/x',
      'quail://user@app/c/x',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'not a url',
      '',
    ])
      expect(linkAction(url), url).toBe('deny');
  });
});

describe('schemeTarget', () => {
  let staticRoot = '';
  beforeEach(() => {
    staticRoot = realpathSync(mkdtempSync(join(tmpdir(), 'quail-scheme-')));
    writeFileSync(join(staticRoot, 'index.html'), '<!doctype html>');
    writeFileSync(join(staticRoot, 'app.js'), '');
  });

  it("gives a page of the app its index.html, as quail web's server does", () => {
    expect(schemeTarget(staticRoot, 'quail://app/c/abc')).toMatchObject({
      ok: true,
      file: join(staticRoot, 'index.html'),
    });
    expect(schemeTarget(staticRoot, 'quail://app/app.js')).toMatchObject({
      ok: true,
      file: join(staticRoot, 'app.js'),
    });
  });

  it('serves nothing for another host', () => {
    expect(schemeTarget(staticRoot, 'quail://evil/app.js')).toMatchObject({ ok: false, status: 404 });
  });

  it('refuses a path that tries to leave the folder', () => {
    expect(schemeTarget(staticRoot, 'quail://app/..%2f..%2fetc')).toMatchObject({ ok: false, status: 400 });
  });

  it('ignores the query', () => {
    expect(schemeTarget(staticRoot, 'quail://app/sessions?q=x')).toMatchObject({ ok: true });
  });
});

describe('restorable', () => {
  const bounds = { x: 10, y: 20, width: 800, height: 600 };

  it('keeps a conversation route and its bounds', () => {
    expect(restorable([{ path: '/c/abc', bounds }, { path: '/' }])).toEqual([
      { path: '/c/abc', bounds },
      { path: '/' },
    ]);
  });

  it('drops sign-in pages, unknown pages, non-objects and paths that are not strings', () => {
    const saved = [
      { path: '/signin' },
      { path: '/enroll' },
      { path: '/approve' },
      { path: '/nowhere' },
      { path: '//evil.example/c/x' },
      { path: 'sessions' },
      'not an object',
      null,
      { path: 42 },
      {},
      { path: '/sessions?q=x' },
    ];
    expect(restorable(saved)).toEqual([{ path: '/sessions?q=x' }]);
  });

  it('keeps the window but not bounds that are malformed', () => {
    expect(restorable([{ path: '/memory', bounds: { x: 'a', y: 0, width: 1, height: 1 } }])).toEqual([
      { path: '/memory' },
    ]);
    expect(restorable([{ path: '/memory', bounds: { x: 0, y: 0, width: 0, height: 600 } }])).toEqual([
      { path: '/memory' },
    ]);
  });

  it(`reopens at most ${MAX_WINDOWS} windows`, () => {
    const saved = Array.from({ length: 15 }, (_, i) => ({ path: `/c/s${i}` }));
    expect(restorable(saved)).toHaveLength(MAX_WINDOWS);
    expect(restorable(saved)[0]).toEqual({ path: '/c/s0' });
  });

  it('gives nothing for a file that is not a list', () => {
    expect(restorable({ path: '/' })).toEqual([]);
    expect(restorable(undefined)).toEqual([]);
  });
});

describe('visibleBounds', () => {
  const screen = { x: 0, y: 0, width: 1512, height: 944 };

  it('keeps a window that is on a screen where it was', () => {
    const bounds = { x: 100, y: 50, width: 900, height: 700 };
    expect(visibleBounds(bounds, [screen])).toEqual(bounds);
  });

  it('keeps only the size of a window left on a display that is gone, so the system places it', () => {
    expect(visibleBounds({ x: 2000, y: 100, width: 900, height: 700 }, [screen])).toEqual({ width: 900, height: 700 });
    expect(visibleBounds({ x: 1500, y: 100, width: 900, height: 700 }, [screen])).toEqual({ width: 900, height: 700 });
  });

  it('keeps a window on a second screen while that screen is there', () => {
    const bounds = { x: 2000, y: 100, width: 900, height: 700 };
    expect(visibleBounds(bounds, [screen, { x: 1512, y: 0, width: 2560, height: 1415 }])).toEqual(bounds);
  });
});

describe('pagePath', () => {
  it("is the path and query of one of the app's own pages, and nothing for anything else", () => {
    expect(pagePath('quail://app/sessions?q=x')).toBe('/sessions?q=x');
    expect(pagePath('quail://app/')).toBe('/');
    expect(pagePath('https://example.com/c/x')).toBeUndefined();
    expect(pagePath('quail://other/c/x')).toBeUndefined();
  });
});

describe('asWindowState', () => {
  it('reads what a page says about its window', () => {
    const state = { sessionId: 's1', cwd: '/w', canStop: true, approvalWaiting: false };
    expect(asWindowState(state)).toEqual(state);
    expect(asWindowState({ canStop: false, approvalWaiting: true })).toEqual({ canStop: false, approvalWaiting: true });
  });

  it('refuses anything else', () => {
    for (const bad of [
      null,
      'x',
      { canStop: 'yes', approvalWaiting: false },
      { canStop: true },
      { canStop: true, approvalWaiting: false, sessionId: 3 },
    ])
      expect(asWindowState(bad)).toBeUndefined();
  });
});

describe('recent folders', () => {
  it('puts the folder opened last first, once, and keeps at most the limit', () => {
    let list = withOpened([], { path: '/a', mode: 'code' }, 1);
    list = withOpened(list, { path: '/b', mode: 'chat' }, 2);
    list = withOpened(list, { path: '/a', mode: 'ask' }, 3);
    expect(list).toEqual([
      { path: '/a', mode: 'ask', openedAt: 3 },
      { path: '/b', mode: 'chat', openedAt: 2 },
    ]);
    for (let i = 0; i < MAX_RECENT + 5; i++) list = withOpened(list, { path: `/f${i}`, mode: 'code' }, 10 + i);
    expect(list).toHaveLength(MAX_RECENT);
    expect(list[0].path).toBe(`/f${MAX_RECENT + 4}`);
  });

  it('forgets a folder', () => {
    const list = [
      { path: '/a', mode: 'code' as const, openedAt: 2 },
      { path: '/b', mode: 'code' as const, openedAt: 1 },
    ];
    expect(withoutFolder(list, '/a')).toEqual([list[1]]);
  });

  it('reads the saved list newest first and drops what is malformed', () => {
    const saved = [
      { path: '/old', mode: 'code', openedAt: 1 },
      { path: 'relative', mode: 'code', openedAt: 5 },
      { path: '/bad-mode', mode: 'shell', openedAt: 5 },
      { path: '/no-time', mode: 'chat' },
      'junk',
      null,
      42,
      { path: '/new', mode: 'chat', openedAt: 9 },
      { path: '/new', mode: 'code', openedAt: 3 },
    ];
    expect(recentFrom(saved)).toEqual([
      { path: '/new', mode: 'chat', openedAt: 9 },
      { path: '/old', mode: 'code', openedAt: 1 },
    ]);
    expect(recentFrom({})).toEqual([]);
  });

  it('accepts only an absolute folder and a known mode from a page', () => {
    expect(asOpenedFolder({ path: '/w', mode: 'code' })).toEqual({ path: '/w', mode: 'code' });
    expect(asOpenedFolder({ path: '/w', mode: 'code', extra: 1 })).toEqual({ path: '/w', mode: 'code' });
    for (const bad of [null, { path: 'w', mode: 'code' }, { path: '/w', mode: 'root' }, { path: 1, mode: 'chat' }])
      expect(asOpenedFolder(bad)).toBeUndefined();
  });
});

describe('restartDelayMs', () => {
  it('backs off over exits in the last minute and stops at the sixth', () => {
    const now = 1_000_000;
    const exits: number[] = [];
    const delays: (number | undefined)[] = [];
    for (let i = 0; i < 6; i++) {
      exits.push(now - 5_000 + i * 1_000);
      delays.push(restartDelayMs(exits, now));
    }
    expect(delays).toEqual([0, 1000, 2000, 4000, 8000, undefined]);
  });

  it('does not count an exit older than a minute', () => {
    const now = 1_000_000;
    expect(restartDelayMs([now - 61_000, now - 1_000], now)).toBe(0);
    expect(restartDelayMs([now - 120_000, now - 61_000, now - 2_000, now - 1_000], now)).toBe(1000);
  });
});

describe('LogTail', () => {
  it('keeps the last lines, joining lines split across chunks', () => {
    const tail = new LogTail(3);
    tail.push('one\ntw');
    tail.push('o\nthree\nfour\nfi');
    expect(tail.text()).toBe('three\nfour\nfi');
    tail.push('ve\n');
    expect(tail.text()).toBe('three\nfour\nfive');
  });
});

/** A fake utility process: what the supervisor posted to it, and ways to make it speak, exit or be killed. */
class FakeChild implements EngineChild<string> {
  posted: { msg: MainToEngine; ports: string[] }[] = [];
  killed = false;
  private messageFns: ((data: unknown) => void)[] = [];
  private exitFns: ((code: number) => void)[] = [];
  private stderrFns: ((text: string) => void)[] = [];
  postMessage(msg: MainToEngine, ports: string[] = []) {
    this.posted.push({ msg, ports });
  }
  onMessage(fn: (data: unknown) => void) {
    this.messageFns.push(fn);
  }
  onExit(fn: (code: number) => void) {
    this.exitFns.push(fn);
  }
  onStderr(fn: (text: string) => void) {
    this.stderrFns.push(fn);
  }
  kill() {
    this.killed = true;
  }
  say(msg: EngineToMain) {
    for (const fn of this.messageFns) fn(msg);
  }
  exit(code: number) {
    for (const fn of this.exitFns) fn(code);
  }
  stderr(text: string) {
    for (const fn of this.stderrFns) fn(text);
  }
  ready() {
    this.say({ type: 'ready', version: '1.2.3', notify: { on: true, afterSeconds: 20 } });
  }
}

describe('EngineSupervisor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function supervise() {
    const children: FakeChild[] = [];
    const stopped: { code: number; restartInMs?: number; failure?: string }[] = [];
    const closedPorts: string[] = [];
    const logged: string[] = [];
    const messages: EngineToMain[] = [];
    const supervisor = new EngineSupervisor<string>({
      fork: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
      onStopped: (s) => stopped.push(s),
      onMessage: (m) => messages.push(m),
      onLog: (text) => logged.push(text),
      closePort: (p) => closedPorts.push(p),
    });
    const last = () => children[children.length - 1];
    return { supervisor, children, last, stopped, closedPorts, logged, messages };
  }

  it('holds a window’s port until the engine is ready, then hands it over', () => {
    const s = supervise();
    expect(s.supervisor.connect('early')).toBe(true);
    s.supervisor.start();
    expect(s.last().posted).toEqual([]);
    s.last().ready();
    expect(s.last().posted).toEqual([{ msg: { type: 'connect' }, ports: ['early'] }]);
    s.supervisor.connect('later');
    expect(s.last().posted[1]).toEqual({ msg: { type: 'connect' }, ports: ['later'] });
    expect(s.messages[0]).toMatchObject({ type: 'ready' });
  });

  it('writes the engine’s output and when it was ready to the log', () => {
    const s = supervise();
    s.supervisor.start();
    s.last().stderr('quail: config ui.notify must be true or false\n');
    s.last().ready();
    expect(s.logged.join('')).toContain('quail: config ui.notify must be true or false');
    expect(s.supervisor.info().log).toMatch(/ready/);
  });

  it('restarts an engine that exits, tells the windows, and queues ports meanwhile', () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    s.last().exit(1);
    expect(s.stopped).toEqual([{ code: 1, restartInMs: 0 }]);
    s.supervisor.connect('during restart');
    vi.advanceTimersByTime(0);
    expect(s.children).toHaveLength(2);
    expect(s.last().posted).toEqual([]);
    s.last().ready();
    expect(s.last().posted).toEqual([{ msg: { type: 'connect' }, ports: ['during restart'] }]);
  });

  it('closes ports that were waiting for an engine that then exited', () => {
    const s = supervise();
    s.supervisor.start();
    s.supervisor.connect('waiting');
    s.last().exit(1);
    expect(s.closedPorts).toEqual(['waiting']);
  });

  it('backs off on an engine that keeps failing at startup, then gives up and keeps why', () => {
    const s = supervise();
    s.supervisor.start();
    for (const delay of [0, 1000, 2000, 4000, 8000]) {
      s.last().stderr('Unknown profile "fast"\n');
      s.last().exit(1);
      expect(s.stopped.at(-1)).toEqual({ code: 1, restartInMs: delay });
      const before = s.children.length;
      vi.advanceTimersByTime(Math.max(delay - 1, 0));
      if (delay > 0) expect(s.children).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(s.children).toHaveLength(before + 1);
    }
    s.last().exit(1);
    const last = s.stopped.at(-1);
    expect(last?.restartInMs).toBeUndefined();
    expect(last?.failure).toMatch(/stopped 6 times in a minute/);
    vi.advanceTimersByTime(60_000);
    expect(s.children).toHaveLength(6);
    const info = s.supervisor.info();
    expect(info.failure).toBe(last?.failure);
    expect(info.log).toContain('Unknown profile "fast"');
  });

  it('ignores a message or exit from an engine it already replaced', () => {
    const s = supervise();
    s.supervisor.start();
    const first = s.last();
    first.exit(1);
    vi.advanceTimersByTime(0);
    first.exit(1);
    first.ready();
    expect(s.stopped).toHaveLength(1);
    s.supervisor.connect('p');
    expect(s.last().posted).toEqual([]);
  });

  it('shuts down by asking the engine and finishes when it says closed', async () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    let done = false;
    const shutdown = s.supervisor.shutdown().then(() => {
      done = true;
    });
    expect(s.last().posted.at(-1)).toEqual({ msg: { type: 'shutdown' }, ports: [] });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);
    s.last().say({ type: 'closed' });
    await shutdown;
    expect(s.last().killed).toBe(false);
    s.last().exit(0);
    expect(s.stopped).toEqual([]);
    expect(s.children).toHaveLength(1);
  });

  it('counts the engine exiting as shutdown finished, since closed may never arrive', async () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    const shutdown = s.supervisor.shutdown();
    s.last().exit(0);
    await shutdown;
    expect(s.last().killed).toBe(false);
    expect(s.stopped).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.children).toHaveLength(1);
  });

  it('kills the engine only after waiting five seconds for it', async () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    const shutdown = s.supervisor.shutdown();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(s.last().killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await shutdown;
    expect(s.last().killed).toBe(true);
  });

  it('does not restart, start or take ports once shutdown began', async () => {
    const s = supervise();
    s.supervisor.start();
    s.last().exit(1);
    await s.supervisor.shutdown();
    vi.advanceTimersByTime(60_000);
    expect(s.children).toHaveLength(1);
    s.supervisor.start();
    expect(s.children).toHaveLength(1);
    expect(s.supervisor.connect('late')).toBe(false);
    expect(s.closedPorts).toContain('late');
  });

  it('after giving up, a port is closed, not queued, so the window can be told the engine stopped', () => {
    const s = supervise();
    s.supervisor.start();
    for (let i = 0; i < 6; i++) {
      s.last().exit(1);
      vi.advanceTimersByTime(8_000);
    }
    expect(s.supervisor.info().failure).toMatch(/stopped 6 times in a minute/);
    expect(s.supervisor.connect('after giving up')).toBe(false);
    expect(s.closedPorts).toEqual(['after giving up']);
    s.supervisor.start();
    expect(s.children).toHaveLength(6);
  });

  it('treats an engine that cannot be forked as one that exited', () => {
    let forks = 0;
    const stopped: { code: number; restartInMs?: number }[] = [];
    const supervisor = new EngineSupervisor<string>({
      fork: () => {
        forks++;
        throw new Error('no such file');
      },
      onStopped: (s) => stopped.push(s),
    });
    supervisor.start();
    expect(stopped[0]).toMatchObject({ restartInMs: 0 });
    expect(supervisor.info().log).toContain('no such file');
    vi.advanceTimersByTime(60_000);
    expect(forks).toBe(6);
    expect(supervisor.info().failure).toBeDefined();
  });
});
