import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { autoModeWarning, chooseFrontEnd, startMode } from '../src/startup';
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

  it('warns when auto mode is on in the home folder', () => {
    vi.stubEnv('HOME', home);
    expect(autoModeWarning(s(true, home), true)).toMatch(/home folder/);
  });
  it('says nothing in a project folder, with auto mode off, or without the sandbox', () => {
    vi.stubEnv('HOME', home);
    expect(autoModeWarning(s(true, project), true)).toBeUndefined();
    expect(autoModeWarning(s(false, home), true)).toBeUndefined();
    expect(autoModeWarning(s(true, home, false), true)).toBeUndefined();
    expect(autoModeWarning(s(true, home), false)).toBeUndefined();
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
    });
    expect(next.id).toBe('abcd1234');
    expect(next.messages).toHaveLength(1);
    expect(next.settings.rules.allow).toContain('run_command(npm test*)');
    expect(next.settings.rules.deny).toContain('run_command(rm *)');
    expect(next.think).toBe(current.think);
    expect(next.planMode).toBe(true);

    const chat = resumeSession(current, { id: 'efgh5678', mode: 'chat', model: 'small', title: null, messages: [] });
    expect(chat.planMode).toBe(false); // plan mode is for code mode
  });
});

describe('startMode', () => {
  const base = { sub: undefined, print: false, terminal: true, insideGitRepo: true, atHome: false };

  it('starts plain quail in code mode inside a git repo', () => {
    expect(startMode(base)).toEqual({ mode: 'code', fromRepo: true });
    expect(startMode({ ...base, sub: 'build' })).toEqual({ mode: 'code', fromRepo: true }); // quail "build a site"
  });
  it('starts chat outside a git repo and in the home folder', () => {
    expect(startMode({ ...base, insideGitRepo: false })).toEqual({ mode: 'chat', fromRepo: false });
    expect(startMode({ ...base, atHome: true })).toEqual({ mode: 'chat', fromRepo: false });
  });
  it('keeps a mode named on the command line', () => {
    expect(startMode({ ...base, sub: 'chat' })).toEqual({ mode: 'chat', fromRepo: false });
    expect(startMode({ ...base, sub: 'code', insideGitRepo: false })).toEqual({ mode: 'code', fromRepo: false });
    expect(startMode({ ...base, sub: 'ask' })).toEqual({ mode: 'ask', fromRepo: false });
    expect(startMode({ ...base, sub: 'today' })).toEqual({ mode: 'chat', fromRepo: false });
  });
  it('leaves headless runs in chat, as before', () => {
    expect(startMode({ ...base, print: true })).toEqual({ mode: 'chat', fromRepo: false });
    expect(startMode({ ...base, terminal: false })).toEqual({ mode: 'chat', fromRepo: false });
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
    current.think = !current.config.think.code;
    const next = switchMode(current, 'code');
    expect(next.mode).toBe('code');
    expect(next.id).toBe(current.id);
    expect(next.title).toBe('build a site');
    expect(next.messages).toEqual(current.messages);
    expect(next.auto).toBe(true);
    expect(next.think).toBe(current.think);
    expect(next.settings.rules.allow).toContain('run_command(npm test*)');
    expect(next.settings.rules.deny).toContain('run_command(rm *)');
    const names = (s: typeof next) => s.tools.map((t) => t.name);
    expect(names(current)).not.toContain('write_file');
    expect(names(next)).toContain('write_file');
  });

  it("uses the new mode's default model unless /model picked one", async () => {
    const { current, switchMode } = await setup();
    expect(switchMode(current, 'code').model).toBe('code-model');
    current.model = 'picked-model';
    expect(switchMode(current, 'code').model).toBe('picked-model');
  });

  it('drops plan mode when leaving code mode', async () => {
    const { current, switchMode } = await setup();
    const code = switchMode(current, 'code');
    code.planMode = true;
    expect(switchMode(code, 'chat').planMode).toBe(false);
  });
});
