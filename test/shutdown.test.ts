import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createWorktree, finishWorktree } from '../src/git/worktree';
import { SAME_SIGNAL_MS, Shutdown, signalExitCode, stopOnSignals, terminalRestoreSequence } from '../src/shutdown';

function fakeTerminal() {
  const written: string[] = [];
  const stdin = { isTTY: true, isRaw: true, setRawMode: vi.fn((on: boolean) => void (stdin.isRaw = on)) };
  const stdout = { isTTY: true, write: (s: string) => written.push(s) };
  return { stdin, stdout, written };
}

function fakeProcess() {
  const proc = Object.assign(new EventEmitter(), {
    exit: vi.fn(() => undefined),
    stderr: { text: '', write: (s: string) => void (proc.stderr.text += s) },
  });
  return proc;
}

describe('terminalRestoreSequence', () => {
  it('undoes every mode that is on, mouse first and title last', () => {
    expect(terminalRestoreSequence({ mouse: true, kitty: true, altScreen: true, title: true, cursor: true })).toBe(
      '\x1b[?1006l\x1b[?1000l\x1b[<u\x1b[?1049l\x1b[?25h\x1b[23;0t',
    );
  });
  it('is empty when nothing is on', () => {
    expect(terminalRestoreSequence({})).toBe('');
  });
  it("doesn't pop a kitty flag or a title that was never pushed", () => {
    const s = terminalRestoreSequence({ mouse: true });
    expect(s).not.toContain('\x1b[<u');
    expect(s).not.toContain('\x1b[23;0t');
  });
});

describe('Shutdown', () => {
  it('takes the UI down, restores the terminal, then runs cleanups, once', () => {
    const term = fakeTerminal();
    const sd = new Shutdown(term);
    const order: string[] = [];
    sd.onShutdown(() => order.push('jobs'));
    sd.onUiShutdown(() => order.push(`ui (raw ${term.stdin.isRaw})`));
    sd.onShutdown(() => order.push(`store (raw ${term.stdin.isRaw})`));
    sd.setTerminalMode('kitty', true);
    sd.setTerminalMode('mouse', true);
    sd.setTerminalMode('cursor', true);
    sd.run();
    sd.run();
    expect(order).toEqual(['ui (raw true)', 'jobs', 'store (raw false)']);
    expect(term.stdin.setRawMode).toHaveBeenCalledWith(false);
    expect(term.written).toEqual(['\x1b[?1006l\x1b[?1000l\x1b[<u\x1b[?25h']);
  });

  it('undoes only the modes still on', () => {
    const term = fakeTerminal();
    const sd = new Shutdown(term);
    sd.setTerminalMode('altScreen', true);
    sd.setTerminalMode('altScreen', false); // Ink left the alternate screen itself
    sd.setTerminalMode('title', true);
    sd.run();
    expect(term.written).toEqual(['\x1b[23;0t']);
  });

  it('keeps going when a step throws', () => {
    const sd = new Shutdown(fakeTerminal());
    const later = vi.fn();
    sd.onShutdown(() => {
      throw new Error('boom');
    });
    sd.onShutdown(later);
    sd.run();
    expect(later).toHaveBeenCalled();
  });

  it('writes nothing to a terminal that is not a TTY', () => {
    const term = fakeTerminal();
    term.stdout.isTTY = false;
    term.stdin.isTTY = false;
    const sd = new Shutdown(term);
    sd.setTerminalMode('cursor', true);
    sd.run();
    expect(term.written).toEqual([]);
    expect(term.stdin.setRawMode).not.toHaveBeenCalled();
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)('on %s runs the steps and exits %i', (signal, code) => {
    const proc = fakeProcess();
    const sd = new Shutdown(fakeTerminal());
    const step = vi.fn();
    sd.onShutdown(step);
    sd.install(proc);
    proc.emit(signal);
    expect(step).toHaveBeenCalledOnce();
    expect(proc.exit).toHaveBeenCalledWith(code);
    expect(signalExitCode(signal)).toBe(code);
  });

  it('leaves out a signal the caller handles itself', () => {
    const proc = fakeProcess();
    const sd = new Shutdown(fakeTerminal());
    sd.install(proc, ['SIGTERM']);
    expect(proc.listenerCount('SIGINT')).toBe(0);
  });

  it('on an uncaught exception restores the terminal, then reports the error and exits 1', () => {
    const proc = fakeProcess();
    const term = fakeTerminal();
    const sd = new Shutdown(term);
    sd.setTerminalMode('altScreen', true);
    sd.install(proc);
    proc.emit('uncaughtException', new Error('render blew up'));
    expect(term.written.join('')).toContain('\x1b[?1049l');
    expect(proc.stderr.text).toMatch(/unexpected error:\nError: render blew up/);
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it('runs on the exit event too', () => {
    const proc = fakeProcess();
    const sd = new Shutdown(fakeTerminal());
    const step = vi.fn();
    sd.onShutdown(step);
    sd.install(proc);
    proc.emit('exit', 0);
    expect(step).toHaveBeenCalledOnce();
    expect(sd.finished).toBe(true);
  });
});

describe('worktrees on an interrupted session', () => {
  const repo = () => {
    const d = mkdtempSync(join(tmpdir(), 'quail-sd-wt-'));
    const g = (...a: string[]) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
    g('init', '-q', '-b', 'main');
    writeFileSync(join(d, 'a.txt'), 'a');
    g('add', '.');
    g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    return d;
  };
  const interrupted = (w: ReturnType<typeof createWorktree>) => {
    const proc = fakeProcess();
    const sd = new Shutdown(fakeTerminal());
    const messages: string[] = [];
    sd.onShutdown(() => messages.push(finishWorktree(w).message));
    sd.install(proc);
    proc.emit('SIGTERM');
    return messages;
  };

  it('removes an unchanged worktree when SIGTERM stops quail', () => {
    const w = createWorktree(repo(), 'idle');
    interrupted(w);
    expect(existsSync(w.path)).toBe(false);
  });

  it('keeps a worktree with changes and says where it is', () => {
    const w = createWorktree(repo(), 'busy');
    writeFileSync(join(w.path, 'b.txt'), 'b');
    const messages = interrupted(w);
    expect(existsSync(w.path)).toBe(true);
    expect(messages[0]).toContain(w.path);
  });
});

describe('closeDb', () => {
  it('folds the write-ahead log into the database, and the next getDb opens it again', async () => {
    const store = await import('../src/store/db');
    const path = join(mkdtempSync(join(tmpdir(), 'quail-sd-db-')), 'q.db');
    store.getDb(path).exec('CREATE TABLE t (x); INSERT INTO t VALUES (1);');
    expect(existsSync(`${path}-wal`)).toBe(true);
    store.closeDb();
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(store.getDb(path).prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 1 });
    store.closeDb();
  });
});

describe('stopOnSignals', () => {
  it('saves and then exits', async () => {
    let saved = () => {};
    const proc = fakeProcess();
    stopOnSignals(() => new Promise<void>((resolve) => (saved = resolve)), proc);
    proc.emit('SIGTERM');
    expect(proc.exit).not.toHaveBeenCalled();
    saved();
    await new Promise((r) => setImmediate(r));
    expect(proc.exit).toHaveBeenCalledWith(0);
  });

  it('exits at once on a second signal, through process.exit, so the exit handlers stop what quail started', () => {
    const stop = vi.fn(() => new Promise<void>(() => {}));
    const proc = fakeProcess();
    let now = 0;
    stopOnSignals(stop, proc, () => now);
    proc.emit('SIGINT');
    // Two that come together are one request: a Ctrl-C can reach a process twice.
    now = SAME_SIGNAL_MS - 1;
    proc.emit('SIGINT');
    expect(proc.exit).not.toHaveBeenCalled();
    now += SAME_SIGNAL_MS;
    proc.emit('SIGINT');
    expect(proc.exit).toHaveBeenCalledWith(signalExitCode('SIGINT'));
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
