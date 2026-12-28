import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { StoredMessage } from '../src/agent/request';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { stripContext } from '../src/interaction/strip';
import { FakeOllama } from './fake-ollama';
import { toolCtx } from './helpers';

/**
 * Code mode's project block: the Environment, the project's instructions, its file list and repo map ride in the
 * first user message of a conversation instead of the system prompt, so the prompt (and the server's cache of it) is
 * the same in every project.
 */
describe('the project map in the first message', () => {
  const fake = new FakeOllama();
  beforeAll(async () => {
    process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-pmap-'));
    process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
    await fake.start();
  });
  afterAll(() => fake.close());
  beforeEach(() => {
    fake.reset();
    vi.stubEnv('SHELL', '/bin/zsh');
  });

  const isCompaction = (r: { messages: { content: string }[] }) =>
    r.messages.at(-1)!.content.startsWith('[compaction]');
  const facts = {
    content: JSON.stringify({ task: 'two questions', constraints: [], decisions: [], files: [], progress: 'asked' }),
  };

  /** A code session in a new temp project holding `files`. */
  async function session(files: Record<string, string> = { 'app.js': 'export function startApp() {}\n' }) {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'quail-pmap-proj-')));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(cwd, name, '..'), { recursive: true });
      writeFileSync(join(cwd, name), text);
    }
    return sessionIn(cwd);
  }
  /** A new code session in `cwd`. */
  async function sessionIn(cwd: string) {
    const { createSession } = await import('../src/modes');
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      local: { ...DEFAULTS.local, start: false },
      grounding: 'off',
      checkpoints: false,
      watchdog: { requestSec: 0, maxTokens: 1000 },
      // Small enough that a compaction keeps only the newest turn.
      context: { default: 6400 },
      compaction: { trigger: 0.99, target: 0.3, cooldownSteps: 3 }, // only the explicit calls here
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      models: { ...DEFAULTS.models, code: 'small', fast: 'small', heavy: '' },
    };
    const s = createSession({ config, mode: 'code', cwd, model: 'small', skills: false });
    s.think = false;
    return s;
  }
  type S = Awaited<ReturnType<typeof session>>;
  const go = async (s: S, text: string) => {
    const evs: AgentEvent[] = [];
    for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
    return evs;
  };
  /** The newest message of the last request to the model. */
  const lastSent = () =>
    fake.requests
      .filter((r) => !isCompaction(r))
      .at(-1)!
      .messages.at(-1)!.content;
  const systemSent = () => fake.requests.at(-1)!.messages[0].content;

  it('leaves two projects with byte-identical system prompts', async () => {
    const a = await session({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'a.js': 'x\n' });
    const b = await session({ 'main.py': 'def main():\n    pass\n' });
    await go(a, 'hello');
    const first = systemSent();
    await go(b, 'hello');
    expect(systemSent()).toBe(first);
    expect(first).not.toContain(a.cwd);
    expect(first).not.toContain('## Files');
  });

  it('says in the system prompt where the files and repo map are', async () => {
    const s = await session();
    expect(s.contextSnapshot().system).toContain(
      "The project's files and repo map come with the first message in <project_files>.",
    );
  });

  it('sends <project_files> with the first message only', async () => {
    const s = await session({ 'src/app.js': 'export function startApp() {}\n' });
    await go(s, 'first question');
    const first = lastSent();
    expect(first).toMatch(/^<project_files>\n## Environment\n- Working directory: /);
    expect(first).toContain(`- Working directory: ${s.cwd}`);
    expect(first).toMatch(/## Files\n[\s\S]*src\/app\.js/);
    expect(first).toContain('startApp');
    expect(first).toMatch(/<\/project_files>\n\n[\s\S]*first question$/);
    await go(s, 'second question');
    expect(lastSent()).not.toContain('<project_files>');
    // The owner sees what they typed, not the block.
    expect(stripContext(s.conversation.view.messages[0].content)).toBe('first question');
  });

  it('sends it again after a compaction summarised the first message away, with the prompt unchanged', async () => {
    const s = await session();
    fake.responder = (r) => (isCompaction(r) ? facts : undefined);
    const filler = ' padding'.repeat(200);
    await go(s, `first question${filler}`);
    await go(s, `second question${filler}`);
    const system = systemSent();
    expect(await s.compact()).toBe('compacted');
    expect(s.conversation.view.messages.some((m) => m.content.includes('<project_files>'))).toBe(false);
    await go(s, 'third question');
    expect(lastSent()).toMatch(/<project_files>\n## Environment/);
    expect(systemSent()).toBe(system);
  });

  it('sends it again after /clear', async () => {
    const s = await session();
    await go(s, 'one');
    s.clear();
    await go(s, 'a new start');
    expect(lastSent()).toMatch(/^<project_files>/);
  });

  it('names a file created or deleted since the list was sent, once', async () => {
    const s = await session({ 'src/app.js': 'x\n', 'old.txt': 'o\n' });
    await go(s, 'one');
    writeFileSync(join(s.cwd, 'src', 'new.js'), 'n\n');
    await go(s, 'two');
    expect(lastSent()).toContain('Files changed this session:\n+ src/new.js');
    expect(lastSent()).not.toContain('## Files');
    await go(s, 'three');
    expect(lastSent()).not.toContain('Files changed this session');
    unlinkSync(join(s.cwd, 'old.txt'));
    await go(s, 'four');
    expect(lastSent()).toContain('Files changed this session:\n+ src/new.js\n- old.txt');
    // Back as the list had it: the model hears that once, not the old changes again.
    unlinkSync(join(s.cwd, 'src', 'new.js'));
    writeFileSync(join(s.cwd, 'old.txt'), 'o\n');
    await go(s, 'five');
    expect(lastSent()).toContain('Files changed this session: none, the file list sent before is current again');
    await go(s, 'six');
    expect(lastSent()).not.toContain('Files changed this session');
  });

  /** Puts a `git` first on PATH that fails `ls-files` (as a timed-out listing does) and runs the real one otherwise. */
  function failingListing() {
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const bin = mkdtempSync(join(tmpdir(), 'quail-pmap-bin-'));
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *' ls-files '*) exit 128 ;; esac\nexec ${real} "$@"\n`, {
      mode: 0o755,
    });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  }

  it('sends no changes while the files cannot be listed, and measures from the list sent once they can', async () => {
    const s = await session({ 'a.js': 'x\n', 'b.js': 'y\n' });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: s.cwd });
    await go(s, 'one');
    expect(lastSent()).toMatch(/## Files\na\.js\nb\.js/);
    failingListing();
    writeFileSync(join(s.cwd, 'new.js'), 'n\n');
    await go(s, 'two');
    expect(lastSent()).not.toContain('Files changed this session');
    vi.unstubAllEnvs();
    await go(s, 'three');
    expect(lastSent()).toContain('Files changed this session:\n+ new.js\n</project_files>');
  });

  it('says the list could not be read when the first listing fails, and sends no changes after it', async () => {
    const s = await session({ 'a.js': 'x\n' });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: s.cwd });
    failingListing();
    await go(s, 'one');
    expect(lastSent()).toContain('## Files\n(the file list could not be read: use list_dir and grep)');
    vi.unstubAllEnvs();
    await go(s, 'two');
    expect(lastSent()).not.toContain('Files changed this session');
  });

  it('leaves out files a deny rule covers, in the list, the map and the changes', async () => {
    const s = await session({
      'app.ts': 'export function startApp() {}\n',
      'secrets/keys.ts': "export function loadLiveKey() { return 'sk-live-123'; }\n",
    });
    s.settings.rules.deny.push('read_file(secrets/**)');
    await go(s, 'one');
    expect(lastSent()).toContain('startApp');
    expect(lastSent()).not.toMatch(/keys\.ts|loadLiveKey/);
    writeFileSync(join(s.cwd, 'secrets', 'more.ts'), 'x\n');
    await go(s, 'two');
    expect(lastSent()).not.toContain('more.ts');
    // A file a rule hides after the list went out is not reported as deleted.
    s.settings.rules.deny.push('read_file(app.ts)');
    await go(s, 'three');
    expect(lastSent()).not.toContain('Files changed this session');
  });

  /** `count` files named f0000.txt, f0001.txt and so on: outside git the list holds the first 2,000 paths. */
  const manyFiles = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${String(i).padStart(4, '0')}.txt`, '']));

  it('does not call a file deleted that a new one pushed off the end of a long list', async () => {
    const s = await session(manyFiles(2000));
    await go(s, 'one');
    writeFileSync(join(s.cwd, 'a.txt'), 'x\n');
    await go(s, 'two');
    expect(lastSent()).toContain('Files changed this session:\n+ a.txt\n</project_files>');
    // It is past the end of the list now, but once it is gone the model hears so.
    unlinkSync(join(s.cwd, 'f1999.txt'));
    await go(s, 'three');
    expect(lastSent()).toContain('Files changed this session:\n+ a.txt\n- f1999.txt\n</project_files>');
  });

  it('does not call a file created that a deletion brought into a long list', async () => {
    const s = await session(manyFiles(2001));
    await go(s, 'one');
    unlinkSync(join(s.cwd, 'f0000.txt'));
    await go(s, 'two');
    expect(lastSent()).toContain('Files changed this session:\n- f0000.txt\n</project_files>');
  });

  it.skipIf(process.getuid?.() === 0)('reads nothing into a folder quail may not read for a while', async () => {
    const s = await session({ 'app.js': 'x\n', 'private/a.txt': 'a\n' });
    const folder = join(s.cwd, 'private');
    await go(s, 'one');
    chmodSync(folder, 0o000);
    await go(s, 'two');
    expect(lastSent()).not.toContain('Files changed this session');
    chmodSync(folder, 0o755);
    unlinkSync(join(folder, 'a.txt'));
    await go(s, 'three');
    expect(lastSent()).toContain('Files changed this session:\n- private/a.txt\n</project_files>');
  });

  it.skipIf(process.getuid?.() === 0)('lists the rest of a project with a folder quail may not read', async () => {
    const s = await session({ 'app.js': 'x\n', 'private/a.txt': 'a\n', 'src/b.js': 'y\n' });
    const folder = join(s.cwd, 'private');
    chmodSync(folder, 0o000);
    await go(s, 'one');
    expect(lastSent()).toMatch(/## Files\napp\.js\nprivate\nsrc\nsrc\/b\.js/);
    // What was in it all along is not news once it can be read.
    chmodSync(folder, 0o755);
    await go(s, 'two');
    expect(lastSent()).not.toContain('Files changed this session');
  });

  // Outside git the list names folders and files a .gitignore would hide; git's list has files only, those in dist too.
  it('reports only what really changed when the folder becomes a git repository', async () => {
    const s = await session({
      'src/a.js': 'a\n',
      'old.txt': 'o\n',
      '.env': 'K=1\n',
      'dist/out.js': 'd\n',
      'lib/b.js': 'b\n',
    });
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd });
    // A repository inside the project: git lists it as `lib/`.
    git(join(s.cwd, 'lib'), 'init', '-q');
    git(join(s.cwd, 'lib'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    await go(s, 'one');
    git(s.cwd, 'init', '-q');
    await go(s, 'two');
    expect(lastSent()).not.toContain('Files changed this session');
    writeFileSync(join(s.cwd, '.gitignore'), '.env\n');
    writeFileSync(join(s.cwd, 'src', 'new.js'), 'n\n');
    unlinkSync(join(s.cwd, 'old.txt'));
    await go(s, 'three');
    expect(lastSent()).toContain(
      'Files changed this session:\n+ .gitignore\n+ src/new.js\n- old.txt\n</project_files>',
    );
  });

  const changesAfter = async (files: Record<string, string>, repository: boolean, change: (cwd: string) => void) => {
    const s = await session(files);
    if (repository) execFileSync('git', ['init', '-q'], { cwd: s.cwd });
    await go(s, 'one');
    change(s.cwd);
    await go(s, 'two');
    return lastSent().match(/Files changed this session:\n([\s\S]*)\n<\/project_files>/)?.[1];
  };
  const LIB = { 'app.js': 'x\n', 'lib/a.js': 'a\n', 'lib/b.js': 'b\n' };

  it('reports the files of a folder that a file took the place of', async () => {
    const replace = (cwd: string) => {
      rmSync(join(cwd, 'lib'), { recursive: true });
      writeFileSync(join(cwd, 'lib'), 'now a file\n');
    };
    expect(await changesAfter(LIB, true, replace)).toBe('+ lib\n- lib/a.js\n- lib/b.js');
    expect(await changesAfter(LIB, false, replace)).toBe('- lib/a.js\n- lib/b.js');
  });

  // The Mac's disk ignores case, so the old name still finds the file.
  it('reports both names of a rename that only changes case', async () => {
    const button = await changesAfter({ 'src/Button.tsx': 'x\n' }, true, (cwd) =>
      renameSync(join(cwd, 'src', 'Button.tsx'), join(cwd, 'src', 'button.tsx')),
    );
    expect(button).toBe('+ src/button.tsx\n- src/Button.tsx');
    const folder = await changesAfter(LIB, false, (cwd) => renameSync(join(cwd, 'lib'), join(cwd, 'Lib')));
    expect(folder).toBe('+ Lib\n+ Lib/a.js\n+ Lib/b.js\n- lib\n- lib/a.js\n- lib/b.js');
  });

  // Git on a Mac lists accents composed (NFC), whichever way the disk holds them.
  it('takes both spellings of an accented name for one file', async () => {
    const init = (cwd: string) => execFileSync('git', ['init', '-q'], { cwd });
    expect(await changesAfter({ ['résumé.md'.normalize('NFD')]: 'x\n' }, false, init)).toBeUndefined();
  });

  it("starts a subagent's first message with the parent's block, so it shares the parent's cached prefix", async () => {
    const s = await session();
    s.auto = true;
    fake.script = [
      { tool_calls: [{ function: { name: 'task', arguments: { agent: 'general', task: 'look at app.js' } } }] },
      { content: 'looked' },
      { content: '{"conclusion":"fine","evidence":[],"files":[]}' },
      { content: 'done' },
    ];
    await go(s, 'check app.js');
    const parentFirst = fake.requests[0].messages[1].content;
    const block = parentFirst.slice(0, parentFirst.indexOf('</project_files>\n\n') + '</project_files>\n\n'.length);
    const child = fake.requests.find((r) => r.messages[1]?.content.includes('[subagent: general]'))!;
    expect(child.messages[0]).toEqual(fake.requests[0].messages[0]);
    expect(child.messages[1].content.startsWith(block)).toBe(true);
  });

  // The index behind the repo map and code_nav outlived the files it was built from (#368).
  const definition = async (cwd: string, symbol: string) => {
    const { codeNavTool } = await import('../src/tools/code');
    const config = { ...structuredClone(DEFAULTS), lsp: { ts: 'off' } };
    const found = await codeNavTool.run({ action: 'definition', symbol }, toolCtx(cwd, config));
    return typeof found === 'string' ? found : found.output;
  };
  const mapOf = (block: string) => block.slice(block.indexOf('## Repo map'));

  it('shows a new conversation the files as they are now', async () => {
    const first = await session({
      'old.ts': 'export function oldOne() {}\n',
      'kept.ts': 'export function kept() {}\n',
    });
    await go(first, 'one');
    expect(mapOf(lastSent())).toContain('oldOne');
    unlinkSync(join(first.cwd, 'old.ts'));
    writeFileSync(join(first.cwd, 'fresh.ts'), 'export function freshOne() {}\n');
    writeFileSync(join(first.cwd, 'kept.ts'), 'export function renamed() {}\n');
    await go(await sessionIn(first.cwd), 'two');
    expect(mapOf(lastSent())).toMatch(/freshOne[\s\S]*renamed/);
    expect(mapOf(lastSent())).not.toMatch(/oldOne|kept\(\)/);
  });

  it('finds what the conversation just wrote, and leaves the map it sent as it was', async () => {
    const s = await session({ 'app.ts': 'export function startApp() {}\n' });
    s.auto = true;
    await go(s, 'one');
    const sent = s.conversation.view.messages[0].content;
    writeFileSync(join(s.cwd, 'fresh.ts'), '\nexport function freshOne() {}\n');
    expect(await definition(s.cwd, 'freshOne')).toContain('fresh.ts:2');
    writeFileSync(join(s.cwd, 'fresh.ts'), 'export function other() {}\n');
    expect(await definition(s.cwd, 'freshOne')).toContain("Couldn't find where freshOne is defined");
    fake.script = [
      { tool_calls: [{ function: { name: 'task', arguments: { agent: 'general', task: 'look at app.ts' } } }] },
      { content: 'looked' },
      { content: '{"conclusion":"fine","evidence":[],"files":[]}' },
      { content: 'done' },
    ];
    await go(s, 'two');
    expect(s.conversation.view.messages[0].content).toBe(sent);
    const block = sent.slice(0, sent.indexOf('</project_files>'));
    const child = fake.requests.find((r) => r.messages[1]?.content.includes('[subagent: general]'))!;
    expect(child.messages[1].content.startsWith(block)).toBe(true);
  });
});

describe('the project-files memo across a rewrite', () => {
  const user = (content: string): StoredMessage => ({ role: 'user', kind: 'owner', content });
  const assistant = (content: string): StoredMessage => ({ role: 'assistant', content });

  it('survives a rewrite that keeps the message carrying it, and goes with the message', () => {
    const block = '<project_files>\nmap\n</project_files>';
    const c = Conversation.load();
    c.apply({ kind: 'append', messages: [user(`${block}\n\nq`)], told: { projectFiles: block, git: 'g' } });
    c.apply({ kind: 'append', messages: [assistant('a'), user('q2'), assistant('a2')] });
    // Trimming old output rewrites other messages: the map is still there, so it isn't sent again.
    c.apply({ kind: 'rewrite', map: (ms) => ms.map((m) => (m.role === 'assistant' ? { ...m, content: 'x' } : m)) });
    expect(c.view.told.projectFiles?.text).toBe(block);
    expect(c.view.told.git).toBeUndefined();
    c.apply({ kind: 'cut', count: 0 });
    expect(c.view.told.projectFiles).toBeUndefined();
  });
});
