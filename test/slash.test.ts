import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { Session } from '../src/agent/session';
import { DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { commandsDir, configDir, configPath } from '../src/paths';
import type { ModelBrowser } from '../src/ui/modelbrowser';
import { pickerScreen } from '../src/ui/modelpicker';
import { BUILTIN, findCommand, helpList, runSlash, SLASH_COMMANDS, type SlashHost } from '../src/ui/slash';

import { FakeOpenAI } from './fake-openai';

const fakes: FakeOpenAI[] = [];

/** A host whose every action is a spy, around a bare session in an empty temp folder. */
function fakeHost(over: Partial<SlashHost> = {}, session: Partial<Session> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'quail-slash-'));
  const s = {
    cwd,
    think: false,
    mode: 'code',
    model: 'small',
    config: structuredClone(DEFAULTS),
    conversation: Conversation.load(),
    history: { noteExport: vi.fn() },
    catchUp: () => undefined,
    secretHeldBack: async () => undefined,
    egress: {},
    ...session,
  } as unknown as Session;
  const host: SlashHost = {
    s,
    current: () => s,
    busy: () => false,
    isWorking: () => false,
    commands: helpList([]),
    notice: vi.fn(),
    md: vi.fn(),
    push: vi.fn(),
    reset: vi.fn(),
    clear: vi.fn(),
    clearScreen: vi.fn(),
    replay: vi.fn(),
    setPicker: vi.fn(),
    setEditing: vi.fn(),
    prepareSend: vi.fn(async () => ({ send: vi.fn() })),
    openModelBrowser: vi.fn(),
    openContext: vi.fn(),
    openTune: vi.fn(),
    setConflict: vi.fn(),
    setConnect: vi.fn(),
    openSettings: vi.fn(),
    requestExit: vi.fn(async () => {}),
    showLastOutput: vi.fn(),
    toggleAuto: vi.fn(),
    setPlanMode: vi.fn(),
    rerender: vi.fn(),
    phase: 'waiting',
    setBusy: vi.fn(),
    setPhase: vi.fn(),
    abortRef: { current: null },
    drainQueue: vi.fn(),
    enqueue: vi.fn(),
    settle: vi.fn(() => true),
    runTurn: vi.fn(async () => {}),
    submitMessage: vi.fn(async () => {}),
    stdout: process.stdout,
    switchSession: vi.fn(),
    ...over,
  };
  return host;
}

describe('the slash-command registry', () => {
  it('/settings opens the settings page', async () => {
    const host = fakeHost();
    await runSlash('/settings', host);
    expect(host.openSettings).toHaveBeenCalledTimes(1);
  });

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
        '/edit',
        '/delete',
        '/fork',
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
        '/work',
        '/chat',
        '/view3d',
        '/mockup',
      ].sort(),
    );
    const host = fakeHost({ busy: () => true });
    await runSlash('/clear', host);
    expect(host.notice).toHaveBeenCalledWith(
      '/clear has to wait until quail is done — press esc to interrupt first',
      'warn',
    );
    expect(host.reset).not.toHaveBeenCalled();
  });

  it('/clear empties the transcript, banner and all, and clears the screen through Ink', async () => {
    const clearSpy = vi.spyOn(console, 'clear').mockImplementation(() => {});
    const host = fakeHost({}, { clear: vi.fn() } as Partial<Session>);
    await runSlash('/clear', host);
    expect(host.clearScreen).toHaveBeenCalledTimes(1);
    expect(host.clear).toHaveBeenCalledTimes(1);
    expect(host.reset).not.toHaveBeenCalled();
    // Clearing behind Ink's back left the spinning egg repainted over a blank screen.
    expect(clearSpy).not.toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it('runs a built-in against the session and host it is given', async () => {
    const host = fakeHost();
    await runSlash('/think', host);
    expect(host.s.think).toBe('high');
    expect(host.notice).toHaveBeenCalledWith('Thinking: on (saved for small)', 'ok');
    await runSlash('/exit', host);
    expect(host.requestExit).toHaveBeenCalled();
  });
});

describe('/compact', () => {
  it('stops when Esc aborts it, and says the conversation is unchanged', async () => {
    const compact = vi.fn(
      (signal: AbortSignal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('This operation was aborted'))),
        ),
    );
    const host = fakeHost({}, { compact } as unknown as Partial<Session>);
    const running = runSlash('/compact', host);
    await vi.waitFor(() => expect(compact).toHaveBeenCalled());
    expect(host.setBusy).toHaveBeenLastCalledWith(true);
    host.abortRef.current?.abort(); // what Esc does while quail is busy (src/ui/keys.ts)
    await running;
    expect(host.notice).toHaveBeenLastCalledWith('Stopped the summary, so the conversation is unchanged.', 'info');
    expect(host.setBusy).toHaveBeenLastCalledWith(false);
    expect(host.abortRef.current).toBeNull();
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
    const host = fakeHost({ busy: () => true });
    mkdirSync(join(host.s.cwd, '.quail', 'commands'), { recursive: true });
    writeFileSync(join(host.s.cwd, '.quail', 'commands', 'greet.md'), 'Say hello');
    await runSlash('/greet', host);
    expect(host.enqueue).toHaveBeenCalledWith(expect.objectContaining({ text: 'Say hello' }));
    expect(host.runTurn).not.toHaveBeenCalled();
  });

  it('cannot shadow a built-in name or an alias', async () => {
    const host = fakeHost();
    mkdirSync(join(host.s.cwd, '.quail', 'commands'), { recursive: true });
    writeFileSync(join(host.s.cwd, '.quail', 'commands', 'help.md'), 'custom help');
    writeFileSync(join(host.s.cwd, '.quail', 'commands', 'quit.md'), 'custom quit');
    await runSlash('/help', host);
    expect(host.md).toHaveBeenCalled();
    await runSlash('/quit', host);
    expect(host.requestExit).toHaveBeenCalled();
    expect(host.runTurn).not.toHaveBeenCalled();
  });

  it('a user-level quit.md leaves /quit alone too', async () => {
    const host = fakeHost();
    mkdirSync(commandsDir(), { recursive: true });
    const file = join(commandsDir(), 'quit.md');
    writeFileSync(file, 'custom quit');
    try {
      await runSlash('/quit', host);
      expect(host.requestExit).toHaveBeenCalled();
      expect(host.runTurn).not.toHaveBeenCalled();
    } finally {
      rmSync(file, { force: true });
    }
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

describe('on and off arguments', () => {
  const models = { code: 'ornith-1.5:9b', chat: 'ornith-1.5:9b', heavy: 'gpt-oss:20b' };

  it('/auto off with auto mode already off leaves it off and says so', async () => {
    const host = fakeHost({}, { auto: false } as never);
    await runSlash('/auto off', host);
    expect(host.toggleAuto).not.toHaveBeenCalled();
    expect(host.notice).toHaveBeenCalledWith('Auto mode is already off', 'info');
  });

  it('/auto on with auto mode already on leaves it on', async () => {
    const host = fakeHost({}, { auto: true } as never);
    await runSlash('/auto on', host);
    expect(host.toggleAuto).not.toHaveBeenCalled();
    expect(host.notice).toHaveBeenCalledWith('Auto mode is already on', 'info');
  });

  it('/auto off with auto mode on turns it off, and /auto on with it off turns it on', async () => {
    const on = fakeHost({}, { auto: true } as never);
    await runSlash('/auto off', on);
    expect(on.toggleAuto).toHaveBeenCalledOnce();
    const off = fakeHost({}, { auto: false } as never);
    await runSlash('/auto on', off);
    expect(off.toggleAuto).toHaveBeenCalledOnce();
  });

  it('a bare /auto still toggles', async () => {
    const host = fakeHost({}, { auto: false } as never);
    await runSlash('/auto', host);
    expect(host.toggleAuto).toHaveBeenCalledOnce();
  });

  it('/auto with any other word gets a usage notice and no change', async () => {
    const host = fakeHost({}, { auto: false } as never);
    await runSlash('/auto maybe', host);
    expect(host.toggleAuto).not.toHaveBeenCalled();
    expect(host.notice).toHaveBeenCalledWith('Usage: /auto [on|off]', 'warn');
  });

  it('/think off with thinking already off leaves it off', async () => {
    const host = fakeHost({}, { think: false } as never);
    await runSlash('/think off', host);
    expect(host.s.think).toBe(false);
    expect(host.notice).toHaveBeenCalledWith('Thinking is already off', 'info');
  });

  it('/think on and /think off set thinking, a bare /think toggles it', async () => {
    const host = fakeHost({}, { think: false } as never);
    await runSlash('/think on', host);
    expect(host.s.think).toBe('high');
    await runSlash('/think off', host);
    expect(host.s.think).toBe(false);
    await runSlash('/think', host);
    expect(host.s.think).toBe('high');
  });

  it('/heavy off on the mode’s own model leaves the model alone', async () => {
    const host = fakeHost({}, { mode: 'code', model: models.code, config: { models } } as never);
    await runSlash('/heavy off', host);
    expect(host.s.model).toBe(models.code);
    expect(host.notice).toHaveBeenCalledWith('Heavy model is already off', 'info');
  });

  it('/heavy on while on the heavy model leaves it there', async () => {
    const host = fakeHost({}, { mode: 'code', model: models.heavy, config: { models } } as never);
    await runSlash('/heavy on', host);
    expect(host.s.model).toBe(models.heavy);
    expect(host.notice).toHaveBeenCalledWith('Heavy model is already on', 'info');
  });

  it('/plan off with plan mode already off does nothing', async () => {
    const host = fakeHost({}, { mode: 'code', planMode: false } as never);
    await runSlash('/plan off', host);
    expect(host.setPlanMode).not.toHaveBeenCalled();
    expect(host.notice).toHaveBeenCalledWith('Plan mode is already off', 'info');
  });

  it('a bare /plan still toggles plan mode, and /plan on sets it', async () => {
    const host = fakeHost({}, { mode: 'code', planMode: false } as never);
    await runSlash('/plan', host);
    expect(host.setPlanMode).toHaveBeenLastCalledWith(true);
    await runSlash('/plan on', host);
    expect(host.setPlanMode).toHaveBeenCalledTimes(2);
    expect(host.setPlanMode).toHaveBeenLastCalledWith(true);
  });

  it('/plan with another word still gets its usage notice, and /plan clear keeps working', async () => {
    const host = fakeHost({}, { mode: 'code', planMode: false, plan: [{ step: 'a' }] } as never);
    await runSlash('/plan maybe', host);
    expect(host.setPlanMode).not.toHaveBeenCalled();
    expect(host.notice).toHaveBeenCalledWith('Usage: /plan [on|off|clear|show]', 'warn');
    await runSlash('/plan clear', host);
    expect(host.s.plan).toEqual([]);
  });
});

describe('/model save', () => {
  const models = { code: 'ornith-1.5:9b', chat: 'ornith-1.5:9b', heavy: 'gpt-oss:20b' };
  const configText = '[models]\ncode = "ornith-1.5:9b"\n';

  function writeConfig() {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(configPath(), configText);
  }

  it('refuses on the heavy model and leaves config.toml unchanged', async () => {
    writeConfig();
    const host = fakeHost({}, { mode: 'code', model: models.heavy, config: { models } } as never);
    await runSlash('/model save', host);
    expect(readFileSync(configPath(), 'utf8')).toBe(configText);
    expect(host.notice).toHaveBeenCalledWith(
      "You're on the heavy model; /heavy to switch back, then /model save",
      'warn',
    );
  });

  it('still saves the current model when it is not the heavy one', async () => {
    writeConfig();
    const host = fakeHost({}, { mode: 'code', model: 'qwen3:4b', config: { models } } as never);
    await runSlash('/model save', host);
    expect(readFileSync(configPath(), 'utf8')).toContain('qwen3:4b');
    expect(host.notice).toHaveBeenCalledWith(expect.stringMatching(/^Saved: code mode/), 'ok');
  });
});

describe('/model', () => {
  afterEach(() => {
    for (const f of fakes.splice(0)) f.close();
    setProviders(DEFAULT_PROVIDERS);
  });

  it('lists the installed local models first and Find last, without asking Hugging Face, and switches on enter', async () => {
    vi.stubEnv('HF_TOKEN', '');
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
    fakes.push(f);
    const port = Number(new URL(f.base).port);
    const config = structuredClone(DEFAULTS);
    config.host = 'http://127.0.0.1:1';
    config.local = { ...config.local, port, models: folder, start: false };
    config.providers = { ...config.providers, local: localProvider(port) };
    setProviders(config.providers);
    const opened: ModelBrowser[] = [];
    const host = fakeHost({ openModelBrowser: (b) => opened.push(b) }, {
      mode: 'code',
      model: 'local/a',
      config,
    } as never);
    await runSlash('/model', host);
    const browser = opened[0];
    const labels = browser.state.entries.map((e) => e.label);
    expect(labels.slice(0, 2)).toEqual(['local/a', 'local/b']);
    expect(labels.at(-1)).toBe('Find a model on Hugging Face…');
    // The current model isn't listed twice (once as the provider's).
    expect(labels.filter((l) => l === 'local/a')).toHaveLength(1);
    expect(browser.state.entries[0].hint).toBe('local · free · Q4_K_M · 1 MB · loaded · (current)');
    browser.onClose = vi.fn();
    browser.key({ input: '', down: true });
    browser.key({ input: '', enter: true });
    await vi.waitFor(() => expect(host.s.model).toBe('local/b'));
    expect(f.loads).toEqual(['b']);
    expect(browser.onClose).toHaveBeenCalled();
    expect(host.notice).toHaveBeenCalledWith(expect.stringMatching(/^Model → local\/b/), 'ok');
    // quail's own llama-server is on this Mac, not a hosted provider.
    expect(host.notice).not.toHaveBeenCalledWith(expect.stringContaining('hosted'), 'ok');
  });

  it('shows lab, local or remote and price on every row, and the filter narrows on them', async () => {
    for (const key of ['NVIDIA_API_KEY', 'NOUS_API_KEY', 'HF_TOKEN']) vi.stubEnv(key, '');
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    // The catalogue comes from quail's day-old cache, so nothing is asked of the network.
    const data = mkdtempSync(join(tmpdir(), 'quail-slash-data-'));
    vi.stubEnv('QUAIL_DATA_DIR', data);
    const priced = { contextLength: 200_000, tools: true, vision: false };
    writeFileSync(
      join(data, 'openrouter-models.json'),
      JSON.stringify([
        { id: 'anthropic/claude-sonnet-5', name: 'Claude', promptPrice: 3, completionPrice: 15, ...priced },
        { id: 'qwen/qwen3-coder:free', name: 'Qwen', promptPrice: 0, completionPrice: 0, ...priced },
      ]),
    );
    const folder = mkdtempSync(join(tmpdir(), 'quail-models-'));
    mkdirSync(join(folder, 'a'));
    writeFileSync(join(folder, 'a', 'Gemma-4-12B-Q4_K_M.gguf'), 'x');
    const config = structuredClone(DEFAULTS);
    config.host = 'http://127.0.0.1:1';
    config.local = { ...config.local, port: 1, models: folder, start: false };
    config.providers = { ...config.providers, local: localProvider(1) };
    setProviders(config.providers);
    const opened: ModelBrowser[] = [];
    const host = fakeHost({ openModelBrowser: (b) => opened.push(b) }, {
      mode: 'code',
      model: 'openrouter/anthropic/claude-sonnet-5',
      config,
    } as never);
    await runSlash('/model', host);
    const browser = opened[0];
    const hints = Object.fromEntries(browser.state.entries.map((e) => [e.label, e.hint]));
    expect(hints['local/a']).toBe('google · local · free · Q4_K_M · 1 MB');
    expect(hints['openrouter/anthropic/claude-sonnet-5']).toBe(
      'anthropic · remote · $3.00/$15.00 per M · 200k ctx · (current)',
    );
    expect(hints['openrouter/qwen/qwen3-coder:free']).toBe('qwen · remote · free · 200k ctx');
    const shown = (filter: string) => {
      for (const input of filter) browser.key({ input });
      const labels = pickerScreen(browser.state, { width: 200, visible: 20 }).lines.map((l) => l.text);
      browser.key({ input: '', escape: true });
      return labels.filter((l) => l.includes('/'));
    };
    expect(shown('remote')).toEqual([
      'openrouter/nousresearch/hermes-4-405b',
      'openrouter/anthropic/claude-sonnet-5',
      'openrouter/qwen/qwen3-coder:free',
    ]);
    expect(shown('local')).toEqual(['local/a']);
    expect(shown('free')).toEqual(['local/a', 'openrouter/qwen/qwen3-coder:free']);
    expect(shown('anthropic')).toEqual(['openrouter/anthropic/claude-sonnet-5']);
    expect(shown('google')).toEqual(['local/a']);
  });

  it('keeps the current local model in the list once, even when its folder is gone', async () => {
    const config = structuredClone(DEFAULTS);
    config.host = 'http://127.0.0.1:1';
    config.local = { ...config.local, port: 1, models: mkdtempSync(join(tmpdir(), 'quail-models-')), start: false };
    config.providers = { ...config.providers, local: localProvider(1) };
    setProviders(config.providers);
    const opened: ModelBrowser[] = [];
    const host = fakeHost({ openModelBrowser: (b) => opened.push(b) }, {
      mode: 'code',
      model: 'local/gone',
      config,
    } as never);
    await runSlash('/model', host);
    const rows = opened[0].state.entries.filter((e) => e.label === 'local/gone');
    expect(rows.map((e) => e.hint)).toEqual(['local · free · not in the models folder · (current)']);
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
    const host = fakeHost({}, { conversation: Conversation.load({ messages }) } as never);
    await runSlash('/export ~/notes.md', host);
    expect(readFileSync(join(home, 'notes.md'), 'utf8')).toContain('hello');
    expect(host.notice).toHaveBeenCalledWith(expect.stringMatching(/^Saved /), 'ok');
    vi.unstubAllEnvs();
  });

  it('writes a relative name in the session folder', async () => {
    const host = fakeHost({}, { conversation: Conversation.load({ messages }) } as never);
    await runSlash('/export notes.md', host);
    expect(readFileSync(join(host.s.cwd, 'notes.md'), 'utf8')).toContain('hello');
  });

  it('says in a sentence why a file could not be written', async () => {
    const host = fakeHost({}, { conversation: Conversation.load({ messages }) } as never);
    await runSlash('/export nodir/x.md', host);
    const folder = join(host.s.cwd, 'nodir');
    expect(host.notice).toHaveBeenCalledWith(
      `Couldn't save ${join(folder, 'x.md')}: there is no folder ${folder}.`,
      'error',
    );
  });

  it('/export html writes the page beside the session', async () => {
    const host = fakeHost({}, { conversation: Conversation.load({ messages }), title: 'Chat' } as never);
    await runSlash('/export html notes', host);
    const page = readFileSync(join(host.s.cwd, 'notes.html'), 'utf8');
    expect(page).toMatch(/^<!doctype html>/);
    expect(page).toContain('<p>hello</p>');
    expect(host.notice).toHaveBeenCalledWith(expect.stringMatching(/^Saved .*notes\.html$/), 'ok');
  });
});

describe('/rewind to a turn that a compaction summarised away', () => {
  /** A session whose checkpoint's position maps (through indexAt) to `index`, or to nothing once it was summarised. */
  function rewindHost(index: number | undefined, nested: string[] = []) {
    const cp = { sha: 'abc123', label: 'first question', messageCount: 0, time: Date.now() };
    const untouched = { nested, former: [], lost: [], leftOut: [], older: [], tooBig: [] };
    const restore = vi.fn(async () => ({ changed: ['M\ta.txt'], untouched }));
    const cutTo = vi.fn();
    const planRestore = vi.fn(async () => ({ conflicts: [], changed: [], untouched }));
    const history = { checkpointing: true, checkpoints: async () => [cp], planRestore, restore };
    const indexAt = vi.fn(() => index);
    // A conversation whose position lookup the test answers.
    const conversation = { view: { ...Conversation.load().view, indexAt } };
    const host = fakeHost({}, { history, conversation, cutTo, save: vi.fn() } as never);
    return { host, cp, restore, cutTo };
  }

  it('restores the files but leaves the conversation as it is', async () => {
    const { host, cp, restore, cutTo } = rewindHost(undefined);
    await runSlash('/rewind', host);
    await vi.mocked(host.setPicker).mock.calls[0][0]!.onSelect(cp.sha);
    await vi.waitFor(() => expect(host.notice).toHaveBeenCalled());
    expect(restore).toHaveBeenCalledOnce();
    expect(cutTo).not.toHaveBeenCalled();
    expect(vi.mocked(host.notice).mock.calls[0][0]).toContain(
      'the conversation from before that turn was already summarized, so it was left as it is',
    );
  });

  // A nested repository's files are not restored, and a plain "restored 1 file" would read as a clean rewind (#191).
  it('names the nested repositories it left alone', async () => {
    const { host, cp } = rewindHost(1, ['app']);
    await runSlash('/rewind', host);
    await vi.mocked(host.setPicker).mock.calls[0][0]!.onSelect(cp.sha);
    await vi.waitFor(() => expect(host.notice).toHaveBeenCalled());
    expect(vi.mocked(host.notice).mock.calls[0][0]).toBe(
      'Rewound to before “first question” — restored 1 file, left 1 folder as it is, conversation trimmed',
    );
    const said = vi
      .mocked(host.md)
      .mock.calls.map((c) => c[0])
      .join('\n');
    expect(said).toContain('/rewind left `app/` as it is: it is a git repository of its own.');
  });

  it('trims the conversation to the turn’s position when the turn is still there', async () => {
    const { host, cp, cutTo } = rewindHost(1);
    await runSlash('/rewind', host);
    await vi.mocked(host.setPicker).mock.calls[0][0]!.onSelect(cp.sha);
    await vi.waitFor(() => expect(host.notice).toHaveBeenCalled());
    expect(cutTo).toHaveBeenCalledWith(1, {});
  });
});
