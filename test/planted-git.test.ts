import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { gitGlance } from '../src/git/glance';
import { type ChangesSource, readChanges } from '../src/interaction/changes';
import { listMentionPaths } from '../src/interaction/mentionpaths';
import { findServer, SERVERS } from '../src/lsp/find';
import { listProjectFiles, projectFiles } from '../src/repo/project';
import { spawnSandboxed } from '../src/sandbox';
import { isProjectTrusted, loadSettings, trustProject } from '../src/settings';
import { FakeOllama } from './fake-ollama';
import { realTempDir, tempDir } from './helpers';
import { canStartSandbox } from './own-sandbox';
import { git, plantScript, ranIn, repository, stubGitConfig, touch, WAYS } from './planted-git';

/*
 * A command in the sandbox can write the project's .git, and git starts the programs that are named there. quail asks
 * git about the project outside the sandbox, so none of its questions may start one.
 */

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  stubGitConfig();
});
afterEach(() => vi.unstubAllEnvs());

const config = (): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  grounding: 'off',
  // The store of checkpoints is asked about in tests of its own.
  checkpoints: false,
  models: { ...DEFAULTS.models, code: 'small', chat: 'small', fast: 'small' },
});

/** The user's message as the model gets it in the first turn of a session in `cwd`. */
async function firstMessage(mode: 'code' | 'work', cwd: string): Promise<string> {
  const { createSession } = await import('../src/modes');
  const session = createSession({ config: config(), mode, cwd, model: 'small' });
  fake.script = [{ content: 'done' }];
  for await (const _ of session.run('hello', { signal: new AbortController().signal, approve: async () => 'yes' }));
  return session.conversation.view.messages.find((m: Message) => m.role === 'user')?.content ?? '';
}

/** What `git status` typed by hand starts, whatever it makes of the repository. */
function plainStatus(cwd: string): void {
  try {
    git(cwd, 'status');
  } catch {}
}

describe.each(WAYS)('a project that has git start programs, by %s', (_, plant) => {
  let dir: string;
  let marker: string;
  beforeEach(() => {
    dir = repository();
    marker = join(tempDir('planted-marker'), 'ran');
    plant(dir, marker);
    touch(join(dir, 'a.txt'));
  });
  // Else the test would show nothing.
  afterEach(() => {
    touch(join(dir, 'a.txt'));
    plainStatus(dir);
    expect(ranIn(marker)).toEqual(expect.arrayContaining(['clean', 'fsmonitor', 'hook post-index-change']));
  });

  it.each(['code', 'work'] as const)(
    'starts none of them in a turn in %s mode',
    async (mode) => {
      const said = await firstMessage(mode, dir);
      expect(ranIn(marker)).toEqual([]);
      const [, status = ''] = /<git_status>\n([\s\S]*?)\n<\/git_status>/.exec(said) ?? [];
      expect(status).toMatch(/^branch: main\nuncommitted changes:\n/);
      expect(status).toContain('?? c.txt');
      // Every file has the planted filter, so quail can't tell. It must not say that this one has changed.
      expect(status).not.toMatch(/^.. a\.txt/m);
      expect(status).toMatch(/not known to have changed, as quail does not run their git filter: a\.txt/);
    },
    60_000,
  );

  it('starts none of them to list the files, for the model and for @', () => {
    expect(projectFiles(dir)).toEqual(expect.arrayContaining(['a.txt', 'b.txt', 'c.txt']));
    expect(ranIn(marker)).toEqual([]);
    expect(listMentionPaths(dir)).toEqual(expect.arrayContaining(['a.txt', 'b.txt', 'c.txt']));
    expect(ranIn(marker)).toEqual([]);
  }, 60_000);

  it('starts none of them for a folder in it that its .gitignore hides', () => {
    mkdirSync(join(dir, 'hidden'));
    writeFileSync(join(dir, 'hidden', 'd.txt'), 'four\n');
    writeFileSync(join(dir, '.gitignore'), 'hidden/\n');
    expect(listProjectFiles(join(dir, 'hidden'))).toMatchObject({ paths: ['d.txt'], ignored: true });
    expect(ranIn(marker)).toEqual([]);
  }, 60_000);

  it('starts none of them for trust, saved rules, a language server and the Projects page', async () => {
    mkdirSync(join(dir, '.quail'));
    writeFileSync(join(dir, '.quail', 'settings.toml'), '[permissions]\nallow = ["Bash(npm test)"]\n');
    trustProject(dir);
    expect(isProjectTrusted(dir)).toBe(true);
    expect(loadSettings(config(), dir).trusted).toBe(true);
    expect(ranIn(marker)).toEqual([]);

    // One on PATH is only taken when it is not in the project's checkout, which is git's to say.
    const bin = join(dir, 'tools');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gopls'), '#!/bin/sh\n');
    chmodSync(join(bin, 'gopls'), 0o755);
    const below = join(dir, 'below');
    mkdirSync(below);
    vi.stubEnv('PATH', `${process.env.PATH}:${bin}`);
    const go = SERVERS.find((s) => s.id === 'go');
    if (!go) throw new Error('no server for Go');
    expect(findServer(go, below, () => false)?.[0]).not.toBe(join(bin, 'gopls'));
    expect(ranIn(marker)).toEqual([]);

    expect(await gitGlance(dir, 30_000)).toMatchObject({ branch: 'main' });
    expect(ranIn(marker)).toEqual([]);
  }, 60_000);

  it('starts none of them for /diff', async () => {
    rmSync(join(dir, 'b.txt'));
    const { heading, patch } = await readChanges(withoutCheckpoints(dir), 'git');
    expect(ranIn(marker)).toEqual([]);
    expect(heading).toMatch(/^Changes in the working tree .*: a\.txt\)$/);
    expect(patch).toContain('+++ /dev/null\n@@ -1 +0,0 @@\n-two\n');
    expect(patch).not.toContain('a.txt');
  }, 60_000);

  it('starts none of them for the branch that ?? tells the model', async () => {
    const { suggestCommand } = await import('../src/cli/shellcmd');
    fake.script = [{ content: '{"command": "ls", "explanation": "lists"}' }];
    await suggestCommand(config(), 'list the files', dir);
    expect(JSON.stringify(fake.requests.at(-1))).toContain('(git branch main)');
    expect(ranIn(marker)).toEqual([]);
  }, 60_000);
});

/** A session in `cwd` that has no checkpoints, so that its changes are git's to tell. */
const withoutCheckpoints = (cwd: string): ChangesSource => ({
  cwd,
  history: { checkpoints: async () => [], diffSince: async () => '' },
});

describe('what /diff says of the project', () => {
  it('does not call it no repository when git could not compare', async () => {
    const dir = repository();
    appendFileSync(join(dir, '.git', 'config'), '[filter "\xff"]\n\tclean = cat\n', 'latin1');
    await expect(readChanges(withoutCheckpoints(dir), 'git')).rejects.toThrow(/could not be compared/);
  });
});

describe('what a turn says of the project', () => {
  it('does not call the project clean when git could not say', async () => {
    const dir = repository();
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    // quail can't hand this name back to git, so it can't switch the filter off, and doesn't ask.
    appendFileSync(join(dir, '.git', 'config'), '[filter "\xff"]\n\tclean = cat\n', 'latin1');
    const said = await firstMessage('code', dir);
    expect(said).toContain('<git_status>\nbranch: main\n');
    expect(said).not.toContain('working tree clean');
    expect(said).toMatch(/uncommitted changes: unknown/);
  }, 60_000);

  it('says so when it is clean, and lists the changes as git does', async () => {
    const dir = repository();
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'second');
    expect(await firstMessage('work', dir)).toContain('<git_status>\nbranch: main\nworking tree clean\n</git_status>');
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    git(dir, 'add', '.');
    git(dir, 'mv', 'b.txt', 'd.txt');
    writeFileSync(join(dir, 'c.txt'), 'changed\n');
    expect(await firstMessage('work', dir)).toContain(
      '<git_status>\nbranch: main\nuncommitted changes:\nM  a.txt\n M c.txt\nR  b.txt -> d.txt\n</git_status>',
    );
  }, 60_000);

  it('shows a submodule whose commit moved, and asks the submodule nothing', async () => {
    const dir = repository();
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', repository(), 'lib');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'lib');
    const marker = join(tempDir('planted-marker'), 'ran');
    execFileSync('/bin/sh', ['-c', plantScript(join(dir, '.git', 'modules', 'lib'), [marker])]);
    writeFileSync(join(dir, 'lib', 'a.txt'), 'changed\n');
    const unseen = 'not looked at: changes inside the submodule lib';
    expect(await firstMessage('code', dir)).toContain(`branch: main\nno uncommitted changes seen\n${unseen}\n`);
    expect(ranIn(marker)).toEqual([]);
    expect((await readChanges(withoutCheckpoints(dir), 'git')).heading).toContain(unseen);
    expect(ranIn(marker)).toEqual([]);
    git(join(dir, 'lib'), 'commit', '-q', '-a', '-m', 'newer');
    ranIn(marker);
    expect(await firstMessage('code', dir)).toContain(`uncommitted changes:\n M lib\n${unseen}\n`);
    expect(ranIn(marker)).toEqual([]);
    expect((await readChanges(withoutCheckpoints(dir), 'git')).patch).toContain('+Subproject commit');
    expect(ranIn(marker)).toEqual([]);
    // Else the test would show nothing.
    touch(join(dir, 'lib', 'a.txt'));
    git(dir, 'diff', 'HEAD');
    expect(ranIn(marker)).toContain('clean');
  }, 60_000);
});

describe('a submodule that names programs', () => {
  // git compares a submodule's files by a second git in there then, which hears nothing of how the first one was asked.
  it.each(['diff', 'log'])(
    'starts none for /diff when the project has git show submodules as a %s',
    async (form) => {
      const dir = repository();
      git(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', repository(), 'lib');
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', 'lib');
      git(dir, 'config', 'diff.submodule', form);
      writeFileSync(join(dir, 'lib', 'a.txt'), 'changed\n');
      git(join(dir, 'lib'), 'commit', '-q', '-a', '-m', 'newer');
      const marker = join(tempDir('planted-marker'), 'ran');
      execFileSync('/bin/sh', ['-c', plantScript(join(dir, '.git', 'modules', 'lib'), [marker])]);
      const { patch } = await readChanges(withoutCheckpoints(dir), 'git');
      expect(ranIn(marker)).toEqual([]);
      expect(patch).toContain('+Subproject commit');
      // Else the test would show nothing.
      if (form !== 'diff') return;
      git(dir, 'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', 'HEAD');
      expect(ranIn(marker)).toContain('external');
    },
    60_000,
  );
});

// The whole way: the planting is a command's, in the sandbox that auto mode runs it in.
describe.runIf(canStartSandbox)('a command in the sandbox that plants programs', () => {
  it('gets none of them started outside it', async () => {
    const dir = repository();
    // A PATH folder is closed to the sandbox, wherever it is.
    const closed = realTempDir('planted-closed');
    vi.stubEnv('PATH', `${process.env.PATH}:${closed}`);
    vi.stubEnv('SHELL', '/bin/sh');
    const marker = join(closed, 'ran');
    const planted = await new Promise<{ code: number | null; errors: string }>((resolve) => {
      const code = `${plantScript(join(dir, '.git'), [marker])}\necho direct >> '${marker}'`;
      const run = spawnSandboxed(code, { cwd: dir, sandbox: true });
      let errors = '';
      run.child.stderr.on('data', (text) => (errors += text));
      run.child.stdout.resume();
      run.onEnded((code) => resolve({ code, errors }));
    });
    expect(planted.errors).toMatch(/not permitted/i);
    expect(ranIn(marker)).toEqual([]);
    expect(readFileSync(join(dir, '.git', 'config'), 'utf8')).toContain('fsmonitor');

    touch(join(dir, 'a.txt'));
    for (const mode of ['code', 'work'] as const) expect(await firstMessage(mode, dir)).toContain('?? c.txt');
    listMentionPaths(dir);
    loadSettings(config(), dir);
    await gitGlance(dir, 30_000);
    expect(ranIn(marker)).toEqual([]);
    touch(join(dir, 'a.txt'));
    plainStatus(dir);
    expect(ranIn(marker)).toContain('clean');
  }, 60_000);
});
