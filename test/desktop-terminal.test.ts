import { chmodSync, mkdirSync, mkdtempSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SMOKE_TERMINAL_OUTPUT, smokeTerminal } from '../electron/smoke';
import {
  asTerminalId,
  asTerminalOpenRequest,
  asTerminalSize,
  FALLBACK_SHELL,
  foregroundIsBusy,
  loadNodePty,
  MAX_TERMINALS_PER_WINDOW,
  makeExecutable,
  OutputBatcher,
  type PtyProcess,
  type SpawnPty,
  TerminalManager,
  type TerminalPort,
  terminalCwdAllowed,
  terminalEnv,
  terminalPortFrom,
  terminalShell,
} from '../electron/terminal';

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), 'quail-terminal-')));

describe('terminalCwdAllowed', () => {
  it('allows a folder the window opened, and folders inside it', () => {
    const root = temp();
    mkdirSync(join(root, 'src'));
    expect(terminalCwdAllowed(root, [root])).toBe(true);
    expect(terminalCwdAllowed(join(root, 'src'), [root])).toBe(true);
  });

  it('compares real paths, so a symlinked spelling of the same folder agrees', () => {
    const root = temp();
    const link = join(temp(), 'link');
    symlinkSync(root, link);
    expect(terminalCwdAllowed(link, [root])).toBe(true);
    expect(terminalCwdAllowed(root, [link])).toBe(true);
  });

  it('refuses a folder beside or above the opened one, and one whose name only starts the same', () => {
    const parent = temp();
    const root = join(parent, 'app');
    mkdirSync(root);
    mkdirSync(join(parent, 'app-secrets'));
    expect(terminalCwdAllowed(parent, [root])).toBe(false);
    expect(terminalCwdAllowed(join(parent, 'app-secrets'), [root])).toBe(false);
  });

  it('refuses a symlink inside the folder that leads out of it', () => {
    const root = temp();
    symlinkSync(temp(), join(root, 'out'));
    expect(terminalCwdAllowed(join(root, 'out'), [root])).toBe(false);
  });

  it('refuses what it cannot verify: relative, missing, a file, not a string, or no folders at all', () => {
    const root = temp();
    writeFileSync(join(root, 'file.txt'), 'x');
    expect(terminalCwdAllowed('relative', [root])).toBe(false);
    expect(terminalCwdAllowed(join(root, 'missing'), [root])).toBe(false);
    expect(terminalCwdAllowed(join(root, 'file.txt'), [root])).toBe(false);
    expect(terminalCwdAllowed(42, [root])).toBe(false);
    expect(terminalCwdAllowed(root, [])).toBe(false);
    expect(terminalCwdAllowed(root, ['relative', join(root, 'missing')])).toBe(false);
  });
});

describe('request shapes', () => {
  it('clamps sizes to what a pty can be and refuses non-numbers', () => {
    expect(asTerminalSize(80.7, 24.2)).toEqual({ cols: 80, rows: 24 });
    expect(asTerminalSize(0, -5)).toEqual({ cols: 2, rows: 1 });
    expect(asTerminalSize(1e9, 1e9)).toEqual({ cols: 1000, rows: 500 });
    expect(asTerminalSize(Number.NaN, 24)).toBeUndefined();
    expect(asTerminalSize(80, Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(asTerminalSize('80', 24)).toBeUndefined();
  });

  it('reads an open request field by field', () => {
    expect(asTerminalOpenRequest({ cwd: '/x', cols: 100, rows: 30, extra: 1 })).toEqual({
      cwd: '/x',
      cols: 100,
      rows: 30,
    });
    expect(asTerminalOpenRequest({ cwd: 1, cols: 100, rows: 30 })).toBeUndefined();
    expect(asTerminalOpenRequest({ cwd: '/x', cols: 'wide', rows: 30 })).toBeUndefined();
    expect(asTerminalOpenRequest(null)).toBeUndefined();
    expect(asTerminalOpenRequest(['/x', 80, 24])).toBeUndefined();
  });

  it('accepts only ids the manager hands out', () => {
    expect(asTerminalId('t1')).toBe('t1');
    expect(asTerminalId('t42')).toBe('t42');
    for (const bad of ['t0', '1', 't', 'T1', 't1 ', '../t1', 1, undefined, `t${'9'.repeat(20)}`])
      expect(asTerminalId(bad), String(bad)).toBeUndefined();
  });
});

describe('terminalShell', () => {
  it("runs the owner's shell as a login shell", () => {
    expect(terminalShell('/bin/bash', () => true)).toEqual({ file: '/bin/bash', args: ['-l'] });
  });

  it('falls back to zsh when $SHELL is unset, relative or not executable', () => {
    expect(terminalShell(undefined, () => true).file).toBe(FALLBACK_SHELL);
    expect(terminalShell('bash', () => true).file).toBe(FALLBACK_SHELL);
    expect(terminalShell('/no/such/shell').file).toBe(FALLBACK_SHELL);
    const notExecutable = join(temp(), 'shell');
    writeFileSync(notExecutable, '');
    expect(terminalShell(notExecutable).file).toBe(FALLBACK_SHELL);
  });
});

describe('terminalEnv', () => {
  it("gives the shell a UTF-8 locale when it has none, and leaves the owner's alone", () => {
    const none = terminalEnv({ HOME: '/Users/me', PATH: '/usr/bin:/bin', SHELL: '/bin/zsh' });
    expect(none.LANG).toMatch(/UTF-8$/);
    expect(terminalEnv({ LANG: 'fr_FR.ISO8859-1' }).LANG).toBe('fr_FR.ISO8859-1');
    expect(terminalEnv({ LC_ALL: 'C' }).LANG).toBeUndefined();
    expect(terminalEnv({ LC_CTYPE: 'de_DE.UTF-8' }).LANG).toBeUndefined();
  });

  it("keeps the shell's environment, drops the app's own markers and another terminal's, and says what it draws", () => {
    const env = terminalEnv({
      PATH: '/usr/bin',
      HOME: '/Users/me',
      OPENAI_API_KEY: 'k',
      QUAIL_CONFIG_DIR: '/c',
      QUAIL_DESKTOP_ENV: 'fallback',
      ELECTRON_RUN_AS_NODE: '1',
      TERM: 'dumb',
      TERM_PROGRAM: 'iTerm.app',
      TERM_PROGRAM_VERSION: '3.5',
      TERM_SESSION_ID: 'w0',
      GONE: undefined,
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/Users/me',
      OPENAI_API_KEY: 'k',
      QUAIL_CONFIG_DIR: '/c',
      LANG: 'en_US.UTF-8',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'quail',
    });
  });
});

describe('foregroundIsBusy', () => {
  it('counts the shell, by name, path or login name, as idle', () => {
    expect(foregroundIsBusy('zsh', '/bin/zsh')).toBe(false);
    expect(foregroundIsBusy('-zsh', '/bin/zsh')).toBe(false);
    expect(foregroundIsBusy('/bin/zsh', '/bin/zsh')).toBe(false);
    expect(foregroundIsBusy('', '/bin/zsh')).toBe(false);
  });

  it('counts anything else in the foreground as busy', () => {
    expect(foregroundIsBusy('vim', '/bin/zsh')).toBe(true);
    expect(foregroundIsBusy('node', '/opt/homebrew/bin/fish')).toBe(true);
  });
});

describe('OutputBatcher', () => {
  it('sends what arrives within one tick as one message', () => {
    const sent: string[] = [];
    const ticks: (() => void)[] = [];
    const batcher = new OutputBatcher(
      (text) => sent.push(text),
      (fn) => ticks.push(fn),
    );
    batcher.push('a');
    batcher.push('');
    batcher.push('b');
    expect(ticks).toHaveLength(1);
    expect(sent).toEqual([]);
    ticks.shift()?.();
    expect(sent).toEqual(['ab']);
    batcher.push('c');
    batcher.flush();
    expect(sent).toEqual(['ab', 'c']);
    // The tick scheduled for 'c' finds nothing left to send.
    ticks.shift()?.();
    expect(sent).toEqual(['ab', 'c']);
  });
});

/** An in-process pair of connected TerminalPorts, standing in for a MessageChannelMain. */
function portPair(): { main: TerminalPort; page: TerminalPort } {
  type End = TerminalPort & { listeners: ((d: unknown) => void)[]; closers: (() => void)[]; other?: End };
  let closed = false;
  const end = (): End => {
    const e: End = {
      listeners: [],
      closers: [],
      post: (m) => {
        if (closed) return;
        queueMicrotask(() => {
          for (const fn of e.other?.listeners ?? []) fn(m);
        });
      },
      onMessage: (fn) => {
        e.listeners.push(fn);
      },
      onClose: (fn) => {
        e.closers.push(fn);
      },
      close: () => {
        if (closed) return;
        closed = true;
        for (const fn of [...e.closers, ...(e.other?.closers ?? [])]) fn();
      },
    };
    return e;
  };
  const main = end();
  const page = end();
  main.other = page;
  page.other = main;
  return { main, page };
}

class FakePty implements PtyProcess {
  pid = 1234;
  process = 'zsh';
  written: string[] = [];
  killed: (string | undefined)[] = [];
  size?: [number, number];
  data?: (d: string) => void;
  exit?: (e: { exitCode: number }) => void;
  onData(fn: (d: string) => void) {
    this.data = fn;
  }
  onExit(fn: (e: { exitCode: number }) => void) {
    this.exit = fn;
  }
  write(d: string) {
    this.written.push(d);
  }
  resize(cols: number, rows: number) {
    this.size = [cols, rows];
  }
  kill(signal?: string) {
    this.killed.push(signal);
  }
  paused = false;
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
  destroyed = 0;
  destroy() {
    this.destroyed++;
  }
}

/** The jobs the fake manager finds in every shell; undefined means `ps` could not say. */
let jobs: string[] | undefined;

function fakeManager(env: Record<string, string> = { SHELL: '/bin/zsh', PATH: '/usr/bin' }, killAfterMs = 20) {
  const ptys: FakePty[] = [];
  const spawned: Parameters<SpawnPty>[] = [];
  const spawn: SpawnPty = (...args) => {
    spawned.push(args);
    const pty = new FakePty();
    ptys.push(pty);
    return pty;
  };
  jobs = [];
  const manager = new TerminalManager({
    spawn: () => spawn,
    env: () => env,
    killAfterMs,
    jobs: (pids) => jobs && new Map(pids.map((pid) => [pid, jobs ?? []])),
  });
  const pages = new Map<string, TerminalPort>();
  const connect = (id: string) => {
    const pair = portPair();
    pages.set(id, pair.page);
    return pair.main;
  };
  return { manager, ptys, spawned, pages, connect };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('TerminalManager', () => {
  it("starts a login shell in the folder at the page's size, with the terminal's environment", () => {
    const root = temp();
    const { manager, spawned, pages, connect } = fakeManager({ SHELL: '/bin/sh', PATH: '/usr/bin' });
    const opened = manager.open(1, { cwd: root, cols: 100, rows: 30 }, [root], connect);
    expect(opened).toEqual({ ok: true, id: 't1' });
    expect(pages.has('t1')).toBe(true);
    const [file, args, o] = spawned[0];
    expect(file).toBe('/bin/sh');
    expect(args).toEqual(['-l']);
    expect(o).toMatchObject({ cwd: root, cols: 100, rows: 30, name: 'xterm-256color' });
    expect(o.env).toMatchObject({ TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'quail' });
  });

  it("says so when the conversation's folder has been deleted or moved", () => {
    const { manager, spawned, connect } = fakeManager();
    const gone = join(temp(), 'project');
    for (const cwd of [gone, join(gone, 'src')])
      expect(manager.open(1, { cwd, cols: 80, rows: 24 }, [gone], connect)).toEqual({
        ok: false,
        error: `The folder ${cwd} is gone, so a terminal can't open there. Put it back, or start a conversation in another folder.`,
      });
    expect(spawned).toHaveLength(0);
  });

  it('refuses a folder the window has not opened, with a sentence, and starts nothing', () => {
    const { manager, spawned, connect } = fakeManager();
    const opened = manager.open(1, { cwd: temp(), cols: 80, rows: 24 }, [temp()], connect);
    expect(opened).toEqual({ ok: false, error: 'The terminal can only open in a folder this window has open.' });
    expect(spawned).toHaveLength(0);
  });

  it('says why when node-pty is missing or the shell will not start', () => {
    const root = temp();
    const missing = new TerminalManager({ spawn: () => 'node-pty is missing.', env: () => ({}) });
    expect(missing.open(1, { cwd: root, cols: 80, rows: 24 }, [root], () => portPair().main)).toEqual({
      ok: false,
      error: 'node-pty is missing.',
    });
    const failing = new TerminalManager({
      spawn: () => () => {
        throw new Error('posix_spawnp failed');
      },
      env: () => ({ SHELL: '/bin/sh' }),
    });
    expect(failing.open(1, { cwd: root, cols: 80, rows: 24 }, [root], () => portPair().main)).toEqual({
      ok: false,
      error: 'The terminal could not start /bin/sh: posix_spawnp failed.',
    });
  });

  it(`allows ${MAX_TERMINALS_PER_WINDOW} terminals per window, counting each window on its own`, () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager();
    for (let i = 0; i < MAX_TERMINALS_PER_WINDOW; i++)
      expect(manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect).ok).toBe(true);
    expect(manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect)).toEqual({
      ok: false,
      error: 'This window already has 8 terminals open. Close one to open another.',
      full: true,
    });
    expect(manager.open(2, { cwd: root, cols: 80, rows: 24 }, [root], connect).ok).toBe(true);
    // A shell that exited no longer counts.
    ptys[0].exit?.({ exitCode: 0 });
    expect(manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect).ok).toBe(true);
  });

  it("relays the page's typing to the pty and the pty's output, batched, then its exit, to the page", async () => {
    const root = temp();
    const { manager, connect, pages, ptys } = fakeManager();
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    const page = pages.get('t1') as TerminalPort;
    const got: unknown[] = [];
    page.onMessage((m) => got.push(m));
    page.post('ls\r');
    page.post({ exit: 1 });
    await tick();
    expect(ptys[0].written).toEqual(['ls\r']);
    ptys[0].data?.('a');
    ptys[0].data?.('b');
    await tick();
    expect(got).toEqual(['ab']);
    ptys[0].data?.('bye');
    ptys[0].exit?.({ exitCode: 3 });
    await tick();
    expect(got).toEqual(['ab', 'bye', { exit: 3 }]);
  });

  it('resizes and closes only the requesting window’s terminals, killing the shell with SIGHUP', () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager();
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    manager.resize(2, 't1', 120, 40);
    manager.close(2, 't1');
    expect(ptys[0].size).toBeUndefined();
    expect(ptys[0].killed).toEqual([]);
    manager.resize(1, 't1', 120, 40);
    expect(ptys[0].size).toEqual([120, 40]);
    manager.close(1, 't1');
    expect(ptys[0].killed).toEqual(['SIGHUP']);
    manager.close(1, 't1');
    expect(ptys[0].killed).toEqual(['SIGHUP']);
    expect(manager.running(1)).toBe(0);
  });

  it('closes the master side on close, and sends SIGKILL to a shell that ignores SIGHUP', async () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager();
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    manager.close(1, 't1');
    manager.close(1, 't2');
    expect(ptys.map((p) => p.destroyed)).toEqual([1, 1]);
    // The second shell honours the hangup; the first ignores it.
    ptys[1].exit?.({ exitCode: 0 });
    await new Promise((r) => setTimeout(r, 60));
    await vi.waitFor(() => expect(ptys[0].killed).toEqual(['SIGHUP', 'SIGKILL']), 4000);
    expect(ptys[1].killed).toEqual(['SIGHUP']);
  });

  it('ends the shell it just started when the window cannot be given its port', async () => {
    const root = temp();
    const { manager, ptys } = fakeManager();
    const opened = manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], () => {
      throw new Error('the window is gone');
    });
    expect(opened).toEqual({
      ok: false,
      error: 'The terminal started but could not reach this window: the window is gone.',
    });
    expect(ptys[0].killed).toEqual(['SIGHUP']);
    expect(ptys[0].destroyed).toBe(1);
    expect(manager.running(1)).toBe(0);
    await new Promise((r) => setTimeout(r, 60));
    await vi.waitFor(() => expect(ptys[0].killed).toEqual(['SIGHUP', 'SIGKILL']), 4000);
  });

  it('forgets a terminal once its exit is posted, so open-and-exit loops leave nothing behind', async () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager();
    for (let i = 0; i < MAX_TERMINALS_PER_WINDOW * 3; i++) {
      const opened = manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
      expect(opened.ok).toBe(true);
      ptys[i].exit?.({ exitCode: 0 });
    }
    expect(manager.running(1)).toBe(0);
    // Closing an id that already exited does nothing: its shell is not signalled again.
    manager.close(1, 't1');
    expect(ptys[0].killed).toEqual([]);
  });

  it("ends a window's terminals when it closes or reloads, and every terminal at quit", () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager();
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    manager.open(2, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    manager.closeWindow(1);
    expect(ptys.map((p) => p.killed.length)).toEqual([1, 1, 0]);
    manager.closeAll();
    expect(ptys.map((p) => p.killed.length)).toEqual([1, 1, 1]);
  });

  it("ends a terminal when the page's end of its port closes", () => {
    const root = temp();
    const { manager, connect, pages, ptys } = fakeManager();
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    pages.get('t1')?.close();
    expect(ptys[0].killed).toEqual(['SIGHUP']);
    expect(manager.running(1)).toBe(0);
  });

  it('is busy while the shell has a job, whatever the process in front is named', () => {
    const root = temp();
    const { manager, connect } = fakeManager();
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    expect([manager.hasBusyTerminal(), manager.commands(1, 't1')]).toEqual([false, []]);
    jobs = ['npm run dev', 'vim notes.md'];
    expect([manager.hasBusyTerminal(), manager.commands(1, 't1')]).toEqual([true, ['npm run dev', 'vim notes.md']]);
    // Another window's terminal is none of this window's business.
    expect(manager.commands(2, 't1')).toEqual([]);
  });

  it('lets a command that prints faster than the page draws wait until the page has caught up', async () => {
    const root = temp();
    const { manager, ptys, pages, connect } = fakeManager();
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    const page = pages.get('t1');
    const print = async (length: number) => {
      ptys[0].data?.('y'.repeat(length));
      await tick();
    };
    await print(500_000);
    expect(ptys[0].paused).toBe(false);
    await print(100_000);
    expect(ptys[0].paused).toBe(true);
    page?.post({ taken: 'all' } as never);
    page?.post({ taken: 400_000 } as never);
    await tick();
    expect(ptys[0].paused).toBe(true);
    page?.post({ taken: 100_000 } as never);
    await tick();
    expect(ptys[0].paused).toBe(false);
    // What the page has taken is never typed into the shell.
    expect(ptys[0].written).toEqual([]);
  });

  it('counts a shell as busy when nobody can say what runs in it', () => {
    const root = temp();
    const { manager, connect } = fakeManager();
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    jobs = undefined;
    expect(manager.hasBusyTerminal()).toBe(true);
    expect(manager.isBusy(1, 't1')).toBe(true);
    expect(manager.commands(1, 't1')).toEqual(['a command']);
  });

  it('is busy only while a shell runs something in its foreground', () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager();
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    expect(manager.hasBusyTerminal()).toBe(false);
    ptys[0].process = 'npm';
    expect(manager.hasBusyTerminal()).toBe(true);
    ptys[0].exit?.({ exitCode: 0 });
    expect(manager.hasBusyTerminal()).toBe(false);
  });

  it('says whether one window or one of its terminals is busy, for closing just that', () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager();
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    manager.open(2, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    ptys[1].process = 'npm';
    expect([1, 2].map((id) => manager.hasBusyTerminal(id))).toEqual([true, false]);
    expect(['t1', 't2', 't3', 't9'].map((id) => manager.isBusy(1, id))).toEqual([false, true, false, false]);
    // Another window's terminal is none of this window's business.
    expect(manager.isBusy(2, 't2')).toBe(false);
  });

  it('waits at Quit until every shell it ended has said it exited, also one whose pane was closed before', async () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager(undefined, 60_000);
    for (let i = 0; i < 3; i++) manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    manager.close(1, 't1');
    let ended = false;
    const quit = manager.endAll({ hangUpMs: 60_000 }).then(() => {
      ended = true;
    });
    expect(ptys.map((p) => p.killed)).toEqual([['SIGHUP'], ['SIGHUP'], ['SIGHUP']]);
    ptys[1].exit?.({ exitCode: 0 });
    ptys[2].exit?.({ exitCode: 0 });
    await tick();
    expect(ended).toBe(false);
    ptys[0].exit?.({ exitCode: 0 });
    await quit;
    expect(ptys.map((p) => p.killed)).toEqual([['SIGHUP'], ['SIGHUP'], ['SIGHUP']]);
  });

  it('kills at Quit a shell that ignores the hangup, and waits for its exit too', async () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager(undefined, 60_000);
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    let ended = false;
    const quit = manager.endAll({ hangUpMs: 10, killedMs: 60_000 }).then(() => {
      ended = true;
    });
    await vi.waitFor(() => expect(ptys[0].killed).toEqual(['SIGHUP', 'SIGKILL']), 4000);
    await tick();
    expect(ended).toBe(false);
    ptys[0].exit?.({ exitCode: 0 });
    await quit;
  });

  it('never holds up a Quit for a shell that says nothing even once killed', async () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager(undefined, 60_000);
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    await manager.endAll({ hangUpMs: 0, killedMs: 10 });
    expect(ptys[0].killed).toEqual(['SIGHUP', 'SIGKILL']);
  });

  it('still waits at Quit for a shell killed after its pane closed that has not said it exited', async () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager(undefined, 5);
    manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    manager.close(1, 't1');
    await vi.waitFor(() => expect(ptys[0].killed).toEqual(['SIGHUP', 'SIGKILL']), 4000);
    let ended = false;
    const quit = manager.endAll({ hangUpMs: 60_000 }).then(() => {
      ended = true;
    });
    await tick();
    expect(ended).toBe(false);
    ptys[0].exit?.({ exitCode: 0 });
    await quit;
  });

  it('opens no terminal once the app is quitting', async () => {
    const root = temp();
    const { manager, connect, ptys } = fakeManager();
    await manager.endAll();
    expect(manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect)).toEqual({
      ok: false,
      error: 'Quail is quitting, so no terminal can open.',
    });
    expect(ptys).toEqual([]);
  });
});

describe('terminalPortFrom', () => {
  it('posts to a MessagePortMain until it closes, and starts it once something listens', () => {
    const handlers: Record<string, ((e?: { data: unknown }) => void)[]> = { message: [], close: [] };
    const posted: unknown[] = [];
    let started = false;
    const port = terminalPortFrom({
      on: (event: 'message' | 'close', fn: (e: { data: unknown }) => void) => handlers[event].push(fn as never),
      postMessage: (m: unknown) => posted.push(m),
      start: () => {
        started = true;
      },
      close: () => {},
    } as never);
    const got: unknown[] = [];
    port.onMessage((d) => got.push(d));
    expect(started).toBe(true);
    for (const fn of handlers.message) fn({ data: 'x' });
    expect(got).toEqual(['x']);
    port.post('out');
    for (const fn of handlers.close) fn();
    port.post('late');
    expect(posted).toEqual(['out']);
  });
});

describe('makeExecutable', () => {
  it("sets the execute bit node-pty's spawn-helper ships without", () => {
    const file = join(temp(), 'spawn-helper');
    writeFileSync(file, '');
    chmodSync(file, 0o644);
    makeExecutable(file);
    expect(statSync(file).mode & 0o777).toBe(0o755);
  });
});

// A real pty: node-pty's prebuilt module under vitest's Node. It ships for darwin-arm64; elsewhere it builds from
// source at npm install and, being optional, may be missing, so these skip with the reason when it can't load.
const spawn = loadNodePty();
const ptyMissing = typeof spawn === 'string' ? spawn : undefined;

describe.skipIf(ptyMissing !== undefined)(`a real pty${ptyMissing ? ` (skipped: ${ptyMissing})` : ''}`, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const real = (shell: string) => {
    vi.stubEnv('SHELL', shell);
    const manager = new TerminalManager({
      spawn: () => spawn,
      env: () => ({ SHELL: process.env.SHELL ?? '', PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '/' }),
    });
    const pages = new Map<string, TerminalPort>();
    const connect = (id: string) => {
      const pair = portPair();
      pages.set(id, pair.page);
      return pair.main;
    };
    return { manager, pages, connect };
  };

  const until = async (check: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  it('runs a command in the folder and sends its output back; closing kills the shell', async () => {
    const root = temp();
    const { manager, pages, connect } = real('/bin/sh');
    const opened = manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    if (!opened.ok) throw new Error(opened.error);
    const page = pages.get(opened.id) as TerminalPort;
    let output = '';
    const exits: unknown[] = [];
    page.onMessage((m) => {
      if (typeof m === 'string') output += m;
      else exits.push(m);
    });
    page.post('printf "h%s" i; pwd\r');
    await until(() => output.includes('hi') && output.includes(root));
    manager.close(1, opened.id);
    expect(manager.running(1)).toBe(0);
    expect(exits).toEqual([]);
  });

  it('posts the exit code once when the shell exits by itself', async () => {
    const root = temp();
    const { manager, pages, connect } = real('/bin/sh');
    const opened = manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    if (!opened.ok) throw new Error(opened.error);
    const exits: unknown[] = [];
    pages.get(opened.id)?.onMessage((m) => {
      if (typeof m !== 'string') exits.push(m);
    });
    pages.get(opened.id)?.post('exit 7\r');
    await until(() => exits.length > 0);
    expect(exits).toEqual([{ exit: 7 }]);
    expect(manager.running(1)).toBe(0);
    manager.close(1, opened.id);
  });

  it.runIf(statSafe('/bin/bash'))('is busy while the shell runs a command, and idle at its prompt', async () => {
    const root = temp();
    const { manager, pages, connect } = real('/bin/bash');
    const opened = manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], connect);
    if (!opened.ok) throw new Error(opened.error);
    let output = '';
    pages.get(opened.id)?.onMessage((m) => {
      if (typeof m === 'string') output += m;
    });
    pages.get(opened.id)?.post('echo ready-$((1+1))\r');
    await until(() => output.includes('ready-2'));
    await until(() => !manager.hasBusyTerminal());
    pages.get(opened.id)?.post('sleep 30\r');
    await until(() => manager.hasBusyTerminal());
    manager.closeAll();
    expect(manager.hasBusyTerminal()).toBe(false);
  });

  it.runIf(process.platform === 'darwin')(
    'names what runs in the background and what is suspended',
    async () => {
      const root = temp();
      const manager = new TerminalManager({
        spawn: () => spawn,
        env: () => ({ SHELL: '/bin/zsh', PATH: '/usr/bin:/bin', HOME: root, ZDOTDIR: root }),
      });
      let output = '';
      let type: (data: unknown) => void = () => {};
      const opened = manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], () => ({
        post: (m) => {
          if (typeof m === 'string') output += m;
        },
        onMessage: (fn) => {
          type = fn;
        },
        onClose: () => {},
        close: () => {},
      }));
      if (!opened.ok) throw new Error(opened.error);
      const running = () => manager.commands(1, opened.id).sort();
      try {
        type('echo ready-$((1+1))\r');
        await until(() => output.includes('ready-2'));
        await until(() => running().length === 0);
        expect(manager.isBusy(1, opened.id)).toBe(false);
        type('/bin/sleep 41 | /bin/cat &\r');
        await until(() => running().length === 1);
        type('sleep 42\r');
        await until(() => running().length === 2);
        type('\x1a');
        await until(() => output.includes('suspended'));
        expect(running()).toEqual(['sleep 41 | cat', 'sleep 42']);
        expect(manager.isBusy(1, opened.id)).toBe(true);
      } finally {
        manager.closeAll();
      }
    },
    30_000,
  );

  it('kills a shell that ignores SIGHUP once its pane closes', async () => {
    const root = temp();
    const started: PtyProcess[] = [];
    const manager = new TerminalManager({
      spawn: () => (file, args, o) => {
        const pty = (spawn as SpawnPty)(file, args, o);
        started.push(pty);
        return pty;
      },
      env: () => ({ SHELL: '/bin/sh', PATH: '/usr/bin:/bin' }),
      killAfterMs: 300,
    });
    const pages = new Map<string, TerminalPort>();
    const opened = manager.open(1, { cwd: root, cols: 80, rows: 24 }, [root], (id) => {
      const pair = portPair();
      pages.set(id, pair.page);
      return pair.main;
    });
    if (!opened.ok) throw new Error(opened.error);
    let output = '';
    pages.get(opened.id)?.onMessage((m) => {
      if (typeof m === 'string') output += m;
    });
    pages.get(opened.id)?.post("trap '' HUP; echo trapped-$((2+2))\r");
    await until(() => output.includes('trapped-4'));
    const pid = started[0].pid;
    manager.close(1, opened.id);
    await until(() => !alive(pid), 5000);
  });

  it("passes the smoke run's terminal step, which ends only once its shell has said it exited", async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    const root = temp();
    let exited = false;
    const manager = new TerminalManager({
      spawn: () => (file, args, o) => {
        const pty = (spawn as SpawnPty)(file, args, o);
        pty.onExit(() => {
          exited = true;
        });
        return pty;
      },
      env: () => ({ SHELL: '/bin/sh', PATH: '/usr/bin:/bin' }),
    });
    expect(await smokeTerminal(manager, root, portPair, 10_000)).toEqual({ ok: true });
    // The app exits next, and a shell that said so any later would crash it.
    expect(exited).toBe(true);
    expect(manager.running(0)).toBe(0);
    expect(SMOKE_TERMINAL_OUTPUT).toBe('quail-smoke-42');
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function statSafe(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
