import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorktree, finishWorktree } from '../src/git/worktree';
import { canSandbox } from '../src/sandbox';
import { realTempDir, tempDir } from './helpers';
import { git, plantScript, ranIn, repository, stubGitConfig, touch } from './planted-git';

/*
 * `quail code --worktree` has git fill a folder with files, which takes the programs that the project's git is set up
 * with: filters (git-lfs, git-crypt) and a post-checkout hook. A command in the sandbox can have planted others there,
 * so they run in a sandbox.
 */

let globalConfig = '';
/** Where the repositories are: the sandbox lets every command write in a temp folder, so they can't be in one. */
let place = '';
beforeEach(() => {
  globalConfig = stubGitConfig();
  vi.stubEnv('SHELL', '/bin/sh');
  place = mkdtempSync(join(__dirname, '.worktrees-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(place, { recursive: true, force: true });
});

/** A script at `file` that runs `lines`. */
function script(file: string, lines: string[]): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${lines.join('\n')}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** A folder of its own for a test. */
const folder = (name: string) => mkdtempSync(join(place, `${name}-`));

/** repository() with all its files committed. */
function clean(): string {
  const dir = repository(folder('repo'));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'second');
  return dir;
}

const read = (...path: string[]) => readFileSync(join(...path), 'utf8');

/**
 * Sets up filters that work as git-lfs does: a file is committed as a pointer, and what is in it lies in the
 * repository's own folder. One that can't read or write there fails, and git with it.
 */
function keepOutside(dir: string): void {
  const store = 'store="$(git rev-parse --path-format=absolute --git-common-dir)/lfs"';
  const tools = tempDir('filter');
  const save = script(join(tools, 'clean'), [
    'set -e',
    store,
    'mkdir -p "$store/tmp"',
    'cat > "$store/tmp/$$"',
    'sum=$(shasum "$store/tmp/$$" | cut -c1-40)',
    'mv "$store/tmp/$$" "$store/$sum"',
    'echo "$sum"',
  ]);
  const load = script(join(tools, 'smudge'), [
    'set -e',
    store,
    'read -r sum',
    'cp "$store/$sum" "$store/tmp/$$"',
    'cat "$store/tmp/$$"',
    'rm "$store/tmp/$$"',
  ]);
  git(dir, 'config', '--global', 'filter.outside.clean', save);
  git(dir, 'config', '--global', 'filter.outside.smudge', load);
  git(dir, 'config', '--global', 'filter.outside.required', 'true');
  writeFileSync(join(dir, '.gitattributes'), '*.bin filter=outside\n');
  writeFileSync(join(dir, 'big.bin'), 'a big file\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'big');
  expect(git(dir, 'show', 'HEAD:big.bin')).toMatch(/^[0-9a-f]{40}\n$/);
}

function hasGitLfs(): boolean {
  return spawnSync('git-lfs', ['version']).status === 0;
}

describe('a worktree whose files a program fills in', () => {
  it('has them as they are in the project, and is removed when nothing was done in it', () => {
    const dir = clean();
    keepOutside(dir);
    const w = createWorktree(dir, 'filled');
    expect(read(w.path, 'big.bin')).toBe('a big file\n');
    // git asks the filter again.
    touch(join(w.path, 'big.bin'));
    expect(finishWorktree(w)).toEqual({ removed: true, message: 'no changes — removed worktree quail/filled' });
    expect(existsSync(w.path)).toBe(false);
    expect(git(dir, 'branch', '--list', w.branch)).toBe('');
    expect(git(dir, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
  }, 60_000);

  it('has them too when quail was started in a linked worktree, and is kept with a change', () => {
    const dir = clean();
    keepOutside(dir);
    const linked = join(folder('linked'), 'feature');
    git(dir, 'worktree', 'add', '-q', '-b', 'feature', linked);
    const w = createWorktree(linked, 'filled');
    expect(w.path).toBe(join(linked, '.quail', 'worktrees', 'filled'));
    expect(read(w.path, 'big.bin')).toBe('a big file\n');
    writeFileSync(join(w.path, 'big.bin'), 'another big file\n');
    const done = finishWorktree(w);
    expect(done.removed).toBe(false);
    expect(done.message).toContain('worktree kept (uncommitted changes)');
    git(w.path, 'checkout', '-q', '--', 'big.bin');
    expect(finishWorktree(w).removed).toBe(true);
    expect(git(dir, 'branch', '--list', w.branch)).toBe('');
  }, 60_000);

  it.skipIf(!hasGitLfs())(
    'works with git-lfs, from the project and from a linked worktree',
    () => {
      vi.stubEnv('HOME', dirname(globalConfig));
      const dir = clean();
      git(dir, 'lfs', 'install');
      git(dir, 'lfs', 'track', '*.bin');
      writeFileSync(join(dir, 'big.bin'), 'a big file\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', 'big');
      expect(git(dir, 'show', 'HEAD:big.bin')).toContain('git-lfs');
      const linked = join(folder('linked'), 'feature');
      git(dir, 'worktree', 'add', '-q', '-b', 'feature', linked);
      for (const from of [dir, linked]) {
        const w = createWorktree(from, 'lfs');
        expect(read(w.path, 'big.bin')).toBe('a big file\n');
        touch(join(w.path, 'big.bin'));
        expect(finishWorktree(w)).toMatchObject({ removed: true });
      }
    },
    120_000,
  );

  it('gets what a post-checkout hook sets up, which runs in it', () => {
    const dir = clean();
    script(join(dir, '.git', 'hooks', 'post-checkout'), ['cat > set-up.txt <<END', '$PWD $1 $3', 'END']);
    const w = createWorktree(dir, 'hooked');
    expect(read(w.path, 'set-up.txt')).toBe(`${w.path} ${'0'.repeat(40)} 1\n`);
    const done = finishWorktree(w);
    expect(done.removed).toBe(false);
    expect(done.message).toContain('uncommitted changes');
  }, 60_000);

  it('gets the files that a partial clone left out', () => {
    const origin = clean();
    git(origin, 'config', 'uploadpack.allowFilter', 'true');
    const dir = join(folder('partial'), 'clone');
    git(origin, 'clone', '-q', '--no-checkout', '--filter=blob:none', `file://${origin}`, dir);
    const w = createWorktree(dir, 'partial');
    expect(read(w.path, 'a.txt')).toBe('one\n');
    expect(finishWorktree(w).removed).toBe(true);
  }, 60_000);

  it('says why when a program fails, without the words it was started with', () => {
    const dir = clean();
    script(join(dir, '.git', 'hooks', 'post-checkout'), ['echo "the hook has no luck" >&2', 'exit 3']);
    let message = '';
    try {
      createWorktree(dir, 'unlucky');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^git couldn't make the worktree: the hook has no luck/);
    expect(message).not.toContain('sandbox-exec');
  }, 60_000);
});

describe('a worktree on exit', () => {
  it('is not called removed when git would not remove it', () => {
    const dir = clean();
    const w = createWorktree(dir, 'locked');
    git(dir, 'worktree', 'lock', w.path);
    const done = finishWorktree(w);
    expect(existsSync(w.path)).toBe(true);
    expect(done.removed).toBe(false);
    expect(done.message).toMatch(/^worktree kept at .*locked/);
  }, 60_000);

  it('does not name a branch as left over that the session deleted itself', () => {
    const dir = clean();
    const w = createWorktree(dir, 'gone');
    git(w.path, 'switch', '-q', '--detach');
    git(w.path, 'branch', '-q', '-D', w.branch);
    expect(finishWorktree(w)).toEqual({ removed: true, message: 'no changes — removed worktree quail/gone' });
  });

  it('is kept with a new file, also when git is set up not to show new files', () => {
    const dir = clean();
    git(dir, 'config', 'status.showUntrackedFiles', 'no');
    const w = createWorktree(dir, 'new-file');
    writeFileSync(join(w.path, 'new.txt'), 'the only copy\n');
    const done = finishWorktree(w);
    expect(existsSync(join(w.path, 'new.txt'))).toBe(true);
    expect(done).toMatchObject({ removed: false, message: expect.stringContaining('uncommitted changes') });
  }, 60_000);

  it('is kept with a change in a submodule, also when git is set up not to show those', () => {
    const dir = clean();
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', clean(), 'lib');
    git(dir, 'commit', '-q', '-m', 'lib');
    git(dir, 'config', 'diff.ignoreSubmodules', 'all');
    const w = createWorktree(dir, 'sub');
    git(w.path, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
    writeFileSync(join(w.path, 'lib', 'a.txt'), 'the only copy\n');
    const done = finishWorktree(w);
    expect(read(w.path, 'lib', 'a.txt')).toBe('the only copy\n');
    expect(done).toMatchObject({ removed: false, message: expect.stringContaining('uncommitted changes') });
    // git removes no worktree with a submodule in it, changed or not.
    git(join(w.path, 'lib'), 'checkout', '-q', '--', '.');
    expect(finishWorktree(w)).toMatchObject({ removed: false, message: expect.stringMatching(/submodules/) });
    expect(existsSync(join(w.path, 'lib', 'a.txt'))).toBe(true);
  }, 60_000);

  it('is kept when git could not look at its files', () => {
    const dir = clean();
    keepOutside(dir);
    const w = createWorktree(dir, 'broken');
    git(dir, 'config', '--global', 'filter.outside.clean', 'exit 1');
    touch(join(w.path, 'big.bin'));
    const done = finishWorktree(w);
    expect(done.removed).toBe(false);
    expect(done.message).toMatch(/couldn't check it for changes/);
    expect(done.message).not.toContain('sandbox-exec');
  }, 60_000);

  it("is judged by the project's own repository, whatever is in the place of its .git", () => {
    const dir = clean();
    const w = createWorktree(dir, 'swapped');
    writeFileSync(join(w.path, 'a.txt'), 'the only copy\n');
    // A repository that has all of it, and in which nothing is ahead.
    rmSync(join(w.path, '.git'));
    git(w.path, 'init', '-q');
    git(w.path, 'add', '.');
    git(w.path, 'commit', '-q', '-m', 'all of it');
    git(w.path, 'branch', '-q', w.branch);
    const done = finishWorktree({ ...w, base: git(w.path, 'rev-parse', 'HEAD').trim() });
    expect(done.removed).toBe(false);
    expect(read(w.path, 'a.txt')).toBe('the only copy\n');
  }, 60_000);
});

describe.runIf(canSandbox)('a program that was planted', () => {
  /** What it writes where any command may, and in a folder that is closed to the sandbox. */
  let open: string;
  let closed: string;
  beforeEach(() => {
    open = join(tempDir('planted-open'), 'ran');
    closed = join(folder('closed'), 'ran');
  });

  const plant = (gitDir: string) =>
    execFileSync('/bin/sh', ['-c', plantScript(gitDir, [open, closed])], { stdio: ['ignore', 'pipe', 'pipe'] });

  it('runs in the sandbox when the worktree is made and when it goes', () => {
    const dir = clean();
    plant(join(dir, '.git'));
    const w = createWorktree(dir, 'planted');
    expect(read(w.path, 'a.txt')).toBe('one\n');
    expect(ranIn(open)).toEqual(expect.arrayContaining(['smudge', 'hook post-checkout']));
    expect(ranIn(closed)).toEqual([]);
    touch(join(w.path, 'a.txt'));
    expect(finishWorktree(w).removed).toBe(true);
    expect(ranIn(open)).toContain('clean');
    expect(ranIn(closed)).toEqual([]);
    // Nor for the branch, which quail makes and deletes outside the sandbox.
    expect(git(dir, '-c', 'core.hooksPath=/dev/null', 'branch', '--list', w.branch)).toBe('');
  }, 60_000);

  it('runs in the sandbox from a repository that a file in the place of .git leads to', () => {
    const dir = clean();
    renameSync(join(dir, '.git'), join(dir, 'other'));
    writeFileSync(join(dir, '.git'), 'gitdir: other\n');
    plant(join(dir, 'other'));
    const w = createWorktree(dir, 'planted');
    expect(ranIn(open)).toContain('smudge');
    finishWorktree(w);
    expect(ranIn(closed)).toEqual([]);
  }, 60_000);

  it('does not run at all from a repository that the session put in the place of the worktree’s own', () => {
    const dir = clean();
    const w = createWorktree(dir, 'session');
    git(w.path, 'init', '-q', '--separate-git-dir', join(w.path, 'planted'), 'elsewhere');
    plant(join(w.path, 'planted'));
    writeFileSync(join(w.path, '.git'), 'gitdir: planted\n');
    touch(join(w.path, 'a.txt'));
    const done = finishWorktree(w);
    expect(done).toMatchObject({ removed: false, message: expect.stringContaining('uncommitted changes') });
    expect(ranIn(closed)).toEqual([]);
    expect(ranIn(open)).toEqual([]);
  }, 60_000);

  // A command in a worktree can't write the repository's own folder, and what runs there runs for the whole project.
  it("can't change what the project's git runs, when the owner's config names a program of the worktree", () => {
    const dir = clean();
    script(join(dir, 'tools', 'clean'), ['exec cat']);
    writeFileSync(join(dir, '.gitattributes'), '*.txt filter=own\n');
    git(dir, 'config', 'filter.own.clean', './tools/clean');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'tools');
    const w = createWorktree(dir, 'relative');
    const own = join(dir, '.git');
    const before = [read(own, 'config'), readdirSync(own).sort(), readdirSync(join(own, 'hooks')).sort()];
    script(join(w.path, 'tools', 'clean'), [
      `echo ran >> '${open}'`,
      `echo '[alias] x = y' >> '${own}/config'`,
      ...['hooks/pre-commit', 'commondir', 'config.worktree', 'info/attributes', 'worktrees/other', 'refs/heads/x'].map(
        (file) => `echo planted >> '${own}/${file}'`,
      ),
      `mv '${own}/worktrees' '${own}/gone'`,
      'exec cat',
    ]);
    touch(join(w.path, 'a.txt'));
    expect(finishWorktree(w).removed).toBe(false);
    expect(ranIn(open)).toEqual(['ran']);
    expect([read(own, 'config'), readdirSync(own).sort(), readdirSync(join(own, 'hooks')).sort()]).toEqual(before);
    expect(existsSync(join(own, 'info', 'attributes'))).toBe(false);
    expect(readdirSync(join(own, 'worktrees'))).toEqual(['relative']);
    expect(git(dir, 'branch', '--list', 'x')).toBe('');
  }, 60_000);

  it("isn't let out by a link in the place of a folder that git may write", () => {
    const outside = dirname(closed);
    const said = (f: () => unknown) => {
      try {
        return JSON.stringify(f());
      } catch (e) {
        return (e as Error).message;
      }
    };
    for (const link of ['.git/lfs', '.git/worktrees', '.quail/worktrees', '.quail']) {
      const dir = clean();
      plant(join(dir, '.git'));
      mkdirSync(join(dir, '.quail'));
      rmSync(join(dir, link), { recursive: true, force: true });
      symlinkSync(outside, join(dir, link));
      expect(
        said(() => createWorktree(dir, 'led')),
        link,
      ).toMatch(/(?:led|worktrees|lfs) is a link, or lies in a folder/);
      expect(readdirSync(outside), link).toEqual([]);
    }
    const dir = clean();
    const w = createWorktree(dir, 'led');
    plant(join(dir, '.git'));
    renameSync(w.path, join(dir, 'moved'));
    symlinkSync(outside, w.path);
    expect(said(() => finishWorktree(w))).toMatch(/worktree kept at .*is a link/);
    expect(ranIn(closed)).toEqual([]);
    expect(existsSync(join(dir, 'moved', 'a.txt'))).toBe(true);
  }, 60_000);

  it('runs in the sandbox that quail itself is in, when there is one', async () => {
    const quail = join(realTempDir('inner-quail'), 'worktree.mjs');
    await build({
      entryPoints: [join(__dirname, 'fixtures', 'inner-worktree.ts')],
      outfile: quail,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'error',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    });
    const { spawnSandboxed } = await import('../src/sandbox');
    const dir = clean();
    plant(join(dir, '.git'));
    const run = spawnSandboxed(`'${process.execPath}' '${quail}' '${dir}'`, { cwd: dir, sandbox: true });
    let output = '';
    run.child.stdout.on('data', (text) => (output += text));
    run.child.stderr.on('data', (text) => (output += text));
    await new Promise<void>((resolve) => run.onEnded(() => resolve()));
    expect(output).toContain('one\n{"removed":true');
    expect(ranIn(open)).toContain('smudge');
    expect(ranIn(closed)).toEqual([]);
  }, 60_000);
});

describe('a config that git cannot be asked with', () => {
  it('makes no worktree, and keeps the one there is', () => {
    const dir = clean();
    const w = createWorktree(dir, 'kept');
    // quail can't hand this name back to git, and git deletes no branch while a filter or hook may run.
    appendFileSync(join(dir, '.git', 'config'), '[filter "\xff"]\n\tclean = cat\n', 'latin1');
    expect(() => createWorktree(dir, 'second')).toThrow(/git couldn't make the worktree/);
    expect(existsSync(w.path)).toBe(true);
  }, 60_000);
});
