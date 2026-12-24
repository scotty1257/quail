import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import { DEFAULTS } from '../src/config';
import { autoModeWarning, chooseFrontEnd, continueMode, startMode } from '../src/startup';
import { exitSteps } from '../src/ui/lifecycle';

// The data directory and database are set for the whole file (vi.stubEnv is undone after each test).
const saved = { QUAIL_DATA_DIR: process.env.QUAIL_DATA_DIR, QUAIL_DB: process.env.QUAIL_DB };
beforeAll(() => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-startup-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterEach(() => vi.unstubAllEnvs());

describe('chooseFrontEnd', () => {
  const base = { mode: 'code' as const, today: false, print: false, prompt: '', stdinTTY: true, stdoutTTY: true };

  it('runs the interactive UI at a terminal', () => {
    expect(chooseFrontEnd(base)).toEqual({ kind: 'ui' });
  });
  it('runs headless with -p', () => {
    expect(chooseFrontEnd({ ...base, print: true })).toEqual({ kind: 'headless' });
  });
  it('falls back to headless when stdin is piped and there is a prompt', () => {
    expect(chooseFrontEnd({ ...base, stdinTTY: false, prompt: 'fix the test' })).toEqual({ kind: 'headless' });
    expect(chooseFrontEnd({ ...base, stdoutTTY: false, prompt: 'fix the test' })).toEqual({ kind: 'headless' });
  });
  it('names -p when there is no terminal and no prompt', () => {
    const r = chooseFrontEnd({ ...base, stdinTTY: false });
    expect(r.kind).toBe('error');
    expect(r.kind === 'error' && r.message).toMatch(/stdin isn't one.*quail code -p/);
    const chat = chooseFrontEnd({ ...base, mode: 'chat', stdinTTY: false, stdoutTTY: false });
    expect(chat.kind === 'error' && chat.message).toMatch(/stdin and stdout aren't one.*quail -p/);
  });
  it('lets ask mode and today draw with piped input, and go headless when stdout is not a terminal', () => {
    expect(chooseFrontEnd({ ...base, mode: 'ask', stdinTTY: false })).toEqual({ kind: 'ui' });
    expect(chooseFrontEnd({ ...base, mode: 'ask', stdoutTTY: false })).toEqual({ kind: 'headless' });
    expect(chooseFrontEnd({ ...base, mode: 'chat', today: true, stdoutTTY: false })).toEqual({ kind: 'headless' });
  });
});

describe('autoModeWarning', () => {
  const home = mkdtempSync(join(tmpdir(), 'quail-startup-home-'));
  const project = join(home, 'proj');
  mkdirSync(project);
  const s = (auto: boolean, cwd: string, sandbox = true) => ({ auto, cwd, config: { sandbox } });
  // The platform is passed in: on Linux (the CI runner, the cloud engine) the answer is the container warning,
  // which test/cloud-profile.test.ts covers.

  it('warns when auto mode is on in the home folder', () => {
    vi.stubEnv('HOME', home);
    expect(autoModeWarning(s(true, home), true, 'darwin')).toMatch(/home folder/);
  });
  it('says nothing in a project folder, with auto mode off, or without the sandbox', () => {
    vi.stubEnv('HOME', home);
    expect(autoModeWarning(s(true, project), true, 'darwin')).toBeUndefined();
    expect(autoModeWarning(s(false, home), true, 'darwin')).toBeUndefined();
    expect(autoModeWarning(s(true, home, false), true, 'darwin')).toBeUndefined();
    expect(autoModeWarning(s(true, home), false, 'darwin')).toBeUndefined();
  });
});

describe('exitSteps', () => {
  it('aborts a running turn and skips the memory offer', () => {
    expect(exitSteps({ busy: true, mode: 'chat', userTurns: 5 })).toEqual({ abortTurn: true, offerMemories: false });
  });
  it('offers memories after a chat when nothing is running', () => {
    expect(exitSteps({ busy: false, mode: 'chat', userTurns: 2 })).toEqual({ abortTurn: false, offerMemories: true });
    expect(exitSteps({ busy: false, mode: 'code', userTurns: 5 }).offerMemories).toBe(false);
  });
});

describe('resumeSession', () => {
  it("keeps this run's rules, auto, plan mode and think setting", async () => {
    const { createSession } = await import('../src/modes');
    const { resumeSession } = await import('../src/ui/lifecycle');
    vi.stubEnv('HOME', mkdtempSync(join(tmpdir(), 'quail-startup-home-')));
    const cwd = mkdtempSync(join(tmpdir(), 'quail-startup-proj-'));
    const config = { ...structuredClone(DEFAULTS), checkpoints: false };
    const current = createSession({
      config,
      mode: 'code',
      cwd,
      model: 'small',
      rules: { allow: ['run_command(npm test*)'], deny: ['run_command(rm *)'] },
    });
    current.think = !config.think.code;
    current.planMode = true;
    const next = resumeSession(current, {
      id: 'abcd1234',
      mode: 'code',
      model: 'small',
      title: 'earlier',
      messages: [{ role: 'user', content: 'hi' }],
      uid: 'u1',
      rev: 'r1',
    });
    expect(next.id).toBe('abcd1234');
    expect(next.conversation.view.messages).toHaveLength(1);
    expect(next.settings.rules.allow).toContain('run_command(npm test*)');
    expect(next.settings.rules.deny).toContain('run_command(rm *)');
    expect(next.think).toBe(current.think);
    expect(next.planMode).toBe(true);

    const chat = resumeSession(current, {
      id: 'efgh5678',
      mode: 'chat',
      model: 'small',
      title: null,
      messages: [],
      uid: 'u1',
      rev: 'r1',
    });
    expect(chat.planMode).toBe(false); // plan mode is for code mode
  });

  it("gives a conversation on another model that model's level, and keeps the level on the same model", async () => {
    const { createSession } = await import('../src/modes');
    const { resumeSession } = await import('../src/ui/lifecycle');
    const config = { ...structuredClone(DEFAULTS), checkpoints: false };
    config.think = { ...config.think, code: false };
    config.thinking = { ...config.thinking, models: { saved: 'high' } };
    const cwd = mkdtempSync(join(tmpdir(), 'quail-startup-proj-'));
    const current = createSession({ config, mode: 'code', cwd, model: 'small' });
    current.think = 'high';
    const saved = (model: string) => ({
      id: `on-${model}`,
      mode: 'code',
      model,
      title: null,
      messages: [],
      uid: 'u1',
      rev: 'r1',
    });
    expect(resumeSession(current, saved('small')).think).toBe('high');
    // A model with a saved level starts there; one without starts at the mode's [think] switch (off here).
    current.think = false;
    expect(resumeSession(current, saved('saved')).think).toBe('high');
    current.think = 'high';
    expect(resumeSession(current, saved('unsaved')).think).toBe(false);
  });

  it('carries the pinned facts and summary the session was saved with', async () => {
    const { createSession } = await import('../src/modes');
    const { resumeSession } = await import('../src/ui/lifecycle');
    const config = { ...structuredClone(DEFAULTS), checkpoints: false };
    const cwd = mkdtempSync(join(tmpdir(), 'quail-startup-proj-'));
    const current = createSession({ config, mode: 'code', cwd, model: 'small' });
    const pinned = {
      task: 'add tabs',
      constraints: ['use tabs'],
      decisions: ['keep the API'],
      files: [],
      progress: '',
    };
    const next = resumeSession(current, {
      id: 'pinned12',
      mode: 'code',
      model: 'small',
      title: 'pinned',
      messages: [{ role: 'user', content: 'hi' }],
      pinned,
      summary: 'Task: add tabs',
      uid: 'u1',
      rev: 'r1',
    });
    expect(next.conversation.view.pinned).toEqual(pinned);
    expect(next.conversation.view.summary).toBe('Task: add tabs');
  });
});

describe('startMode', () => {
  const yes = () => true;
  const no = () => false;
  const base = { sub: undefined, print: false, terminal: true, insideGitRepo: yes, atHome: no };

  it('starts plain quail in code mode inside a git repo', () => {
    expect(startMode(base)).toEqual({ mode: 'code', fromRepo: true });
    expect(startMode({ ...base, sub: 'build' })).toEqual({ mode: 'code', fromRepo: true }); // quail "build a site"
  });
  it('starts chat outside a git repo and in the home folder', () => {
    expect(startMode({ ...base, insideGitRepo: no })).toEqual({ mode: 'chat', fromRepo: false });
    expect(startMode({ ...base, atHome: yes })).toEqual({ mode: 'chat', fromRepo: false });
  });
  it('keeps a mode named on the command line', () => {
    expect(startMode({ ...base, sub: 'chat' })).toEqual({ mode: 'chat', fromRepo: false });
    expect(startMode({ ...base, sub: 'code', insideGitRepo: no })).toEqual({ mode: 'code', fromRepo: false });
    expect(startMode({ ...base, sub: 'ask' })).toEqual({ mode: 'ask', fromRepo: false });
    expect(startMode({ ...base, sub: 'today' })).toEqual({ mode: 'chat', fromRepo: false });
  });
  it('leaves headless runs in chat, as before', () => {
    expect(startMode({ ...base, print: true })).toEqual({ mode: 'chat', fromRepo: false });
    expect(startMode({ ...base, terminal: false })).toEqual({ mode: 'chat', fromRepo: false });
  });
  it("doesn't run the git and home checks when they can't change the answer", () => {
    const insideGitRepo = vi.fn(() => true);
    const atHome = vi.fn(() => false);
    for (const o of [{ sub: 'chat' }, { sub: 'code' }, { sub: 'today' }, { print: true }, { terminal: false }])
      startMode({ ...base, insideGitRepo, atHome, ...o });
    expect(insideGitRepo).not.toHaveBeenCalled();
    expect(atHome).not.toHaveBeenCalled();
  });
  it('lets a resumed session keep its own mode unless the command line named one', () => {
    expect(startMode({ ...base, savedMode: 'chat' })).toEqual({ mode: 'chat', fromRepo: false });
    expect(startMode({ ...base, insideGitRepo: no, savedMode: 'code' })).toEqual({ mode: 'code', fromRepo: false });
    expect(startMode({ ...base, sub: 'code', savedMode: 'chat' })).toEqual({ mode: 'code', fromRepo: false });
    expect(startMode({ ...base, savedMode: 'nonsense' })).toEqual({ mode: 'code', fromRepo: true });
  });
});

describe('continueMode', () => {
  it('looks in every mode unless the command line named one', () => {
    expect(continueMode(undefined)).toBeUndefined();
    expect(continueMode('fix the bug')).toBeUndefined();
    expect(continueMode('chat')).toBe('chat');
    expect(continueMode('code')).toBe('code');
  });
});

describe('switchMode', () => {
  async function setup() {
    const { createSession } = await import('../src/modes');
    const { switchMode } = await import('../src/ui/lifecycle');
    vi.stubEnv('HOME', mkdtempSync(join(tmpdir(), 'quail-startup-home-')));
    const cwd = mkdtempSync(join(tmpdir(), 'quail-startup-proj-'));
    const config = { ...structuredClone(DEFAULTS), checkpoints: false };
    config.models = { ...config.models, chat: 'chat-model', code: 'code-model' };
    const current = createSession({
      config,
      mode: 'chat',
      cwd,
      model: 'chat-model',
      title: 'build a site',
      messages: [
        { role: 'user', content: 'build me a website' },
        { role: 'assistant', content: "I can't edit files here" },
      ],
      rules: { allow: ['run_command(npm test*)'], deny: ['run_command(rm *)'] },
    });
    return { current, switchMode };
  }

  it("keeps the conversation and this run's choices, and changes the mode and tools", async () => {
    const { current, switchMode } = await setup();
    current.auto = true;
    const next = switchMode(current, 'code');
    expect(next.mode).toBe('code');
    expect(next.id).toBe(current.id);
    expect(next.title).toBe('build a site');
    expect(next.conversation.view.messages).toEqual(current.conversation.view.messages);
    expect(next.auto).toBe(true);
    expect(next.settings.rules.allow).toContain('run_command(npm test*)');
    expect(next.settings.rules.deny).toContain('run_command(rm *)');
    const names = (s: typeof next) => s.tools.map((t) => t.name);
    expect(names(current)).not.toContain('write_file');
    expect(names(next)).toContain('write_file');
  });

  it("gives the new mode's model its own level, and keeps the level when the model stays", async () => {
    const { current, switchMode } = await setup();
    current.config.think = { ...current.config.think, code: false };
    current.config.thinking = { ...current.config.thinking, models: { 'code-model': 'high' } };
    // chat-model is the chat default, so /code moves to code-model, which has a saved level.
    current.think = false;
    const code = switchMode(current, 'code');
    expect(code.think).toBe('high');
    // No saved level for chat-model: back in chat it starts at the [think] chat switch, whatever code-model had.
    current.config.think = { ...current.config.think, chat: false };
    expect(switchMode(code, 'chat').think).toBe(false);
    // A model picked by hand stays across the switch, and so does its level.
    const picked = (await setup()).current;
    picked.model = 'picked-model';
    picked.think = 'high';
    expect(switchMode(picked, 'code').think).toBe('high');
  });

  it("uses the new mode's default model unless /model picked one", async () => {
    const { current, switchMode } = await setup();
    expect(switchMode(current, 'code').model).toBe('code-model');
    const picked = (await setup()).current;
    picked.model = 'picked-model';
    expect(switchMode(picked, 'code').model).toBe('picked-model');
  });

  it('keeps tools answered "always", the task plan, checkpoints, worktree and compaction state', async () => {
    const { current, switchMode } = await setup();
    current.allowed.add('web_fetch');
    current.worktree = { path: '/tmp/w', branch: 'quail/w' };
    const pinned = { task: 'build a site', constraints: [], decisions: [], files: [], progress: '' };
    current.conversation = Conversation.load({ messages: [], summary: 'earlier work', pinned });
    const code = switchMode(current, 'code');
    expect(code.allowed).toBe(current.allowed); // the same Set: an "always" later in this run applies to both
    expect(code.worktree).toEqual({ path: '/tmp/w', branch: 'quail/w' });
    expect(code.conversation.view.summary).toBe('earlier work');
    expect(code.conversation.view.pinned.task).toBe('build a site');

    code.plan = [{ text: 'write index.html', status: 'pending' }] as typeof code.plan;
    const cps = { checkpointing: true } as typeof code.history;
    code.history = cps;
    const chat = switchMode(code, 'chat');
    expect(chat.plan).toEqual([]); // chat has no plan tool to update it with
    const back = switchMode(chat, 'code');
    expect(back.history).toBe(cps); // /rewind still reaches the turns taken before the switch
    expect(back.conversation.view.summary).toBe('earlier work');
    // The sessions left behind can no longer change the conversation.
    expect(() => code.conversation.apply({ kind: 'append', messages: [] })).toThrow(/handed over/);
    const again = (await setup()).current;
    again.plan = code.plan;
    expect(switchMode(again, 'code').plan).toEqual(code.plan);
  });

  it('keeps the heavy model or one given with -m', async () => {
    const { current, switchMode } = await setup();
    current.model = current.config.models.heavy;
    expect(switchMode(current, 'code').model).toBe(current.config.models.heavy);
    const given = (await setup()).current;
    given.model = 'from-the-command-line';
    expect(switchMode(given, 'code').model).toBe('from-the-command-line');
  });

  it('drops plan mode when leaving code mode', async () => {
    const { current, switchMode } = await setup();
    const code = switchMode(current, 'code');
    code.planMode = true;
    expect(switchMode(code, 'chat').planMode).toBe(false);
  });
});
