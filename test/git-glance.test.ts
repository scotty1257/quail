import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type GitGlance, gitGlance, gitGlances } from '../src/git/glance';
import { realTempDir, tempDir } from './helpers';

/** Room for a loaded machine: only the tests of the time limit itself are about the two seconds. */
const PATIENT_MS = 30_000;
const glance = (folder: string) => gitGlance(folder, PATIENT_MS);

/** The owner's own git config, in a file of the test's. */
let globalConfig = '';
beforeEach(() => {
  globalConfig = join(tempDir('glance-cfg'), 'gitconfig');
  writeFileSync(globalConfig, '[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
});
afterEach(() => vi.unstubAllEnvs());

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 });

/** A repository on main with `files` committed. */
function repo(files: Record<string, string> = { 'a.txt': 'one\n' }): string {
  const dir = realTempDir('glance');
  git(dir, 'init', '-q');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

/**
 * Has git look into the file again: its time says it may have changed, while its words are the same. Each time is a
 * second of its own, as git compares no more than the seconds.
 */
const touch = (file: string) => utimesSync(file, new Date(), new Date(Date.UTC(2026, 0, 1, 0, 0, touches++)));
let touches = 0;

describe('what git says of a folder', () => {
  it('is the branch, and how many files are changed, staged or untracked', async () => {
    const dir = repo({ 'a.txt': 'one\n', 'b.txt': 'two\n', 'c.txt': 'three\n' });
    expect(await glance(dir)).toEqual<GitGlance>({ branch: 'main', changed: 0 });
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    writeFileSync(join(dir, 'b.txt'), 'staged\n');
    git(dir, 'add', 'b.txt');
    rmSync(join(dir, 'c.txt'));
    writeFileSync(join(dir, 'new\nline ? 1.txt'), 'untracked\n');
    git(dir, 'switch', '-q', '-c', 'feature/cards');
    expect(await glance(dir)).toEqual({ branch: 'feature/cards', changed: 4 });
  });

  it('counts a file that is staged and then changed again once, and a renamed one as the two that it is', async () => {
    const dir = repo({ 'a.txt': 'one\n', 'b.txt': 'a text that is long enough to be found again\n' });
    writeFileSync(join(dir, 'a.txt'), 'staged\n');
    git(dir, 'add', 'a.txt');
    writeFileSync(join(dir, 'a.txt'), 'and changed\n');
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 1 });
    git(dir, 'mv', 'b.txt', 'c.txt');
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 3 });
  });

  it('has the branch of a new repository with no commit', async () => {
    const dir = realTempDir('glance');
    git(dir, 'init', '-q');
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 1 });
  });

  it('has no branch when the head is detached', async () => {
    const dir = repo();
    git(dir, 'checkout', '-q', '--detach');
    expect(await glance(dir)).toEqual({ changed: 0 });
  });

  it('counts what is changed in that very folder alone, when it is one below the top of its repository', async () => {
    const dir = repo();
    // The first name, read as a pattern, fits the second.
    for (const name of ['we[b]', 'web', 'deep']) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, 'page.txt'), 'one\n');
    }
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'pages');
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    writeFileSync(join(dir, 'web', 'page.txt'), 'changed\n');
    writeFileSync(join(dir, 'web', 'new.txt'), 'new\n');
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 3 });
    expect(await glance(join(dir, 'web'))).toEqual({ branch: 'main', changed: 2 });
    expect(await glance(join(dir, 'we[b]'))).toEqual({ branch: 'main', changed: 0 });
    const link = join(tempDir('glance-link'), 'link');
    symlinkSync(join(dir, 'web'), link);
    expect(await glance(link)).toEqual({ branch: 'main', changed: 2 });
    rmSync(join(dir, 'deep', 'page.txt'));
    expect(await glance(join(dir, 'deep'))).toEqual({ branch: 'main', changed: 1 });
  });

  it('is nothing for a folder that the repository above it keeps nothing of: new, ignored or empty', async () => {
    // As with a home folder that keeps its dotfiles in git.
    const home = repo();
    writeFileSync(join(home, '.gitignore'), 'ignored/\n');
    git(home, 'add', '.');
    git(home, 'commit', '-q', '-m', 'ignore');
    for (const folder of ['ignored', 'new', 'empty']) mkdirSync(join(home, folder, 'below'), { recursive: true });
    for (const folder of ['ignored', 'new']) writeFileSync(join(home, folder, 'below', 'a.txt'), 'one\n');
    for (const folder of ['ignored', 'new', 'empty', 'new/below', 'ignored/below'])
      expect(await glance(join(home, folder)), folder).toBeUndefined();
    expect(await glance(home)).toEqual({ branch: 'main', changed: 1 });
    // One that was added is kept, whatever .gitignore says.
    git(home, 'add', '--force', 'ignored/below/a.txt');
    expect(await glance(join(home, 'ignored'))).toEqual({ branch: 'main', changed: 1 });
  });

  it('is nothing for a folder in no repository, a folder that is gone, a file and a relative path', async () => {
    const dir = tempDir('glance-none');
    writeFileSync(join(dir, 'file'), '');
    expect(await glance(dir)).toBeUndefined();
    expect(await glance(join(dir, 'gone'))).toBeUndefined();
    expect(await glance(join(dir, 'file'))).toBeUndefined();
    // Both would be answered from quail's own folder, which is a repository here.
    expect(await glance('')).toBeUndefined();
    expect(await glance('.')).toBeUndefined();
  });

  it('is nothing for a repository whose config git cannot read', async () => {
    const dir = repo();
    writeFileSync(join(dir, '.git', 'config'), '[core\n');
    expect(await glance(dir)).toBeUndefined();
  });

  it('leaves the index as it was, and takes no lock', async () => {
    const dir = repo();
    touch(join(dir, 'a.txt'));
    const index = readFileSync(join(dir, '.git', 'index'));
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    expect(readFileSync(join(dir, '.git', 'index'))).toEqual(index);
    // Another git at work in the repository holds the lock.
    writeFileSync(join(dir, '.git', 'index.lock'), '');
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    rmSync(join(dir, '.git', 'index.lock'));
    git(dir, 'status');
    expect(readFileSync(join(dir, '.git', 'index'))).not.toEqual(index);
  });

  it('keeps to your own git config for its ignored files, and runs none of its filters either', async () => {
    const dir = repo();
    const ignored = join(tempDir('glance-ignore'), 'ignore');
    writeFileSync(ignored, '.DS_Store\n');
    const { file, ran } = program();
    git(dir, 'config', '--global', 'core.excludesFile', ignored);
    git(dir, 'config', '--global', 'filter.own.clean', file);
    git(dir, 'config', '--global', 'filter.own.required', 'true');
    writeFileSync(join(dir, '.git', 'info', 'attributes'), '*.txt filter=own\n');
    writeFileSync(join(dir, '.DS_Store'), '');
    touch(join(dir, 'a.txt'));
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    expect(ran()).toBe(false);
    plainStatus(dir);
    expect(ran()).toBe(true);
  });

  it('is nothing when the config has the repository keep its files outside the folder', async () => {
    const dir = repo();
    const outside = realTempDir('glance-outside');
    writeFileSync(join(outside, 'secret.txt'), 'one\n');
    git(dir, 'config', 'core.worktree', outside);
    expect(await glance(dir)).toBeUndefined();
    // One that names the folder itself, as a submodule's does, is as good as none.
    git(dir, 'config', 'core.worktree', dir);
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
  });

  it('answers for the folder, whatever repository the environment quail was started in names', async () => {
    const dir = repo();
    const other = repo({ 'x.txt': 'x\n' });
    git(other, 'switch', '-q', '-c', 'other');
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    vi.stubEnv('GIT_INDEX_FILE', join(other, '.git', 'index'));
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
  });
});

/** A program that says it ran, by a file it makes, and then passes on what it is given, as a filter has to. */
function program(then = 'exec cat'): { file: string; ran: () => boolean } {
  const dir = tempDir('glance-program');
  const marker = join(dir, 'RAN');
  const file = join(dir, 'run.sh');
  writeFileSync(file, `#!/bin/sh\ntouch '${marker}'\n${then}\n`);
  chmodSync(file, 0o755);
  return {
    file,
    ran: () => {
      const did = existsSync(marker);
      rmSync(marker, { force: true });
      return did;
    },
  };
}

/** Puts a script in the place of git, made from the real one's path. */
function gitThrough(script: (real: string) => string): void {
  const bin = tempDir('glance-bin');
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${script(`'${real}'`)}\n`);
  chmodSync(join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
}

/** Runs the owner's own `git status`, to show that the program would have run; what git makes of it is no matter. */
function plainStatus(cwd: string): void {
  try {
    git(cwd, 'status');
  } catch {}
}

describe('a repository that has git run a program', () => {
  /** A repository with a committed file that git has to read again, whose .gitattributes name the filter `name`. */
  function filtered(name = 'x', from: '.gitattributes' | 'info' = '.gitattributes'): string {
    const line = `*.txt filter=${name}\n`;
    const dir = repo({ 'a.txt': 'one\n', ...(from === '.gitattributes' && { '.gitattributes': line }) });
    if (from === 'info') writeFileSync(join(dir, '.git', 'info', 'attributes'), line);
    touch(join(dir, 'a.txt'));
    return dir;
  }

  it('does not run its fsmonitor', async () => {
    const dir = repo();
    const { file, ran } = program('exit 1');
    git(dir, 'config', 'core.fsmonitor', file);
    writeFileSync(join(dir, 'b.txt'), 'new\n');
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 1 });
    expect(ran()).toBe(false);
    plainStatus(dir);
    expect(ran()).toBe(true);
  });

  it.each([
    ['clean', '.gitattributes'],
    ['clean', 'info'],
    ['process', '.gitattributes'],
    ['process', 'info'],
  ] as const)('does not run a required %s filter that %s names', async (kind, from) => {
    const dir = filtered('x', from);
    const { file, ran } = program();
    git(dir, 'config', `filter.x.${kind}`, file);
    git(dir, 'config', 'filter.x.required', 'true');
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    expect(ran()).toBe(false);
    plainStatus(dir);
    expect(ran()).toBe(true);
  });

  // `git -c filter.a=b.clean=` would set `filter.a`: it splits at the first `=`.
  // And a regular expression's `.` fits none of the line ends of Unicode, two of which git takes in a name.
  it.each([
    ...['a=b', 'a.b', 'Ab', 'é\u202e"\\', '.', '..clean', 'x.clean', '\u0085', '\ufeff', '😀'],
    ...['a\u2028b', 'a\u2029b', '\u2028', '\u2029.\u2028'],
  ])('does not run the filter called %j', async (name) => {
    const dir = filtered(name, 'info');
    const { file, ran } = program();
    git(dir, 'config', `filter.${name}.clean`, file);
    // No attribute can name this one, but git has to take it back from quail like the others.
    git(dir, 'config', 'filter.two words.clean', file);
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    expect(ran()).toBe(false);
    plainStatus(dir);
    expect(ran()).toBe(true);
  });

  /** Adds to the repository's config as bytes, one for each character, which `git config` would not all take. */
  const configure = (dir: string, text: string) => appendFileSync(join(dir, '.git', 'config'), text, 'latin1');

  // Read as UTF-8 text, the byte 0xFF turns into another name, and emptying that one leaves the real one to run.
  it.each(['clean', 'process'])('does not run a %s filter whose name is no text', async (kind) => {
    const dir = repo();
    writeFileSync(join(dir, '.git', 'info', 'attributes'), '*.txt filter=\xff\n', 'latin1');
    touch(join(dir, 'a.txt'));
    const { file, ran } = program();
    configure(dir, `[filter "\xff"]\n\t${kind} = "${file}"\n`);
    expect(await glance(dir)).toBeUndefined();
    expect(ran()).toBe(false);
    plainStatus(dir);
    expect(ran()).toBe(true);
  });

  it('does not run a filter whose name git cuts short at a NUL', async () => {
    const dir = filtered();
    const { file, ran } = program();
    configure(dir, `[filter "x.clean\0y"]\n\tother = "${file}"\n`);
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    expect(ran()).toBe(false);
    plainStatus(dir);
    expect(ran()).toBe(true);
  });

  it('does not run a filter among more of them than quail can hand back to git', async () => {
    const dir = filtered();
    const { file, ran } = program();
    const many = Array.from({ length: 700 }, (_, i) => `[filter "${'n'.repeat(1500)}${i}"]\n\tclean = cat\n`);
    configure(dir, `[filter "x"]\n\tclean = "${file}"\n${many.join('')}`);
    expect(await glance(dir)).toBeUndefined();
    expect(ran()).toBe(false);
    plainStatus(dir);
    expect(ran()).toBe(true);
  });

  it('does not run a filter with no name', async () => {
    const dir = filtered('');
    const { file, ran } = program();
    writeFileSync(join(dir, '.git', 'config'), `${read(dir, '.git/config')}[filter ""]\n\tclean = "${file}"\n`);
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    expect(ran()).toBe(false);
    plainStatus(dir);
    expect(ran()).toBe(true);
  });

  it('does not run a filter from a file its config includes, or from the config of one worktree', async () => {
    const included = filtered();
    const { file, ran } = program();
    writeFileSync(join(included, '.git', 'more'), `[FILTER "x"]\n\tClean = "${file}"\n`);
    git(included, 'config', 'include.path', 'more');
    const worktree = filtered();
    git(worktree, 'config', 'extensions.worktreeConfig', 'true');
    git(worktree, 'config', '--worktree', 'filter.x.clean', file);
    for (const dir of [included, worktree]) {
      expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
      expect(ran()).toBe(false);
      plainStatus(dir);
      expect(ran()).toBe(true);
    }
  });

  it('does not run its own command under the name of a filter of yours', async () => {
    const dir = filtered('lfs');
    const yours = program();
    const its = program();
    git(dir, 'config', '--global', 'filter.lfs.process', yours.file);
    git(dir, 'config', '--global', 'filter.lfs.clean', yours.file);
    git(dir, 'config', '--global', 'filter.lfs.required', 'true');
    git(dir, 'config', 'filter.lfs.process', its.file);
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    expect(its.ran()).toBe(false);
    plainStatus(dir);
    expect(its.ran()).toBe(true);
  });

  it('does not run a hook, from its folder or from its config', async () => {
    const dir = repo();
    const hook = program('exit 0');
    const configured = program('exit 0');
    mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
    symlinkSync(hook.file, join(dir, '.git', 'hooks', 'post-index-change'));
    git(dir, 'config', 'hook.x.event', 'post-index-change');
    git(dir, 'config', 'hook.x.command', configured.file);
    hook.ran();
    configured.ran();
    touch(join(dir, 'a.txt'));
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    expect(hook.ran()).toBe(false);
    expect(configured.ran()).toBe(false);
    plainStatus(dir);
    expect(hook.ran()).toBe(true);
  });

  // GIT_NO_LAZY_FETCH came with git 2.45, and the server's git is 2.39.
  it.each(['this git', 'a git that knows no GIT_NO_LAZY_FETCH'])(
    'has %s fetch nothing that a partial clone left out',
    async (which) => {
      const dir = repo();
      const { file, ran } = program('exit 1');
      const tree = git(dir, 'rev-parse', 'HEAD^{tree}').trim();
      git(dir, 'config', 'core.repositoryFormatVersion', '1');
      git(dir, 'config', 'extensions.partialClone', 'origin');
      git(dir, 'config', 'remote.origin.promisor', 'true');
      git(dir, 'config', 'remote.origin.url', repo());
      git(dir, 'config', 'remote.origin.uploadpack', file);
      rmSync(join(dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
      if (which !== 'this git') gitThrough((real) => `unset GIT_NO_LAZY_FETCH\nexec ${real} "$@"`);
      // What is staged can't be told without the commit's tree, so there is no line rather than a wrong one.
      expect(await glance(dir)).toBeUndefined();
      expect(ran()).toBe(false);
      plainStatus(dir);
      expect(ran()).toBe(true);
    },
  );

  it("neither counts a submodule's changes nor asks the submodule, whose config is its own", async () => {
    const dir = repo();
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', repo({ 'lib.txt': 'lib\n' }), 'lib');
    git(dir, 'commit', '-q', '-m', 'lib');
    const { file, ran } = program('exit 1');
    git(join(dir, 'lib'), 'config', 'core.fsmonitor', file);
    writeFileSync(join(dir, 'lib', 'lib.txt'), 'changed\n');
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    git(join(dir, 'lib'), 'commit', '-q', '-a', '-m', 'newer');
    ran();
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    expect(ran()).toBe(false);
    plainStatus(dir);
    expect(ran()).toBe(true);
  });

  // git-lfs writes hooks and objects, and goes by the repository's config for where: core.hooksPath, lfs.storage.
  it.skipIf(!hasGitLfs())('does not have your git-lfs write anything, or run an extension', async () => {
    const { file, ran } = program();
    for (const [key, value] of [
      ['clean', 'git-lfs clean -- %f'],
      ['process', 'git-lfs filter-process'],
      ['required', 'true'],
    ])
      git('/', 'config', '--global', `filter.lfs.${key}`, value);
    const dir = repo({ '.gitattributes': '*.bin filter=lfs\n', 'big.bin': 'big\n', 'a.txt': 'one\n' });
    const elsewhere = tempDir('glance-hooks');
    git(dir, 'config', 'core.hooksPath', join(elsewhere, 'hooks'));
    git(dir, 'config', 'lfs.storage', join(elsewhere, 'objects'));
    git(dir, 'config', 'lfs.extension.x.clean', file);
    git(dir, 'config', 'lfs.extension.x.smudge', 'cat');
    git(dir, 'config', 'lfs.extension.x.priority', '0');
    touch(join(dir, 'big.bin'));
    const config = read(dir, '.git/config');
    // git finds the file itself where git-lfs left a pointer to it, and can't tell that it is the same one.
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 1 });
    expect(ran()).toBe(false);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(read(dir, '.git/config')).toBe(config);
    plainStatus(dir);
    expect(ran()).toBe(true);
    expect(readdirSync(elsewhere)).not.toEqual([]);
  });

  it.each([
    ['many megabytes', 100_000, 'x'],
    ['a thousand filters', 1000, 'filter'],
  ])('makes nothing of a config of %s, which would hold quail itself up', async (_, length, section) => {
    const dir = repo();
    configure(dir, Array.from({ length }, (_, i) => `[${section} "name-${i}"]\n\tclean = cat\n`).join(''));
    const asked = watchedCommands();
    expect(await glance(dir)).toBeUndefined();
    // The listing alone.
    expect(asked()).toHaveLength(1);
  });

  it('still answers for a config with hundreds of branches and a few filters', async () => {
    const dir = repo();
    const branches = Array.from({ length: 800 }, (_, i) => `[branch "topic/${i}"]\n\tremote = origin\n`);
    configure(dir, `${branches.join('')}[filter "a"]\n\tclean = cat\n[filter "b"]\n\tclean = cat\n`);
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
  });

  /** Has git say what it was asked. Gives the lines so far. */
  function watchedCommands(): () => string[] {
    const log = join(tempDir('glance-log'), 'log');
    writeFileSync(log, '');
    gitThrough((real) => `echo "$*" >> '${log}'\nexec ${real} "$@"`);
    return () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  }
});

const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');

function hasGitLfs(): boolean {
  try {
    execFileSync('git-lfs', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('a repository git is slow in', () => {
  /** A repository git never finishes with: it waits for someone to write to its .gitignore. */
  function stuck(): string {
    const dir = repo();
    execFileSync('mkfifo', [join(dir, '.gitignore')]);
    return dir;
  }

  it('is given up after two seconds, while the others are answered', async () => {
    const started = Date.now();
    const slow = gitGlance(stuck());
    const first = await Promise.race([slow.then(() => 'slow'), glance(repo()).then((g) => g?.branch)]);
    expect(first).toBe('main');
    expect(await slow).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  });

  it('is stopped, not left behind', async () => {
    const dir = stuck();
    expect(await gitGlance(dir, 300)).toBeUndefined();
    await vi.waitFor(() => expect(gitsIn(dir)).toEqual([]), 5000);
  });

  it('is stopped in a way that no git can put off', async () => {
    const dir = repo();
    gitThrough(() => `trap '' TERM\nwhile :; do sleep 0.05; done # "$@"`);
    expect(await gitGlance(dir, 300)).toBeUndefined();
    await vi.waitFor(() => expect(gitsIn(dir)).toEqual([]), 5000);
  });

  /** `count` folders that are all the same repository, each under a name of its own. */
  function namesFor(dir: string, count: number): string[] {
    const names = tempDir('glance-names');
    return Array.from({ length: count }, (_, i) => {
      symlinkSync(dir, join(names, `n${i}`));
      return join(names, `n${i}`);
    });
  }

  /** Has git say when it starts and ends, and take `seconds` longer. Gives the lines it has written so far. */
  function watched(seconds: number): () => string[] {
    const log = join(tempDir('glance-log'), 'log');
    writeFileSync(log, '');
    gitThrough(
      (real) =>
        `echo "start $*" >> '${log}'\nsleep ${seconds}\n${real} "$@"\ncode=$?\necho end >> '${log}'\nexit $code`,
    );
    return () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  }

  it('is one of four at most that git looks at at once', async () => {
    const names = namesFor(repo(), 12);
    const lines = watched(0.05);
    const all = await Promise.all(names.map(glance));
    expect(all).toEqual(all.map(() => ({ branch: 'main', changed: 0 })));
    let now = 0;
    const atOnce = lines().map((line) => {
      now += line.startsWith('start') ? 1 : -1;
      return now;
    });
    expect(Math.max(...atOnce)).toBeLessThanOrEqual(4);
    expect(Math.max(...atOnce)).toBeGreaterThan(1);
  });

  it('is looked at once for all who ask meanwhile, and again for who asks later', async () => {
    const dir = repo();
    const lines = watched(0.05);
    const started = () => lines().filter((line) => line.startsWith('start')).length;
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 0 });
    const once = started();
    const main = { branch: 'main', changed: 0 };
    expect(await Promise.all([glance(dir), gitGlances([dir, dir], PATIENT_MS), glance(dir)])).toEqual([
      main,
      [main, main],
      main,
    ]);
    expect(started()).toBe(2 * once);
    writeFileSync(join(dir, 'b.txt'), 'new\n');
    expect(await glance(dir)).toEqual({ branch: 'main', changed: 1 });
  });

  it('holds a whole answer up for so long only, and what still waits then is never looked at', async () => {
    const stuckOnes = namesFor(stuck(), 12);
    const fine = repo();
    const log = join(tempDir('glance-log'), 'log');
    // `exec`, so that what stops it stops git.
    gitThrough((real) => `echo "$*" >> '${log}'\nexec ${real} "$@"`);
    const asked = Date.now();
    const answer = gitGlances([fine, undefined, ...stuckOnes], 1000);
    // Behind all of them: one that asks for a folder of its own, as projects.list does.
    const behind = glance(repo({ 'b.txt': 'two\n' }));
    expect(await answer).toEqual([{ branch: 'main', changed: 0 }, undefined, ...stuckOnes.map(() => undefined)]);
    // Two seconds for each four of the twelve, were they all waited for.
    expect(Date.now() - asked).toBeLessThan(1900);
    expect(await behind).toEqual({ branch: 'main', changed: 0 });
    const started = readFileSync(log, 'utf8');
    expect(stuckOnes.filter((name) => started.includes(`${name} `))).toHaveLength(4);
    // Nobody waits for those four either.
    await vi.waitFor(() => expect(stuckOnes.flatMap(gitsIn)).toEqual([]), 1500);
  });

  it('is still looked at for another who asked, when an answer that has it too is given up', async () => {
    const dir = repo();
    watched(0.2);
    const patient = glance(dir);
    expect(await gitGlances([dir], 50)).toEqual([undefined]);
    // It joins the look that goes on.
    expect(await Promise.all([patient, glance(dir)])).toEqual([
      { branch: 'main', changed: 0 },
      { branch: 'main', changed: 0 },
    ]);
  });
});

/** The command lines of the running programs that name `dir`. */
function gitsIn(dir: string): string[] {
  const all = execFileSync('ps', ['-Ao', 'command='], { encoding: 'utf8' });
  return all.split('\n').filter((line) => line.includes(dir));
}
