import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import { openFileHistory } from '../src/agent/filehistory';
import type { Session } from '../src/agent/session';
import { DEFAULTS } from '../src/config';
import * as modellist from '../src/interaction/modellist';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { INTERRUPTED_NOTE } from '../src/interaction/strip';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import * as store from '../src/store/db';
import { undoLast, writeFileTool } from '../src/tools/edit';
import { FakeOpenAI } from './fake-openai';
import { stubHome, tempDir, toolCtx } from './helpers';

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
    conversation: Conversation.load(),
    config: structuredClone(DEFAULTS),
    model: 'small',
    catchUp: () => undefined,
    secretHeldBack: async () => undefined,
    egress: {},
    rename(this: Session, title: string) {
      this.title = title;
    },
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
    clearConversation: vi.fn(),
    resetTranscript: vi.fn(async () => {}),
    refresh: vi.fn(),
    submit: vi.fn(async () => {}),
    setAuto: vi.fn(),
    setPlanMode: vi.fn(),
    copy: vi.fn((_text, done) => void calls.notices.push([done, 'ok'])),
    save: vi.fn(),
    diff: vi.fn(),
    working: vi.fn(async (_phase, run) => run(new AbortController().signal)),
    leave: vi.fn(async () => {}),
    ...over,
  };
  return { host, s, calls };
}

describe('commands without the terminal UI', () => {
  it('/permissions says first that the project’s rules are off when its settings can’t be read', async () => {
    const unreadable = "quail can't read /p/.quail/settings.toml, so this project's deny and ask rules don't apply";
    const settings = { rules: { allow: [], ask: [], deny: ['read_file(a)'] }, hooks: [], checks: {}, unreadable };
    const { host, calls } = recordingHost({ settings } as unknown as Partial<Session>);
    expect(await runCommand(host, '/permissions')).toBe('ran');
    const lines = calls.said[0].split('\n').filter(Boolean);
    expect(lines[1]).toBe(`▲ ${unreadable}`);
    expect(lines).toContain('- deny: `read_file(a)`');
  });

  it('/permissions says first which rules have a mistake, yours before the project’s', async () => {
    const config = structuredClone(DEFAULTS);
    config.configIssues = [
      { path: 'ui.mosue', message: 'unknown setting' },
      { path: 'permissions.deny', message: "should be a list (line 2), so it doesn't apply.", rule: true },
    ];
    const settings = { rules: { allow: [], ask: [], deny: [] }, hooks: [], checks: {}, mistakes: 'In /p, x.' };
    const cliRules = { allow: ['fake rule'] };
    const { host, calls } = recordingHost({ settings, config, cliRules } as unknown as Partial<Session>);
    expect(await runCommand(host, '/permissions')).toBe('ran');
    expect(calls.said[0].split('\n').filter((l) => l.startsWith('▲'))).toEqual([
      expect.stringMatching(/^▲ In \S*config\.toml, permissions\.deny should be a list \(line 2\).* restart quail\.$/),
      '▲ In /p, x.',
      expect.stringMatching(/^▲ --allow has a rule quail can't use/),
    ]);
  });

  it('/context opens the front end’s own view when it has one, and prints the report when it has none', async () => {
    const contextSnapshot = () => ({
      system: 'You are quail.',
      tools: [],
      messages: [],
      model: 'small',
      budget: 10_000,
      lastPromptTokens: 0,
    });
    const headless = recordingHost({ contextSnapshot } as unknown as Partial<Session>);
    expect(await runCommand(headless.host, '/context')).toBe('ran');
    expect(headless.calls.said[0]).toContain('usable tokens');
    const showContext = vi.fn();
    const panel = recordingHost({}, { showContext });
    expect(await runCommand(panel.host, '/context')).toBe('ran');
    expect(showContext).toHaveBeenCalledTimes(1);
    expect(panel.calls.said).toEqual([]);
  });

  it('/diff opens the front end’s own view of the changes when it has one; with a scope it still prints the patch', async () => {
    const showChanges = vi.fn();
    const session = { cwd: '/w', history: { checkpoints: async () => [] } } as unknown as Partial<Session>;
    const pane = recordingHost(session, { showChanges });
    expect(await runCommand(pane.host, '/diff')).toBe('ran');
    expect(showChanges).toHaveBeenCalledTimes(1);
    expect(pane.calls.notices).toEqual([]);
    expect(await runCommand(pane.host, '/diff turn')).toBe('ran');
    expect(showChanges).toHaveBeenCalledTimes(1);
    expect(pane.calls.notices).toHaveLength(1);
    const headless = recordingHost(session);
    expect(await runCommand(headless.host, '/diff')).toBe('ran');
    expect(headless.calls.notices).toHaveLength(1);
  });

  it('runs /help against a recording host', async () => {
    const { host, calls } = recordingHost();
    expect(await runCommand(host, '/help')).toBe('ran');
    expect(calls.said).toHaveLength(1);
    expect(calls.said[0]).toContain('- `/help` — show commands');
    expect(calls.said[0]).toContain('`esc esc` clear the input');
  });

  it('/rename keeps joined emoji and Persian spelling, takes out what turns the text round, and refuses a blank name', async () => {
    const { host, s, calls } = recordingHost({ title: 'Old' });
    expect(await runCommand(host, '/rename 👩\u200D💻 setup')).toBe('ran');
    expect(s.title).toBe('👩\u200D💻 setup');
    await runCommand(host, '/rename می\u200Cخواهم');
    expect(s.title).toBe('می\u200Cخواهم');
    await runCommand(host, '/rename Plan\u202Egnp.txt\u200Bx');
    expect(s.title).toBe('Plan gnp.txt x');
    await runCommand(host, '/rename \u200B\u202E');
    expect(s.title).toBe('Plan gnp.txt x');
    expect(calls.notices.at(-1)).toEqual([
      'Give the conversation a name with at least one visible character.',
      'error',
    ]);
  });

  it('/help lists the shortcuts the front end says it has', async () => {
    const { host, calls } = recordingHost({}, { shortcuts: ['- `f1` help'] });
    await runCommand(host, '/help');
    expect(calls.said[0]).toMatch(/\n\n\*\*Shortcuts\*\*\n- `f1` help$/);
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
    const restore = vi.fn(async () => ({
      changed: [],
      untouched: { nested: [], former: [], lost: [], leftOut: [], older: [], tooBig: [] },
    }));
    const history = {
      checkpointing: true,
      checkpoints: async () => [cp],
      planRestore: vi.fn(async () => ({ conflicts: ['a.txt'] })),
      conflicts: vi.fn(async () => [conflict]),
      restore,
    };
    const { host } = recordingHost({ history, save: vi.fn() } as never, {
      pick: vi.fn(async () => 'abc'),
      confirm: vi.fn(async () => 'cancel'),
    });
    await runCommand(host, '/rewind');
    expect(host.pick).toHaveBeenCalledWith(expect.objectContaining({ title: 'Rewind to before…' }));
    const asked = vi.mocked(host.confirm).mock.calls[0][0];
    expect(asked.title).toMatch(/would overwrite 1 file that may hold changes of yours$/);
    expect(asked.patch).toContain('-mine');
    expect(asked.choices.map((c) => c.value)).toEqual(['cancel', 'skip', 'overwrite']);
    expect(restore).not.toHaveBeenCalled();
  });

  it('/model <id> tells the status line, and says a hosted model sends messages to its provider', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const { host, s, calls } = recordingHost({ mode: 'chat', model: 'small' } as never, {
      offeredModels: async () => ({ ids: ['openrouter/qwen/qwen3-coder'] }),
    });
    await runCommand(host, '/model openrouter/qwen/qwen3-coder');
    expect(s.model).toBe('openrouter/qwen/qwen3-coder');
    expect(host.refresh).toHaveBeenCalledTimes(1);
    expect(calls.notices.at(-1)).toEqual([
      'Model → openrouter/qwen/qwen3-coder (hosted: your messages go to the provider) · /model save keeps it for chat mode',
      'ok',
    ]);
  });

  it('/model <id> says that a model of Ollama’s cloud sends messages there', async () => {
    const { host, calls } = recordingHost({ mode: 'chat', model: 'small' } as never, {
      offeredModels: async () => ({ ids: ['gpt-oss:120b-cloud'] }),
    });
    await runCommand(host, '/model gpt-oss:120b-cloud');
    expect(calls.notices.at(-1)?.[0]).toContain("(hosted: your messages go to Ollama's cloud)");
  });

  it('/model <id> for a model on this machine names no provider', async () => {
    const { host, calls } = recordingHost({ mode: 'code', model: 'small' } as never, {
      offeredModels: async () => ({ ids: ['qwen3.5:4b'] }),
    });
    await runCommand(host, '/model qwen3.5:4b');
    expect(host.refresh).toHaveBeenCalledTimes(1);
    expect(calls.notices.at(-1)).toEqual(['Model → qwen3.5:4b · /model save keeps it for code mode', 'ok']);
  });

  it('/model <id> for a provider with no key warns about the key before anything else', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', '');
    const { host, calls } = recordingHost({ mode: 'chat', model: 'small' } as never);
    await runCommand(host, '/model openrouter/qwen/qwen3-coder');
    expect(host.refresh).toHaveBeenCalledTimes(1);
    expect(calls.notices.at(-1)).toEqual([
      "Model → openrouter/qwen/qwen3-coder, but openrouter isn't connected yet — /connect openrouter to add your key",
      'warn',
    ]);
  });

  it('/heavy tells the status line the model changed, on and off', async () => {
    const config = structuredClone(DEFAULTS);
    config.host = 'http://127.0.0.1:1';
    config.models = { ...config.models, code: 'small', heavy: 'big' };
    const { host, s } = recordingHost({ mode: 'code', config, model: 'small' } as never);
    await runCommand(host, '/heavy on');
    expect(s.model).toBe(config.models.heavy);
    expect(host.refresh).toHaveBeenCalledTimes(1);
    await runCommand(host, '/heavy off');
    expect(s.model).toBe(config.models.code);
    expect(host.refresh).toHaveBeenCalledTimes(2);
  });

  describe('/heavy says where the messages go, in the words of /model', () => {
    /** The notice of `line` in a conversation on `model`, with `heavy` as the heavy model and `code` as code mode's. */
    async function noticeOf(line: string, o: { heavy: string; code?: string; model?: string; ollama?: string }) {
      const config = structuredClone(DEFAULTS);
      config.host = o.ollama ?? 'http://127.0.0.1:1';
      config.aliases = { planner: 'openrouter/qwen/qwen3-coder' };
      config.models = { ...config.models, code: o.code ?? 'small', heavy: o.heavy };
      config.providers = {
        ...config.providers,
        mine: { kind: 'llama-server', baseUrl: 'http://127.0.0.1:1/v1' },
        far: { kind: 'llama-server', baseUrl: 'http://gpu-box.test:8080/v1' },
      };
      setProviders(config.providers);
      const session = { mode: 'code', config, model: o.model ?? 'small' } as never;
      const { host, calls } = recordingHost(session, { offeredModels: async () => ({ ids: [o.heavy] }) });
      await runCommand(host, line);
      return calls.notices.at(-1);
    }
    beforeEach(() => vi.stubEnv('OPENROUTER_API_KEY', 'sk-test'));
    afterEach(() => {
      vi.stubEnv('OPENROUTER_API_KEY', '');
      setProviders(DEFAULT_PROVIDERS);
    });

    it.each([
      ['openrouter/qwen/qwen3-coder', 'the provider'],
      ['far/seer', 'the provider'],
      ['gpt-oss:120b-cloud', "Ollama's cloud"],
    ])('for %s, and nothing about loading', async (heavy, to) => {
      const said = `Model → ${heavy} (hosted: your messages go to ${to})`;
      expect(await noticeOf('/heavy on', { heavy })).toEqual([said, 'ok']);
      expect((await noticeOf(`/model ${heavy}`, { heavy }))?.[0]).toContain(said);
    });

    it('for a name that a profile routes to a hosted model', async () => {
      const said = 'Model → planner (hosted: your messages go to the provider)';
      expect(await noticeOf('/heavy on', { heavy: 'planner' })).toEqual([said, 'ok']);
      expect((await noticeOf('/model planner', { heavy: 'planner' }))?.[0]).toContain(said);
    });

    it('for an Ollama on another computer', async () => {
      vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 })); // nothing leaves this Mac
      const ollama = 'http://studio.test:11434';
      const said = `Model → big (hosted: your messages go to Ollama at ${ollama})`;
      expect(await noticeOf('/heavy on', { heavy: 'big', ollama })).toEqual([said, 'ok']);
      expect((await noticeOf('/model big', { heavy: 'big', ollama }))?.[0]).toContain(said);
      expect((await noticeOf('/heavy on', { heavy: 'mine/seer', ollama }))?.[0]).not.toContain('hosted');
      vi.unstubAllGlobals();
    });

    it('also when /heavy off goes back to a hosted model', async () => {
      const code = 'openrouter/qwen/qwen3-coder';
      const said = `Model → ${code} (hosted: your messages go to the provider)`;
      expect(await noticeOf('/heavy off', { heavy: 'big', code, model: 'big' })).toEqual([said, 'ok']);
    });

    it('a provider with no key is named first', async () => {
      vi.stubEnv('OPENROUTER_API_KEY', '');
      expect(await noticeOf('/heavy on', { heavy: 'openrouter/qwen/qwen3-coder' })).toEqual([
        "Model → openrouter/qwen/qwen3-coder, but openrouter isn't connected yet — /connect openrouter to add your key",
        'warn',
      ]);
    });

    it.each(['big', 'mine/seer'])('%s, on this machine, is loaded and goes nowhere', async (heavy) => {
      const said = `Model → ${heavy} (heavy — first reply loads it, may take a moment)`;
      expect(await noticeOf('/heavy on', { heavy })).toEqual([said, 'ok']);
      expect((await noticeOf(`/model ${heavy}`, { heavy }))?.[0]).not.toContain('hosted');
    });
  });

  it('/heavy off says why nothing changes when the mode’s own model is the heavy one', async () => {
    const config = structuredClone(DEFAULTS);
    config.host = 'http://127.0.0.1:1';
    config.models = { ...config.models, code: 'big', heavy: 'big' };
    const { host, s, calls } = recordingHost({ mode: 'code', config, model: 'big' } as never);
    for (const line of ['/heavy off', '/heavy']) await runCommand(host, line);
    const same =
      'big is both the heavy model and code mode’s own, so there is nothing to switch to. /model picks another.';
    expect(calls.notices).toEqual([
      [same, 'info'],
      [same, 'info'],
    ]);
    expect(s.model).toBe('big');
    expect(host.refresh).not.toHaveBeenCalled();
  });

  it.each([
    ['/copy nope', 'Usage: /copy [code|<n>|list|html]'],
    ['/diff nope', 'Usage: /diff [turn|git]'],
    ['/jobs foo', 'Usage: /jobs [<n>|kill <n>]'],
    ['/jobs kill', 'Usage: /jobs [<n>|kill <n>]'],
    ['/jobs kill 900', 'No job #900 is running. /jobs lists them.'],
    ['/jobs kill #900', 'No job #900 is running. /jobs lists them.'],
  ])('%s says what it takes, and does nothing', async (line, usage) => {
    const messages = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ];
    const conversation = Conversation.load({ messages });
    const { host, calls } = recordingHost({ conversation } as never, { showChanges: vi.fn() });
    await runCommand(host, line);
    expect(calls).toEqual({ said: [], notices: [[usage, 'warn']] });
    expect(host.copy).not.toHaveBeenCalled();
    expect(host.showChanges).not.toHaveBeenCalled();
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
      expect(calls.notices.at(-1)?.[0]).toBe('Model → local/b · /model save keeps it for code mode');
      expect(host.refresh).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
      setProviders(DEFAULT_PROVIDERS);
    }
  });

  it('/sessions <words> finds a conversation whichever way its letters were stored, and lets a turn stream on', async () => {
    const [stored, typed] = ['NFD', 'NFC'].map((form) => 'café'.normalize(form));
    store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-slash-db-')), 'quail.db'));
    for (const id of ['one', 'two', 'three'])
      store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd: '/x' }, [
        { role: 'user', content: id === 'three' ? 'hello' : `a table at the ${stored}` },
      ]);
    // The test's clock: every query takes a second, so the search has to make way after it.
    let clock = 0;
    const timed = vi.spyOn(performance, 'now').mockImplementation(() => {
      clock += 1000;
      return clock;
    });
    let words = 0;
    setImmediate(() => words++);
    const { host } = recordingHost();
    try {
      await runCommand(host, `/sessions ${typed}`);
      const asked = vi.mocked(host.pick).mock.calls[0][0];
      expect(asked.items.map((i) => [i.value, i.detail]).sort()).toEqual([
        ['one', `a table at the ${stored}`],
        ['two', `a table at the ${stored}`],
      ]);
      expect(words).toBeGreaterThan(0);
    } finally {
      timed.mockRestore();
      store.closeDb();
    }
  });

  describe('when something else starts before the owner is asked, or while they choose', () => {
    let busy = false;
    const start = () => {
      busy = true;
    };
    const again = (line: string) => [
      [
        `quail started working before ${line} could finish, so nothing was changed. Run ${line} again when quail is done.`,
        'warn',
      ],
    ];
    /** quail made first.txt, then changed a.txt, which the owner has saved since: /undo has to ask about that one. */
    async function editedThenChanged() {
      stubHome(tempDir('home'));
      while (await undoLast('')); // the undo stack is shared by every test in the file
      const proj = tempDir('proj');
      const file = join(proj, 'a.txt');
      writeFileSync(file, 'two\n');
      const write = (path: string, content: string) =>
        writeFileTool.run({ path, content } as never, toolCtx(proj) as never);
      await write('first.txt', 'by quail\n');
      await write('a.txt', 'three\n');
      writeFileSync(file, 'mine\n');
      return { proj, file };
    }
    beforeEach(() => {
      busy = false;
      store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-slash-db-')), 'quail.db'));
      store.saveSession({ id: 'one', mode: 'chat', model: 'm', title: 'The kitchen', cwd: '/x' }, [
        { role: 'user', content: 'hello' },
      ]);
    });
    afterEach(() => {
      vi.restoreAllMocks();
      store.closeDb();
    });

    it('/sessions <words> opens no list over a turn that started while it searched', async () => {
      const search = store.searchSessions;
      vi.spyOn(store, 'searchSessions').mockImplementation(async (...asked) => {
        start();
        return search(...asked);
      });
      const { host, calls } = recordingHost({}, { busy: () => busy });
      expect(await runCommand(host, '/sessions  kitchen')).toBe('ran');
      expect(host.pick).not.toHaveBeenCalled();
      expect(calls.notices).toEqual(again('/sessions'));
    });

    it('/sessions opens no conversation over a turn that started while its list was open', async () => {
      const pick = vi.fn(async () => {
        start();
        return 'one';
      });
      const { host, calls } = recordingHost({}, { busy: () => busy, pick });
      await runCommand(host, '/sessions kitchen');
      expect(pick).toHaveBeenCalledTimes(1);
      expect(host.replaceSession).not.toHaveBeenCalled();
      expect(calls.notices).toEqual(again('/sessions'));
    });

    it('/resume and /sessions open the same list while quail is idle, and what is picked', async () => {
      const lists = [];
      for (const line of ['/resume', '/sessions', '/sessions kitchen']) {
        const { host, calls } = recordingHost({ mode: 'chat' }, { pick: vi.fn(async () => 'gone') });
        await runCommand(host, line);
        lists.push(vi.mocked(host.pick).mock.calls[0][0].items);
        expect(calls.notices).toEqual([['Session not found', 'error']]);
      }
      expect(lists[0].map((i) => i.value)).toEqual(['one']);
      expect(lists).toEqual([lists[0], lists[0], lists[0]]);
    });

    it('/resume lists the original of a second copy, and not the copy, which is the one here', async () => {
      store.saveSession({ id: 'copy', mode: 'chat', model: 'm', title: 'The kitchen (2)', cwd: '/x' }, [
        { role: 'user', content: 'hello' },
      ]);
      for (const line of ['/resume', '/sessions kitchen']) {
        const { host } = recordingHost({ id: 'one', savedId: 'copy', mode: 'chat' });
        await runCommand(host, line);
        expect(vi.mocked(host.pick).mock.calls[0][0].items.map((i) => i.value)).toEqual(['one']);
      }
    });

    it('/resume <id> looks for that conversation, also in a mode whose list would be empty', async () => {
      const { host, calls } = recordingHost({ mode: 'code' });
      await runCommand(host, '/resume');
      await runCommand(host, '/resume gone');
      expect(calls.notices).toEqual([
        ['No earlier sessions', 'info'],
        ['Session not found', 'error'],
      ]);
    });

    it('says nothing of it when the list is only closed', async () => {
      const pick = vi.fn(async () => {
        start();
        return undefined;
      });
      const { host, calls } = recordingHost({}, { busy: () => busy, pick });
      await runCommand(host, '/sessions kitchen');
      expect(calls.notices).toEqual([]);
    });

    it('/rewind offers no turns once another one runs', async () => {
      const checkpoints = async () => {
        start();
        return [{ sha: 'abc', label: 'first', time: 1, messageCount: 0 }];
      };
      const history = { checkpointing: true, checkpoints } as never;
      const { host, calls } = recordingHost({ history }, { busy: () => busy });
      await runCommand(host, '/rewind');
      expect(host.pick).not.toHaveBeenCalled();
      expect(calls.notices).toEqual(again('/rewind'));
    });

    it('/rewind asks nothing about changed files once a turn began while it compared them', async () => {
      const restore = vi.fn();
      const history = {
        checkpointing: true,
        checkpoints: async () => [{ sha: 'abc', label: 'first', time: 1, messageCount: 0 }],
        planRestore: async () => ({ conflicts: ['a.txt'] }),
        conflicts: async () => {
          start();
          const side = (text: string) => ({ kind: 'file', bytes: Buffer.from(text) });
          return [{ path: 'a.txt', now: side('mine'), restored: side('old') }];
        },
        restore,
      } as never;
      const { host, calls } = recordingHost({ history }, { busy: () => busy, pick: vi.fn(async () => 'abc') });
      await runCommand(host, '/rewind');
      expect(host.confirm).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
      expect(calls.notices).toEqual(again('/rewind'));
    });

    it.each(['before it asks', 'while it asks'])(
      '/undo keeps its change for the next one when a turn begins %s',
      async (when) => {
        const { proj, file } = await editedThenChanged();
        const history = openFileHistory({ cwd: proj, conversation: '', checkpoints: false });
        const undo = history.undo.bind(history);
        vi.spyOn(history, 'undo').mockImplementationOnce(async () => {
          const found = await undo();
          if (when === 'before it asks') start();
          return found;
        });
        const confirm = vi.fn(async () => {
          start();
          return 'overwrite';
        });
        const { host, calls } = recordingHost({ cwd: proj, history }, { busy: () => busy, confirm });
        await runCommand(host, '/undo');
        expect(confirm).toHaveBeenCalledTimes(when === 'before it asks' ? 0 : 1);
        expect(calls.notices).toEqual(again('/undo'));
        expect(readFileSync(file, 'utf8')).toBe('mine\n');

        // The next /undo asks about the same change; it does not go on to the one before it.
        busy = false;
        confirm.mockImplementation(async () => 'overwrite');
        await runCommand(host, '/undo');
        expect(readFileSync(file, 'utf8')).toBe('two\n');
        expect(readFileSync(join(proj, 'first.txt'), 'utf8')).toBe('by quail\n');
      },
    );

    it.each(['browser', 'list'])('/model connects no provider from its %s once a turn runs', async (kind) => {
      const choices = { models: [], local: [], warnings: [] };
      vi.spyOn(modellist, 'listModelChoices').mockResolvedValue(choices as never);
      const choose = () => {
        start();
        return '__connect:nvidia';
      };
      const over: Partial<CommandHost> =
        kind === 'browser' ? { browseModels: ({ select }) => select(choose()) } : { pick: vi.fn(async () => choose()) };
      const { host, calls } = recordingHost({}, { busy: () => busy, ...over });
      await runCommand(host, '/model');
      expect(host.open).not.toHaveBeenCalled();
      expect(calls.notices).toEqual(again('/model'));
    });

    it.each(['browser', 'list'])(
      '/model opens no %s once a turn runs, and changes no model under one',
      async (kind) => {
        const choices = {
          models: [{ id: 'other', label: 'other', lab: 'unknown', location: 'remote', cost: 'free' }],
          local: [],
          warnings: [],
        };
        const list = vi.spyOn(modellist, 'listModelChoices').mockImplementation(async () => {
          start();
          return choices as never;
        });
        const browseModels = kind === 'browser' ? vi.fn<NonNullable<CommandHost['browseModels']>>() : undefined;
        const { host, s, calls } = recordingHost({}, { busy: () => busy, ...(browseModels ? { browseModels } : {}) });
        await runCommand(host, '/model');
        expect(browseModels ?? host.pick).not.toHaveBeenCalled();
        expect(calls.notices).toEqual(again('/model'));

        busy = false;
        list.mockResolvedValue(choices as never);
        vi.mocked(host.pick).mockImplementation(async () => {
          start();
          return 'other';
        });
        browseModels?.mockImplementation(({ select }) => {
          start();
          select('other');
        });
        await runCommand(host, '/model');
        expect(browseModels ?? host.pick).toHaveBeenCalledTimes(1);
        expect(s.model).toBe('small');
        expect(calls.notices).toEqual([...again('/model'), ...again('/model')]);
      },
    );
  });

  it('/export saves through the host instead of writing a file itself', async () => {
    const { host } = recordingHost({
      conversation: Conversation.load({ messages: [{ role: 'user', content: 'hi' }] }),
      title: 'Chat',
    } as never);
    await runCommand(host, '/export notes.md');
    expect(host.save).toHaveBeenCalledWith('notes.md', expect.stringContaining('## You\n\nhi'), 'text/markdown');
  });

  describe('/export html and /copy html', () => {
    const session = {
      conversation: Conversation.load({
        messages: [
          { role: 'user', content: 'first <b>question</b>' },
          { role: 'assistant', content: 'an earlier answer' },
          { role: 'user', content: 'again' },
          { role: 'assistant', content: 'the **last** answer <script>alert(1)</script>' },
        ],
      }),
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

    it('/copy leaves out the note a stopped reply ends with, and passes over one that is only the note', async () => {
      const copied = async (...replies: string[]) => {
        const messages = replies.map((content) => ({ role: 'assistant', content }));
        const { host } = recordingHost({ conversation: Conversation.load({ messages }) } as never);
        await runCommand(host, '/copy');
        return vi.mocked(host.copy).mock.calls[0][0];
      };
      expect(await copied('Whole.', `Half.\n\n${INTERRUPTED_NOTE}`)).toBe('Half.');
      expect(await copied('Whole.', INTERRUPTED_NOTE)).toBe('Whole.');
    });

    it('/copy html says so when there is no answer yet', async () => {
      const { host, calls } = recordingHost({
        conversation: Conversation.load({ messages: [{ role: 'user', content: 'hi' }] }),
      } as never);
      await runCommand(host, '/copy html');
      expect(host.copy).not.toHaveBeenCalled();
      expect(calls.notices.at(-1)).toEqual(['Nothing to copy yet', 'info']);
    });
  });
});
