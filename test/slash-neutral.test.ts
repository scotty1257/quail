import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { DEFAULTS } from '../src/config';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/** A CommandHost that records what each command asks of the front end. */
function recordingHost(session: Partial<Session> = {}, over: Partial<CommandHost> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'quail-cmdhost-'));
  const s = {
    id: 'sess1',
    cwd,
    mode: 'code',
    think: false,
    auto: false,
    planMode: false,
    plan: [],
    messages: [],
    config: structuredClone(DEFAULTS),
    model: 'small',
    ...session,
  } as unknown as Session;
  const calls: { said: string[]; notices: [string, string | undefined][] } = { said: [], notices: [] };
  const host: CommandHost = {
    session: () => s,
    busy: () => false,
    commands: () => [['/help', 'show commands']],
    say: (md) => calls.said.push(md),
    notice: (text, tone) => calls.notices.push([text, tone]),
    pick: vi.fn(async () => undefined),
    confirm: vi.fn(async () => undefined),
    open: vi.fn(),
    replaceSession: vi.fn(),
    resetTranscript: vi.fn(async () => {}),
    refresh: vi.fn(),
    submit: vi.fn(async () => {}),
    setAuto: vi.fn(),
    setPlanMode: vi.fn(),
    copy: vi.fn(() => true),
    save: vi.fn(),
    diff: vi.fn(),
    working: vi.fn(async (_phase, run) => run()),
    leave: vi.fn(async () => {}),
    ...over,
  };
  return { host, s, calls };
}

describe('commands without the terminal UI', () => {
  it('runs /help against a recording host', async () => {
    const { host, calls } = recordingHost();
    expect(await runCommand(host, '/help')).toBe('ran');
    expect(calls.said).toHaveLength(1);
    expect(calls.said[0]).toContain('- `/help` — show commands');
  });

  it('says an unknown word is unknown, and leaves the notice to the caller', async () => {
    const { host, calls } = recordingHost();
    expect(await runCommand(host, '/frobnicate')).toBe('unknown');
    expect(calls.notices).toEqual([]);
  });

  it('a command that waits for idle returns busy while a turn runs', async () => {
    const { host } = recordingHost({}, { busy: () => true });
    expect(await runCommand(host, '/clear')).toBe('busy');
    expect(await runCommand(host, '/help')).toBe('ran');
  });

  it('/rewind asks through confirm before writing', async () => {
    const cp = { sha: 'abc', label: 'first turn', time: Date.now(), messageCount: 1 };
    const conflict = {
      path: 'a.txt',
      now: { kind: 'file', bytes: Buffer.from('mine\n') },
      restored: { kind: 'file', bytes: Buffer.from('theirs\n') },
    };
    const restore = vi.fn(async () => []);
    const checkpoints = {
      list: [cp],
      planRestore: vi.fn(async () => ({ conflicts: ['a.txt'] })),
      conflicts: vi.fn(async () => [conflict]),
      restore,
    };
    const { host } = recordingHost({ checkpoints, truncate: vi.fn(), save: vi.fn(), indexAt: () => 0 } as never, {
      pick: vi.fn(async () => 'abc'),
      confirm: vi.fn(async () => 'cancel'),
    });
    await runCommand(host, '/rewind');
    expect(host.pick).toHaveBeenCalledWith(expect.objectContaining({ title: 'Rewind to before…' }));
    const asked = vi.mocked(host.confirm).mock.calls[0][0];
    expect(asked.title).toMatch(/1 file changed outside quail/);
    expect(asked.patch).toContain('-mine');
    expect(asked.choices.map((c) => c.value)).toEqual(['cancel', 'skip', 'overwrite']);
    expect(restore).not.toHaveBeenCalled();
  });

  it('/model with no argument opens a pick and applies the choice', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'quail-models-'));
    for (const id of ['a', 'b']) {
      mkdirSync(join(folder, id));
      writeFileSync(join(folder, id, `${id.toUpperCase()}-Q4_K_M.gguf`), 'x');
    }
    const f = new FakeOpenAI('llama');
    f.routerModels = [
      { id: 'a', status: 'loaded' },
      { id: 'b', status: 'unloaded' },
    ];
    await f.start();
    try {
      const port = Number(new URL(f.base).port);
      const config = structuredClone(DEFAULTS);
      config.host = 'http://127.0.0.1:1';
      config.local = { ...config.local, port, models: folder, start: false };
      config.providers = { ...config.providers, local: localProvider(port) };
      setProviders(config.providers);
      const { host, s, calls } = recordingHost({ config, model: 'local/a' } as never, {
        pick: vi.fn(async () => 'local/b'),
      });
      await runCommand(host, '/model');
      const asked = vi.mocked(host.pick).mock.calls[0][0];
      expect(asked.items.slice(0, 2).map((i) => i.label)).toEqual(['local/a', 'local/b']);
      expect(asked.items[0].hint).toMatch(/\(current\)/);
      expect(s.model).toBe('local/b');
      expect(calls.notices.at(-1)?.[0]).toMatch(/^Model → local\/b/);
    } finally {
      f.close();
      setProviders(DEFAULT_PROVIDERS);
    }
  });

  it('/export saves through the host instead of writing a file itself', async () => {
    const { host } = recordingHost({ messages: [{ role: 'user', content: 'hi' }], title: 'Chat' } as never);
    await runCommand(host, '/export notes.md');
    expect(host.save).toHaveBeenCalledWith('notes.md', expect.stringContaining('hi'));
  });
});
