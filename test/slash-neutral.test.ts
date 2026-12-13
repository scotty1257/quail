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
    expect(host.save).toHaveBeenCalledWith('notes.md', expect.stringContaining('## You\n\nhi'), 'text/markdown');
  });

  describe('/export html and /copy html', () => {
    const session = {
      messages: [
        { role: 'user', content: 'first <b>question</b>' },
        { role: 'assistant', content: 'an earlier answer' },
        { role: 'user', content: 'again' },
        { role: 'assistant', content: 'the **last** answer <script>alert(1)</script>' },
      ],
      title: 'Chat',
    } as never;
    const saved = (host: CommandHost) => vi.mocked(host.save).mock.calls[0];

    it('/export html saves a self-contained page, named .html and typed text/html', async () => {
      const { host } = recordingHost(session);
      await runCommand(host, '/export html');
      const [name, text, mime] = saved(host);
      expect(name).toMatch(/^quail-[\d-]+\.html$/);
      expect(mime).toBe('text/html');
      expect(text).toMatch(/^<!doctype html>/);
      expect(text).toContain('<title>Chat</title>');
      expect(text).toContain('first &lt;b&gt;question&lt;/b&gt;');
      expect(text).toContain('<strong>last</strong>');
      expect(text).not.toContain('<script');
    });

    it('/export html <path> keeps the path, adding .html when it has no HTML extension', async () => {
      const { host } = recordingHost(session);
      await runCommand(host, '/export html out/my notes.html');
      expect(saved(host)[0]).toBe('out/my notes.html');
      vi.mocked(host.save).mockClear();
      await runCommand(host, '/export html notes');
      expect(saved(host)[0]).toBe('notes.html');
      expect(saved(host)[2]).toBe('text/html');
    });

    it('/export html <folder>/ puts a named file in the folder, not a hidden .html', async () => {
      const { host } = recordingHost(session);
      await runCommand(host, '/export html out/');
      expect(saved(host)[0]).toMatch(/^out\/quail-[\d-]+\.html$/);
      vi.mocked(host.save).mockClear();
      await runCommand(host, '/export out/');
      expect(saved(host)[0]).toMatch(/^out\/quail-[\d-]+\.md$/);
    });

    it('/export <path>.html writes HTML, because that is what the name asks for', async () => {
      const { host } = recordingHost(session);
      await runCommand(host, '/export notes.html');
      expect(saved(host)).toEqual(['notes.html', expect.stringMatching(/^<!doctype html>/), 'text/html']);
    });

    it('/export with no format still names a Markdown file', async () => {
      const { host } = recordingHost(session);
      await runCommand(host, '/export');
      expect(saved(host)).toEqual([
        expect.stringMatching(/^quail-[\d-]+\.md$/),
        expect.stringMatching(/^# Chat\n/),
        'text/markdown',
      ]);
      vi.mocked(host.save).mockClear();
      await runCommand(host, '/export markdown notes.md');
      expect(saved(host)).toEqual(['notes.md', expect.stringMatching(/^# Chat\n/), 'text/markdown']);
    });

    it('/copy html copies the last answer as a page, and nothing before it', async () => {
      const { host, calls } = recordingHost(session);
      await runCommand(host, '/copy html');
      const text = vi.mocked(host.copy).mock.calls[0][0];
      expect(text).toMatch(/^<!doctype html>/);
      expect(text).toContain('the <strong>last</strong> answer &lt;script&gt;alert(1)&lt;/script&gt;');
      expect(text).not.toContain('an earlier answer');
      expect(text).not.toContain('question');
      expect(calls.notices.at(-1)).toEqual([expect.stringMatching(/^Copied answer as HTML \(/), 'ok']);
    });

    it('/copy html says so when there is no answer yet', async () => {
      const { host, calls } = recordingHost({ messages: [{ role: 'user', content: 'hi' }] } as never);
      await runCommand(host, '/copy html');
      expect(host.copy).not.toHaveBeenCalled();
      expect(calls.notices.at(-1)).toEqual(['Nothing to copy yet', 'info']);
    });
  });
});
