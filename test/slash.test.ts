import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { BUILTIN, findCommand, helpList, runSlash, SLASH_COMMANDS, type SlashHost } from '../src/ui/slash';

/** A host whose every action is a spy, around a bare session in an empty temp folder. */
function fakeHost(over: Partial<SlashHost> = {}, session: Partial<Session> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'quail-slash-'));
  const s = { cwd, think: false, mode: 'code', messages: [], ...session } as unknown as Session;
  const host: SlashHost = {
    s,
    busy: false,
    commands: helpList([]),
    notice: vi.fn(),
    md: vi.fn(),
    push: vi.fn(),
    reset: vi.fn(),
    replay: vi.fn(),
    setPicker: vi.fn(),
    setConflict: vi.fn(),
    setConnect: vi.fn(),
    requestExit: vi.fn(async () => {}),
    showLastOutput: vi.fn(),
    toggleAuto: vi.fn(),
    setPlanMode: vi.fn(),
    rerender: vi.fn(),
    setBusy: vi.fn(),
    setPhase: vi.fn(),
    drainQueue: vi.fn(),
    enqueue: vi.fn(),
    runTurn: vi.fn(async () => {}),
    submitMessage: vi.fn(async () => {}),
    stdout: process.stdout,
    switchSession: vi.fn(),
    ...over,
  };
  return host;
}

describe('the slash-command registry', () => {
  it('lists every built-in in /help, in table order, with its help line', async () => {
    const host = fakeHost();
    await runSlash('/help', host);
    const help = vi.mocked(host.md).mock.calls[0][0];
    for (const c of SLASH_COMMANDS) expect(help).toContain(`- \`${c.name}\` — ${c.help}`);
    expect(BUILTIN.map(([n]) => n)).toEqual(SLASH_COMMANDS.map((c) => c.name));
    expect(BUILTIN.map(([n]) => n)).toContain('/exit');
  });

  it('gives every command a unique name and alias', () => {
    const words = SLASH_COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
    expect(new Set(words).size).toBe(words.length);
    expect(findCommand('/?')?.name).toBe('/help');
    expect(findCommand('/quit')?.name).toBe('/exit');
    expect(findCommand('/hooks')?.name).toBe('/permissions');
    expect(findCommand('/memories')?.name).toBe('/memory');
    expect(findCommand('/sessions')?.run).toBe(findCommand('/resume')?.run);
  });

  it('answers an unknown command as before', async () => {
    const host = fakeHost();
    await runSlash('/nope extra', host);
    expect(host.notice).toHaveBeenCalledWith('Unknown command /nope — try /help', 'warn');
    expect(host.md).not.toHaveBeenCalled();
  });

  it('matches built-in names as typed: /HELP is unknown', async () => {
    const host = fakeHost();
    await runSlash('/HELP', host);
    expect(host.notice).toHaveBeenCalledWith('Unknown command /HELP — try /help', 'warn');
  });

  it('holds back commands that change things under a running turn', async () => {
    const waiting = SLASH_COMMANDS.filter((c) => c.waitsForIdle).map((c) => c.name);
    expect(waiting.sort()).toEqual(
      [
        '/retry',
        '/rewind',
        '/undo',
        '/clear',
        '/resume',
        '/sessions',
        '/compact',
        '/model',
        '/heavy',
        '/export',
        '/code',
        '/chat',
      ].sort(),
    );
    const host = fakeHost({ busy: true });
    await runSlash('/clear', host);
    expect(host.notice).toHaveBeenCalledWith(
      '/clear has to wait until quail is done — press esc to interrupt first',
      'warn',
    );
    expect(host.reset).not.toHaveBeenCalled();
  });

  it('runs a built-in against the session and host it is given', async () => {
    const host = fakeHost();
    await runSlash('/think', host);
    expect(host.s.think).toBe(true);
    expect(host.notice).toHaveBeenCalledWith('Thinking on', 'ok');
    await runSlash('/exit', host);
    expect(host.requestExit).toHaveBeenCalled();
  });
});

describe('custom commands', () => {
  it('runs a project command as a turn and lists it in help', async () => {
    const host = fakeHost();
    mkdirSync(join(host.s.cwd, '.quail', 'commands'), { recursive: true });
    writeFileSync(join(host.s.cwd, '.quail', 'commands', 'greet.md'), 'Say hello to $ARGUMENTS');
    await runSlash('/greet Ada', host);
    expect(host.runTurn).toHaveBeenCalledWith(
      'Say hello to Ada',
      expect.objectContaining({ display: '/greet Ada', typed: '/greet Ada' }),
    );
  });

  it('queues a custom command while busy', async () => {
    const host = fakeHost({ busy: true });
    mkdirSync(join(host.s.cwd, '.quail', 'commands'), { recursive: true });
    writeFileSync(join(host.s.cwd, '.quail', 'commands', 'greet.md'), 'Say hello');
    await runSlash('/greet', host);
    expect(host.enqueue).toHaveBeenCalledWith(expect.objectContaining({ text: 'Say hello' }));
    expect(host.runTurn).not.toHaveBeenCalled();
  });

  it('cannot shadow a built-in name, but can take an alias', async () => {
    const host = fakeHost();
    mkdirSync(join(host.s.cwd, '.quail', 'commands'), { recursive: true });
    writeFileSync(join(host.s.cwd, '.quail', 'commands', 'help.md'), 'custom help');
    writeFileSync(join(host.s.cwd, '.quail', 'commands', 'quit.md'), 'custom quit');
    await runSlash('/help', host);
    expect(host.md).toHaveBeenCalled();
    await runSlash('/quit', host);
    expect(host.runTurn).toHaveBeenCalledWith('custom quit', expect.anything());
    expect(host.requestExit).not.toHaveBeenCalled();
  });

  it('adds custom commands to the help list after the built-ins, without duplicates', () => {
    const list = helpList([
      { name: '/help', description: 'mine', body: 'x', source: 'user' },
      { name: '/greet', description: 'say hi', body: 'x', source: 'project' },
    ]);
    expect(list.slice(0, BUILTIN.length)).toEqual(BUILTIN);
    expect(list.slice(BUILTIN.length)).toEqual([['/greet', 'say hi (project)']]);
  });
});

describe('/code and /chat', () => {
  it('are built-in commands that /help lists and that wait for idle', () => {
    for (const name of ['/code', '/chat']) {
      expect(findCommand(name)?.waitsForIdle).toBe(true);
      expect(BUILTIN.map(([n]) => n)).toContain(name);
    }
  });

  it('say so and do nothing when already in that mode', async () => {
    const host = fakeHost({}, { mode: 'code' });
    await runSlash('/code', host);
    expect(host.switchSession).not.toHaveBeenCalled();
    expect(host.notice).toHaveBeenCalledWith(expect.stringContaining('Already in code mode'), 'info');
  });
});

describe('/export', () => {
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ];

  it('writes ~/name under HOME, as the shell would', async () => {
    const home = mkdtempSync(join(tmpdir(), 'quail-export-home-'));
    vi.stubEnv('HOME', home);
    const host = fakeHost({}, { messages } as never);
    await runSlash('/export ~/notes.md', host);
    expect(readFileSync(join(home, 'notes.md'), 'utf8')).toContain('hello');
    expect(host.notice).toHaveBeenCalledWith(expect.stringMatching(/^Saved /), 'ok');
    vi.unstubAllEnvs();
  });

  it('writes a relative name in the session folder', async () => {
    const host = fakeHost({}, { messages } as never);
    await runSlash('/export notes.md', host);
    expect(readFileSync(join(host.s.cwd, 'notes.md'), 'utf8')).toContain('hello');
  });
});

describe('/rewind to a turn that a compaction summarised away', () => {
  /** A session whose checkpoint's position maps (through indexAt) to `index`, or to nothing once it was summarised. */
  function rewindHost(index: number | undefined) {
    const cp = { sha: 'abc123', label: 'first question', messageCount: 0, time: Date.now() };
    const restore = vi.fn(async () => ['a.txt\tmodified']);
    const truncate = vi.fn();
    const checkpoints = { list: [cp], planRestore: vi.fn(async () => ({ conflicts: [], changed: [] })), restore };
    const indexAt = vi.fn(() => index);
    const host = fakeHost({}, { checkpoints, indexAt, truncate, save: vi.fn(), messages: [] } as never);
    return { host, cp, restore, truncate };
  }

  it('restores the files but leaves the conversation as it is', async () => {
    const { host, cp, restore, truncate } = rewindHost(undefined);
    await runSlash('/rewind', host);
    await vi.mocked(host.setPicker).mock.calls[0][0]!.onSelect(cp.sha);
    await vi.waitFor(() => expect(host.notice).toHaveBeenCalled());
    expect(restore).toHaveBeenCalledOnce();
    expect(truncate).not.toHaveBeenCalled();
    expect(vi.mocked(host.notice).mock.calls[0][0]).toContain(
      'the conversation from before that turn was already summarised, so it was left as it is',
    );
  });

  it('trims the conversation to the turn’s position when the turn is still there', async () => {
    const { host, cp, truncate } = rewindHost(1);
    await runSlash('/rewind', host);
    await vi.mocked(host.setPicker).mock.calls[0][0]!.onSelect(cp.sha);
    await vi.waitFor(() => expect(host.notice).toHaveBeenCalled());
    expect(truncate).toHaveBeenCalledWith(1);
  });
});
