import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { SESSION_COMMANDS } from '../src/cli/commands';
import { type Config, DEFAULTS, isProjectMode, loadConfig, MODES } from '../src/config';
import { validateConfig } from '../src/config/check';
import { CONFIG_FIELDS } from '../src/config/fields';
import { modeSchema } from '../src/engine/protocol/intents';
import { resumeSession, switchMode } from '../src/interaction/lifecycle';
import { createSession, toolsFor, workPrompt } from '../src/modes';
import { configPath } from '../src/paths';
import { trustProject } from '../src/settings';
import { chooseFrontEnd, continueMode, startMode } from '../src/startup';
import * as store from '../src/store/db';
import { killJobsIn, runCommandTool } from '../src/tools/shell';
import { bannerTip } from '../src/ui/items';
import { nextMode } from '../src/ui/keys';
import { findCommand, runSlash, type SlashHost } from '../src/ui/slash';
import { modeParts } from '../src/ui/statusbar';
import { shouldOfferTrust } from '../src/ui/trustpicker';
import { FakeOllama } from './fake-ollama';
import { toolCtx } from './helpers';

const fake = new FakeOllama();
beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-work-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
});
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  // A search key exported in the developer's shell must not change which web tools a mode gets.
  for (const key of ['OLLAMA_API_KEY', 'BRAVE_API_KEY', 'FIRECRAWL_API_KEY']) vi.stubEnv(key, '');
});
afterEach(() => vi.unstubAllEnvs());

const projectDir = () => realpathSync(mkdtempSync(join(tmpdir(), 'quail-work-proj-')));

function testConfig(patch: Partial<Config> = {}): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    checkpoints: false,
    web: { ...DEFAULTS.web, provider: 'none' },
    ...patch,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', work: 'small', fast: 'small', ...patch.models },
  };
}

const workSession = (cwd = projectDir(), patch: Partial<Config> = {}) =>
  createSession({ config: testConfig(patch), mode: 'work', cwd, skills: false });

const names = (tools: { name: string }[]) => tools.map((t) => t.name);

async function run(s: Session, text: string, approve: (req: unknown) => Promise<'yes' | 'no'> = async () => 'yes') {
  const events: AgentEvent[] = [];
  for await (const e of s.run(text, { signal: new AbortController().signal, approve: approve as never }))
    events.push(e);
  return events;
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

describe('work mode tools', () => {
  it('are the file, command and web tools, and nothing about code', () => {
    expect(names(toolsFor('work', testConfig()))).toEqual([
      'read_file',
      'list_dir',
      'grep',
      'edit_file',
      'write_file',
      'run_command',
      'jobs',
      'fetch_url',
      'calculate',
      'now',
      'ask_user',
    ]);
  });

  it('include web_search when a search provider is set up', () => {
    const config = testConfig({ web: { ...DEFAULTS.web, provider: 'duckduckgo' } });
    expect(names(toolsFor('work', config))).toContain('web_search');
  });

  it('are all declared directly: none sits behind tool_search', () => {
    expect(toolsFor('work', testConfig()).every((t) => t.tier !== 'extra')).toBe(true);
  });

  // run_command's description, its background result and the finished-job notices all point at the jobs tool.
  it('include jobs, so a background command names only tools the mode has', async () => {
    const tools = toolsFor('work', testConfig());
    const cwd = projectDir();
    try {
      const started = await runCommandTool.run({ command: 'sleep 30', background: true }, toolCtx(cwd) as never);
      const output = typeof started === 'string' ? started : started.output;
      const named = [...output.matchAll(/Read more with ([a-z_]+) action=/g)].map((m) => m[1]);
      expect(named).toEqual(['jobs']);
      for (const name of named) expect(names(tools)).toContain(name);
      expect(runCommandTool.description).toMatch(/the jobs tool/);
    } finally {
      killJobsIn(cwd);
    }
    // run_command itself waits 3 s before it leaves a command in the background.
  }, 15_000);

  it('leave out the plan tools, code navigation, API docs, subagents and the screen tool in a session', () => {
    const cwd = projectDir();
    mkdirSync(join(cwd, '.quail', 'agents'), { recursive: true });
    writeFileSync(join(cwd, '.quail', 'agents', 'helper.md'), '---\nname: helper\ndescription: helps\n---\nHelp.');
    trustProject(cwd);
    // The same folder gives code mode a subagent tool, so its absence below is work mode's doing.
    const code = createSession({ config: testConfig(), mode: 'code', cwd, skills: false });
    expect(names(code.tools)).toContain('task');
    const tools = names(workSession(cwd, { apiDocs: { paths: ['docs'], auto: true } }).tools);
    for (const name of ['plan', 'exit_plan', 'code_nav', 'api_docs', 'task', 'screen', 'memory', 'todos'])
      expect(tools).not.toContain(name);
    expect(tools).toContain('edit_file');
  });
});

describe('work mode system prompt', () => {
  const prompt = (cwd = projectDir()) => workPrompt(workSession(cwd));
  const shared = (p: string) => p.slice(0, p.indexOf('## Environment'));

  it('is about documents: read first, keep the voice, cite sources, say what changed', () => {
    const p = shared(prompt());
    expect(p).toMatch(/Read a file before you change it/);
    expect(p).toMatch(/Keep the user's voice/);
    expect(p).toMatch(/cite/i);
    expect(p).toMatch(/saying what you changed and in which file/);
    // True in auto mode too: nothing may claim every edit or command is approved in a dialog.
    expect(p).not.toMatch(/approves (it|each)/);
    expect(p).toMatch(/If one is refused, ask what to change/);
  });

  it('says nothing about tests, the repo map, code navigation or the plan tool', () => {
    const p = prompt();
    expect(p).not.toMatch(/repo map|code_nav|api_docs|plan tool|Run the tests|software engineer/i);
  });

  it('names the folder, and is the same above Environment for every project', () => {
    const a = projectDir();
    const b = projectDir();
    expect(prompt(a)).toContain(`- Working directory: ${a}`);
    expect(shared(prompt(a))).not.toBe('');
    expect(shared(prompt(a))).toBe(shared(prompt(b)));
  });

  it('is byte-identical each time it is built for a session', () => {
    const s = workSession();
    expect(workPrompt(s)).toBe(workPrompt(s));
    expect(s.system().content).toBe(workPrompt(s));
  });

  it('holds the project instructions only once the project is trusted', () => {
    const cwd = projectDir();
    writeFileSync(join(cwd, 'AGENTS.md'), 'Write in British English.');
    expect(prompt(cwd)).not.toContain('British English');
    trustProject(cwd);
    expect(prompt(cwd)).toContain('### AGENTS.md\nWrite in British English.');
  });

  it('teaches the web tools it has', () => {
    expect(prompt()).toMatch(/fetch_url/);
    expect(prompt()).not.toMatch(/web_search/);
    const withSearch = workSession(projectDir(), { web: { ...DEFAULTS.web, provider: 'duckduckgo' } });
    expect(workPrompt(withSearch)).toMatch(/web_search/);
  });
});

describe('a work session', () => {
  it('starts on [models] work, with approvals as code mode has them', () => {
    const s = workSession(projectDir(), { models: { ...DEFAULTS.models, work: 'writer' } });
    expect(s.mode).toBe('work');
    expect(s.model).toBe('writer');
    expect(s.auto).toBe(false);
    expect(s.planMode).toBe(false);
    // The setting is for ask and chat: work keeps it for a later /chat, and can search whatever it says.
    expect(s.grounding).toBe(DEFAULTS.grounding);
    expect(workSession(projectDir(), { grounding: 'off' }).searchOff).toBe(false);
  });

  it('starts in auto mode when autoApprove is set, like code and unlike chat', () => {
    expect(workSession(projectDir(), { autoApprove: true }).auto).toBe(true);
    const chat = createSession({ config: testConfig({ autoApprove: true }), mode: 'chat', cwd: projectDir() });
    expect(chat.auto).toBe(false);
  });

  it('snapshots the folder for /rewind when checkpoints are on', () => {
    expect(workSession(projectDir(), { checkpoints: true }).history.checkpointing).toBe(true);
    expect(workSession().history.checkpointing).toBe(false);
  });

  it('loads the skills, as code mode does', () => {
    const cwd = projectDir();
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-work-cfg-')));
    mkdirSync(join(configPath(), '..', 'skills', 'letters'), { recursive: true });
    writeFileSync(
      join(configPath(), '..', 'skills', 'letters', 'SKILL.md'),
      '---\nname: letters\ndescription: How to lay out a letter\n---\nDate at the top.',
    );
    const s = createSession({ config: testConfig(), mode: 'work', cwd });
    expect(names(s.tools)).toContain('skill');
  });

  it('asks before it writes a file, and writes nothing when the answer is no', async () => {
    const cwd = projectDir();
    const s = workSession(cwd);
    const approve = vi.fn(async () => 'no' as const);
    fake.script = [call('write_file', { path: 'notes.md', content: '# Notes\n' }), { content: 'ok' }];
    await run(s, 'start my notes', approve);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(() => realpathSync(join(cwd, 'notes.md'))).toThrow();
  });

  it('asks before it runs a command that is not known to be safe', async () => {
    const s = workSession();
    const approve = vi.fn(async () => 'no' as const);
    fake.script = [call('run_command', { command: 'pandoc notes.md -o notes.pdf' }), { content: 'ok' }];
    await run(s, 'make a pdf', approve);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it('sends a system prompt and tool schemas that never change, and each request extends the last', async () => {
    const cwd = projectDir();
    writeFileSync(join(cwd, 'draft.md'), 'One.\n');
    const s = workSession(cwd);
    fake.script = [
      call('list_dir', {}),
      { content: 'one file' },
      call('read_file', { path: 'draft.md' }),
      { content: 'read' },
    ];
    await run(s, 'what is here?');
    writeFileSync(join(cwd, 'later.md'), 'Two.\n'); // the folder changing must not reach the prefix
    await run(s, 'and the draft?');
    expect(fake.requests.length).toBe(4);
    const render = (i: number) => fake.requests[i].messages.map((m) => JSON.stringify(m));
    for (let i = 1; i < fake.requests.length; i++) {
      expect(render(i).slice(0, render(i - 1).length)).toEqual(render(i - 1));
      expect(JSON.stringify(fake.requests[i].tools)).toBe(JSON.stringify(fake.requests[0].tools));
    }
    expect(s.perf.prefixBreaks).toBe(0);
  });

  it('gets no finish gate, try-it nudge or verify check: those are about code', async () => {
    const cwd = projectDir();
    const checks = { ...DEFAULTS.checks, finishGate: true, tryIt: true, continueOnAnnounce: true, verify: 'false' };
    const s = workSession(cwd, { checks, autoApprove: true, sandbox: false });
    fake.script = [call('write_file', { path: 'notes.md', content: '# Notes\n' }), { content: 'Done.' }];
    await run(s, 'start my notes');
    expect(fake.requests.length).toBe(2);
  });
});

describe('starting quail work', () => {
  const base = { print: false, terminal: true, insideGitRepo: () => true, atHome: () => false };

  it('is a session subcommand', () => {
    expect(SESSION_COMMANDS).toContain('work');
    expect(startMode({ ...base, sub: 'work' })).toEqual({ mode: 'work', fromRepo: false });
  });

  it('resumes a saved work conversation in work mode', () => {
    expect(startMode({ ...base, sub: undefined, savedMode: 'work' })).toEqual({ mode: 'work', fromRepo: false });
  });

  it('quail work -c looks for work conversations', () => {
    expect(continueMode('work')).toBe('work');
  });

  it('names quail work -p when there is no terminal', () => {
    const r = chooseFrontEnd({
      mode: 'work',
      today: false,
      print: false,
      prompt: '',
      stdinTTY: false,
      stdoutTTY: true,
    });
    expect(r.kind === 'error' && r.message).toMatch(/quail work -p/);
  });

  it('offers the trust picker, as code mode does', () => {
    const offer = shouldOfferTrust({
      frontEnd: 'ui',
      mode: 'work',
      today: false,
      stdinTTY: true,
      stdoutTTY: true,
      trustNeeds: () => ({ needs: ['AGENTS.md'], again: false, caveat: '' }) as never,
    });
    expect(offer).toBe(true);
  });
});

describe('switching to and from work mode', () => {
  it('/work is a built-in command that waits for idle', () => {
    expect(findCommand('/work')?.waitsForIdle).toBe(true);
  });

  it('/work says so and does nothing when already in work mode', async () => {
    const switchSession = vi.fn();
    const notice = vi.fn();
    const s = { mode: 'work', messages: [], cwd: projectDir() };
    const host = { s, busy: () => false, notice, switchSession } as unknown as SlashHost;
    await runSlash('/work', host);
    expect(switchSession).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith('Already in work mode', 'info');
  });

  it('carries the conversation, auto mode and "always" answers over, on the work model', () => {
    const cwd = projectDir();
    const config = testConfig({ models: { ...DEFAULTS.models, chat: 'talker', work: 'writer' } });
    const chat = createSession({ config, mode: 'chat', cwd, skills: false });
    chat.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'hi' }] });
    chat.allowed.add('write_file');
    chat.auto = true;
    const work = switchMode(chat, 'work');
    expect(work.auto).toBe(true);
    expect(work.mode).toBe('work');
    expect(work.id).toBe(chat.id);
    expect(work.conversation.view.messages).toBe(chat.conversation.view.messages);
    expect(work.model).toBe('writer');
    expect(work.allowed).toBe(chat.allowed);
    expect(names(work.tools)).toContain('edit_file');
  });

  it('drops plan mode and the plan when leaving code for work, and keeps the checkpoints', () => {
    const code = createSession({ config: testConfig({ checkpoints: true }), mode: 'code', cwd: projectDir() });
    code.planMode = true;
    code.plan = [{ step: 'write it', status: 'pending' }] as never;
    const work = switchMode(code, 'work');
    expect(work.planMode).toBe(false);
    expect(work.plan).toEqual([]);
    expect(work.history).toBe(code.history);
  });

  it('/work says plan mode is off when it was on, since auto carries over and plan mode cannot', async () => {
    const code = createSession({ config: testConfig(), mode: 'code', cwd: projectDir(), skills: false });
    code.planMode = true;
    const notice = vi.fn();
    const host = {
      s: code,
      busy: () => false,
      notice,
      switchSession: vi.fn(),
      rerender: vi.fn(),
    } as unknown as SlashHost;
    await runSlash('/work', host);
    expect(notice).toHaveBeenCalledWith(expect.stringMatching(/^Work mode: .* Plan mode is off\.$/), 'ok');

    const plain = createSession({ config: testConfig(), mode: 'code', cwd: projectDir(), skills: false });
    const quiet = vi.fn();
    await runSlash('/work', { ...host, s: plain, notice: quiet } as unknown as SlashHost);
    expect(quiet).toHaveBeenCalledWith(expect.not.stringMatching(/Plan mode/), 'ok');
  });

  it('quail work -c picks the newest work conversation over a newer code one in the same folder', () => {
    const cwd = projectDir();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const work = workSession(cwd);
      work.conversation.apply({
        kind: 'append',
        messages: [{ role: 'user', kind: 'owner', content: 'draft the letter' }],
      });
      work.save();
      vi.setSystemTime(Date.now() + 60_000);
      const code = createSession({ config: testConfig(), mode: 'code', cwd, skills: false });
      code.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'fix the bug' }] });
      code.save();
      expect(store.latestSession(continueMode('work'), cwd)?.id).toBe(work.id);
      expect(store.latestSession(continueMode(undefined), cwd)?.id).toBe(code.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('/resume opens a saved work conversation in work mode', () => {
    const current = workSession();
    const next = resumeSession(current, {
      id: 'abc',
      mode: 'work',
      model: 'small',
      title: 'Letter',
      messages: [],
      uid: 'u1',
      rev: 'r1',
    });
    expect(next.mode).toBe('work');
  });
});

describe('work mode in the config', () => {
  beforeEach(() => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-work-cfg-')));
    vi.stubEnv('OLLAMA_HOST', '');
  });
  const write = (text: string) => {
    mkdirSync(join(configPath(), '..'), { recursive: true });
    writeFileSync(configPath(), text);
  };

  it('has a model, a think setting and a temperature by default', () => {
    expect(DEFAULTS.models.work).toBe(DEFAULTS.models.code);
    expect(typeof DEFAULTS.think.work).toBe('boolean');
    expect(typeof DEFAULTS.temperature.work).toBe('number');
  });

  it('[models] work picks the model', () => {
    write('[models]\ncode = "coder"\nwork = "writer"\n');
    const config = loadConfig();
    expect(config.models.work).toBe('writer');
    expect(config.configIssues).toBeUndefined();
  });

  it('falls back to [models] code when work is not set', () => {
    write('[models]\ncode = "coder"\n');
    expect(loadConfig().models.work).toBe('coder');
  });

  it('accepts [think] work and [models] work as known keys', () => {
    const raw = { models: { work: 'writer' }, think: { work: true }, temperature: { work: 0.5 } };
    expect(validateConfig(raw, DEFAULTS as unknown as Record<string, unknown>)).toEqual([]);
  });

  it('is on the settings page', () => {
    const keys = CONFIG_FIELDS.map((f) => f.key);
    expect(keys).toContain('models.work');
    expect(keys).toContain('think.work');
    for (const key of ['models.work', 'think.work'])
      expect(CONFIG_FIELDS.find((f) => f.key === key)?.applies).toBe('restart');
  });
});

describe('work mode in the UI and the protocol', () => {
  it('is one of the modes, and a project mode like code', () => {
    expect(MODES).toEqual(['ask', 'chat', 'code', 'work']);
    expect(isProjectMode('work')).toBe(true);
    expect(isProjectMode('code')).toBe(true);
    expect(isProjectMode('chat')).toBe(false);
    expect(isProjectMode('ask')).toBe(false);
  });

  it('the status bar names it and how actions are approved', () => {
    const s = (over: Record<string, unknown>) => ({ mode: 'work', auto: false, planMode: false, ...over }) as never;
    expect(modeParts(s({}))).toEqual({ mode: 'work', badge: 'ask first' });
    expect(modeParts(s({ auto: true }))).toEqual({ mode: 'work', badge: 'auto' });
  });

  it('shift+tab toggles auto: work has no plan mode to cycle through', () => {
    expect(nextMode({ mode: 'work', auto: true, planMode: false }, false)).toBe('toggle-auto');
  });

  it('the banner shows the project keys', () => {
    expect(bannerTip('work')).toBe(bannerTip('code'));
    expect(bannerTip('work')).not.toBe(bannerTip('chat'));
  });

  it('a desktop or web client may ask for it', () => {
    expect(modeSchema.parse('work')).toBe('work');
    expect(modeSchema.safeParse('play').success).toBe(false);
  });
});
