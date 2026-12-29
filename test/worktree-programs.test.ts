import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createWorktree, finishWorktree } from '../src/git/worktree';
import { gitThrough, realTempDir, tempDir } from './helpers';
import { canStartSandbox } from './own-sandbox';
import { git, plantScript, ranIn, repository, stubGitConfig, touch, withoutEventSwitch } from './planted-git';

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

/** repository() with all its files committed, in a folder with this in its name. */
function clean(name = 'repo'): string {
  const dir = repository(folder(name));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'second');
  return dir;
}

const read = (...path: string[]) => readFileSync(join(...path), 'utf8');

/**
 * Sets up filters that work as git-lfs does: a file is committed as a pointer, and what is in it lies in the
 * repository's own folder, or in the one that lfs.storage names. One that can't read or write there fails, and git
 * with it.
 */
function keepOutside(dir: string): void {
  const own = '"$(git rev-parse --path-format=absolute --git-common-dir)/lfs"';
  const store = `store="$(git config lfs.storage)" || store=${own}`;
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

describe('a worktree that is opened again by its name', () => {
  it('is found by the name in other letters, on a disk that takes them for the same', () => {
    const dir = clean();
    const w = createWorktree(dir, 'Fix');
    if (!existsSync(join(dir, '.quail', 'worktrees', 'fix'))) return;
    expect(createWorktree(dir, 'fix')).toEqual(w);
    expect(finishWorktree(createWorktree(dir, 'FIX')).removed).toBe(true);
    expect(git(dir, 'branch', '--list', 'quail/*')).toBe('');
  }, 60_000);

  it('is not opened when its name is a link to another repository', () => {
    const dir = clean();
    const other = clean();
    mkdirSync(join(dir, '.quail', 'worktrees'), { recursive: true });
    symlinkSync(other, join(dir, '.quail', 'worktrees', 'led'));
    expect(() => createWorktree(dir, 'led')).toThrow(
      /^--worktree can't be used in \S+: \S+\/led is a link\. quail writes nothing/,
    );
  }, 60_000);

  /** A repository with a committed folder sub/deep. */
  function withFolders(): string {
    const dir = clean();
    mkdirSync(join(dir, 'sub', 'deep'), { recursive: true });
    writeFileSync(join(dir, 'sub', 'deep', 'x.txt'), 'x\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'folders');
    return dir;
  }

  // Only the sandbox keeps quail from making the last one through the link.
  it.each(['sub', 'sub/deep', ...(canStartSandbox ? ['sub/new'] : [])])(
    'starts in the worktree itself when a session left a link to elsewhere where %s was',
    (sub) => {
      const dir = withFolders();
      mkdirSync(join(dir, sub), { recursive: true });
      const outside = folder('outside');
      const w = createWorktree(join(dir, sub), 'again');
      expect(w.cwd).toBe(join(w.path, sub));
      rmSync(join(w.path, 'sub'), { recursive: true });
      symlinkSync(outside, join(w.path, 'sub'));
      if (sub === 'sub/deep') mkdirSync(join(outside, 'deep'));
      const before = readdirSync(outside);
      expect(createWorktree(join(dir, sub), 'again').cwd).toBe(w.path);
      expect(readdirSync(outside)).toEqual(before);
    },
    60_000,
  );

  it('starts in the worktree itself when the hook that sets it up leaves such a link', () => {
    const dir = withFolders();
    script(join(dir, '.git', 'hooks', 'post-checkout'), ['rm -rf sub', `ln -s '${folder('outside')}' sub`]);
    const w = createWorktree(join(dir, 'sub'), 'hooked');
    expect(w.cwd).toBe(w.path);
  }, 60_000);

  it('starts in the worktree itself when the branch has a file where the folder is', () => {
    const dir = clean();
    rmSync(join(dir, 'a.txt'));
    mkdirSync(join(dir, 'a.txt'));
    const w = createWorktree(join(dir, 'a.txt'), 'file');
    expect(w.cwd).toBe(w.path);
  }, 60_000);

  it('starts in the folder that a link in the worktree leads to within it', () => {
    const dir = withFolders();
    script(join(dir, '.git', 'hooks', 'post-checkout'), ['mv sub moved', 'ln -s moved sub']);
    const w = createWorktree(join(dir, 'sub'), 'within');
    expect(w.cwd).toBe(join(w.path, 'moved'));
  }, 60_000);

  it('starts from where it left the project, by the repository it belongs to', () => {
    const dir = clean();
    const w = createWorktree(dir, 'again');
    git(w.path, 'commit', '-q', '--allow-empty', '-m', 'work');
    // Another repository in the place of its own, that shares no commit with the project's.
    rmSync(join(w.path, '.git'));
    git(w.path, 'init', '-q');
    git(w.path, 'commit', '-q', '--allow-empty', '-m', 'other');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'later');
    expect(createWorktree(dir, 'again')).toEqual(w);
  }, 60_000);
});

describe('a worktree of a quail that a git hook started', () => {
  it("is made of the folder it was started in, and leaves the other repository's index alone", () => {
    const [dir, other] = [clean(), clean()];
    const index = join(other, '.git', 'index');
    const before = [readFileSync(index), git(other, 'worktree', 'list'), git(other, 'branch')];
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    vi.stubEnv('GIT_INDEX_FILE', index);
    const w = createWorktree(dir, 'hooked');
    expect(w.root).toBe(dir);
    expect(read(w.path, 'a.txt')).toBe('one\n');
    expect(finishWorktree(w).removed).toBe(true);
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) vi.stubEnv(name, undefined);
    expect([readFileSync(index), git(other, 'worktree', 'list'), git(other, 'branch')]).toEqual(before);
    expect(git(dir, 'status', '--short')).toBe('');
  }, 60_000);
});

describe('a project where quail may not add its line to .git/info/exclude', () => {
  /** What createWorktree says instead of making one. */
  const refusal = (dir: string): string => {
    try {
      return createWorktree(dir, 'refused').path;
    } catch (e) {
      return (e as Error).message;
    }
  };
  const line = '.quail/worktrees/';

  it('gets the reason in a sentence, and a worktree once the owner has added it', () => {
    const dir = clean();
    const exclude = join(dir, '.git', 'info', 'exclude');
    writeFileSync(exclude, '*.log\n');
    chmodSync(exclude, 0o444);
    expect(refusal(dir)).toMatch(
      /^--worktree can't be used in \S+: quail adds a line to \S+\/exclude, and .*Permission denied\. You can add it yourself: \.quail\/worktrees\/$/,
    );
    chmodSync(exclude, 0o644);
    writeFileSync(exclude, `*.log\n${line}\n`);
    chmodSync(exclude, 0o444);
    expect(finishWorktree(createWorktree(dir, 'added')).removed).toBe(true);
  }, 60_000);

  it.runIf(canStartSandbox).each(['.git/info', '.git/info/exclude'])(
    'is told what is wrong with a link in the place of %s, which may stay once the line is in the file',
    (name) => {
      const dir = clean();
      const shared = folder('shared');
      writeFileSync(join(shared, 'exclude'), '*.log\n');
      const link = join(dir, name);
      rmSync(link, { recursive: true });
      symlinkSync(name.endsWith('exclude') ? join(shared, 'exclude') : shared, link);
      expect(refusal(dir)).toBe(
        `--worktree can't be used in ${dir}: quail adds a line to ${dir}/.git/info/exclude, and ${link} is a link. quail writes nothing through one, as a command may have put it there: put a real file or folder in its place. You can add it yourself: ${line}`,
      );
      appendFileSync(join(shared, 'exclude'), `${line}\n`);
      expect(finishWorktree(createWorktree(dir, 'added')).removed).toBe(true);
      expect(read(shared, 'exclude')).toBe(`*.log\n${line}\n`);
    },
    60_000,
  );
});

describe('a worktree on exit', () => {
  it('is not called removed when git would not remove it', () => {
    const dir = clean();
    const w = createWorktree(dir, 'locked');
    git(dir, 'worktree', 'lock', w.path);
    const done = finishWorktree(w);
    expect(existsSync(w.path)).toBe(true);
    expect(done.removed).toBe(false);
    expect(done.message).toMatch(/^worktree kept at .*\(cannot remove a locked working tree\)\n/);
  }, 60_000);

  it.each([
    ['nothing', () => {}],
    ['a change', (path: string) => writeFileSync(join(path, 'new.txt'), 'x\n')],
    ['a file that git ignores', (path: string) => writeFileSync(join(path, 'a.log'), 'x\n')],
  ])(
    'can be discarded by the command that quail gives when it is locked, with %s in it',
    (_what, leave) => {
      const dir = clean();
      appendFileSync(join(dir, '.git', 'info', 'exclude'), '*.log\n');
      const w = createWorktree(dir, 'locked');
      leave(w.path);
      git(dir, 'worktree', 'lock', '--reason', 'on a stick', w.path);
      const { removed, message } = finishWorktree(w);
      expect(removed).toBe(false);
      execFileSync('/bin/sh', ['-c', message.slice(message.indexOf('git worktree '))], { cwd: dir, stdio: 'pipe' });
      expect(existsSync(w.path)).toBe(false);
      expect(git(dir, 'branch', '--list', w.branch)).toBe('');
    },
    60_000,
  );

  it.each([
    ['a change', (path: string) => writeFileSync(join(path, 'new.txt'), 'x\n')],
    ['a file that git ignores', (path: string) => writeFileSync(join(path, 'a.log'), 'x\n')],
    [
      'no repository that git can read',
      (path: string) => writeFileSync(join(path, '..', '..', '..', '.git', 'HEAD'), 'x'),
    ],
  ])(
    'can be discarded by the command that quail gives when the path has a space and a quote in it, with %s',
    (_what, leave) => {
      const dir = clean("it's my app");
      appendFileSync(join(dir, '.git', 'info', 'exclude'), '*.log\n');
      const head = read(dir, '.git', 'HEAD');
      const w = createWorktree(dir, 'spaced');
      leave(w.path);
      const { removed, message } = finishWorktree(w);
      writeFileSync(join(dir, '.git', 'HEAD'), head);
      expect(removed).toBe(false);
      execFileSync('/bin/sh', ['-c', message.slice(message.indexOf('git worktree '))], { cwd: dir, stdio: 'pipe' });
      expect(existsSync(w.path)).toBe(false);
      expect(git(dir, 'branch', '--list', w.branch)).toBe('');
    },
    60_000,
  );

  it('can have its work kept by the commands that quail gives, with such a path too', () => {
    const dir = clean("it's my app");
    const w = createWorktree(dir, 'spaced');
    const run = (command = '') => execFileSync('/bin/sh', ['-c', command], { cwd: dir, stdio: 'pipe' });
    git(w.path, 'switch', '-q', '--detach');
    git(w.path, 'commit', '-q', '--allow-empty', '-m', 'work');
    writeFileSync(join(w.path, 'a.txt'), 'changed\n');
    const { message } = finishWorktree(w);
    run(/keep what it holds with: (.*)/.exec(message)?.[1]?.replace('<name>', 'held'));
    expect(git(dir, 'log', '-1', '--format=%s', 'held')).toBe('work\n');
    run(/commit there \((.*) …\)/.exec(message)?.[1]?.concat(' more'));
    expect(git(w.path, 'log', '-1', '--format=%s')).toBe('more\n');
  }, 60_000);

  it('goes with its branch when git has packed the refs meanwhile, as its maintenance does', () => {
    const dir = clean();
    const w = createWorktree(dir, 'packed');
    git(dir, 'pack-refs', '--all');
    expect(read(dir, '.git', 'packed-refs')).toContain(w.branch);
    expect(finishWorktree(w)).toEqual({ removed: true, message: 'no changes — removed worktree quail/packed' });
    expect(git(dir, 'branch', '--list', w.branch)).toBe('');
  }, 60_000);

  // The session can have pushed it, and the owner's next worktree of that name would be set up with what is left.
  it('goes with what the config says of its branch', () => {
    const dir = clean();
    const w = createWorktree(dir, 'pushed');
    const before = read(dir, '.git', 'config');
    git(w.path, 'config', `branch.${w.branch}.remote`, 'origin');
    expect(finishWorktree(w)).toEqual({ removed: true, message: 'no changes — removed worktree quail/pushed' });
    expect(read(dir, '.git', 'config')).toBe(before);
  }, 60_000);

  it('goes with its branch in a repository that keeps its refs in tables', () => {
    const dir = clean();
    git(dir, 'refs', 'migrate', '--ref-format=reftable');
    const w = createWorktree(dir, 'tables');
    expect(git(dir, 'rev-parse', '--show-ref-format')).toBe('reftable\n');
    expect(finishWorktree(w)).toEqual({ removed: true, message: 'no changes — removed worktree quail/tables' });
    expect(git(dir, 'branch', '--list', w.branch)).toBe('');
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

  it('is made with a git folder that the owner put elsewhere once that says whose it is', () => {
    const dir = clean();
    keepOutside(dir);
    const elsewhere = join(folder('elsewhere'), 'repository');
    git(dir, 'init', '-q', '--separate-git-dir', elsewhere);
    const setting = `git --git-dir='${elsewhere}' config core.worktree '${dir}'`;
    expect(() => createWorktree(dir, 'apart')).toThrow(setting);
    expect(git(dir, 'branch', '--list', 'quail/apart')).toBe('');

    execFileSync('/bin/sh', ['-c', setting]);
    // The filters read and write their files there now.
    const w = createWorktree(dir, 'apart');
    expect(read(w.path, 'big.bin')).toBe('a big file\n');
    touch(join(w.path, 'big.bin'));
    expect(finishWorktree(w).message).toBe('no changes — removed worktree quail/apart');
  }, 60_000);

  // Its own config or the project's: a command can write that, so none of the two has quail open the folder.
  it.skipIf(!hasGitLfs()).each(['--global', '--local'])(
    'is made, and removed when nothing was done in it, with one store of git-lfs for all repositories (%s)',
    (scope) => {
      vi.stubEnv('HOME', dirname(globalConfig));
      const dir = clean();
      const store = join(folder('store'), 'lfs');
      git(dir, 'config', scope, 'lfs.storage', store);
      git(dir, 'lfs', 'install');
      git(dir, 'lfs', 'track', '*.bin');
      writeFileSync(join(dir, 'big.bin'), 'a big file\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', 'big');
      const objects = () => readdirSync(join(store, 'objects'), { recursive: true });
      const before = objects();
      expect(before).toHaveLength(3);
      const w = createWorktree(dir, 'shared');
      expect(read(w.path, 'big.bin')).toBe('a big file\n');
      // git asks the filter again.
      touch(join(w.path, 'big.bin'));
      expect(finishWorktree(w)).toEqual({ removed: true, message: 'no changes — removed worktree quail/shared' });
      const changed = createWorktree(dir, 'changed');
      writeFileSync(join(changed.path, 'big.bin'), 'another big file\n');
      expect(finishWorktree(changed).message).toContain('worktree kept (uncommitted changes)');
      expect(objects()).toEqual(before);
      if (!canStartSandbox) return;
      renameSync(join(store, 'objects'), join(store, 'away'));
      expect(() => createWorktree(dir, 'missing')).toThrow(
        `git-lfs keeps its files in ${store}, and quail lets no filter write there. If some are missing, get them with: git lfs fetch`,
      );
    },
    60_000,
  );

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

/** A quail that makes a worktree called `inner` of the project it is given and leaves it, as a program of its own. */
async function innerQuail(): Promise<string> {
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
  return quail;
}

// macOS starts no sandbox within another one, and quail has git write no files without.
describe.runIf(canStartSandbox)("--worktree in another program's sandbox", () => {
  /** What a quail says there that is asked for the worktree `inner`. */
  async function inner(dir: string): Promise<string> {
    const profile = '(version 1)(allow default)(deny file-write* (subpath "/Library"))';
    const words = ['-p', profile, process.execPath, await innerQuail(), dir];
    const { QUAIL_IN_SANDBOX: _, ...env } = process.env;
    return spawnSync('/usr/bin/sandbox-exec', words, { encoding: 'utf8', env }).stdout;
  }

  it('is refused in one sentence that says why, whether the line is in .git/info/exclude or not', async () => {
    const dir = clean();
    const why = `--worktree can't be used in ${dir}: quail runs in another program's sandbox, where it can't have git fill a worktree with files. Start quail outside of that sandbox\n`;
    expect(await inner(dir)).toBe(why);
    appendFileSync(join(dir, '.git', 'info', 'exclude'), '.quail/worktrees/\n');
    expect(await inner(dir)).toBe(why);
    expect(git(dir, 'branch', '--list', 'quail/*')).toBe('');
    expect(existsSync(join(dir, '.quail'))).toBe(false);
  }, 60_000);

  it('goes back into one that is there, and keeps it with the reason why it could not look at it', async () => {
    const dir = clean();
    const w = createWorktree(dir, 'inner');
    const [first, done] = (await inner(dir)).split('\n');
    expect(first).toBe('one');
    expect(JSON.parse(done!)).toEqual({
      removed: false,
      message: expect.stringContaining(
        "couldn't check it for changes (quail runs in another program's sandbox, where it can't start one of its own)\n",
      ),
    });
    expect(finishWorktree(w).removed).toBe(true);
  }, 60_000);
});

describe.runIf(canStartSandbox)('a program that was planted', () => {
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

  it("can't change what the project's git runs while the worktree is made", () => {
    const dir = clean();
    const own = join(dir, '.git');
    const files = ['config', 'hooks/pre-commit', 'info/attributes', 'commondir', 'refs/heads/x', 'HEAD', 'objects/x'];
    const code = [`echo ran >> '${open}'`, ...files.map((file) => `echo planted >> '${own}/${file}'`)];
    const smudge = script(join(tempDir('planted-smudge'), 'smudge'), [...code, 'exec cat']);
    script(join(own, 'hooks', 'post-checkout'), [...code, 'exit 0']);
    git(dir, 'config', 'filter.own.smudge', smudge);
    writeFileSync(join(dir, '.gitattributes'), '*.txt filter=own\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'attributes');
    const before = [read(own, 'config'), read(own, 'HEAD'), readdirSync(join(own, 'hooks')).sort()];
    const w = createWorktree(dir, 'making');
    expect(ranIn(open)).toEqual(['ran']);
    expect([read(own, 'config'), read(own, 'HEAD'), readdirSync(join(own, 'hooks')).sort()]).toEqual(before);
    for (const file of ['info/attributes', 'commondir', 'refs/heads/x', 'objects/x'])
      expect(existsSync(join(own, file)), file).toBe(false);
    expect(finishWorktree(w).removed).toBe(true);
  }, 60_000);

  it('does not run at all, nor write there, from another repository that a file in the place of .git leads to', () => {
    const [dir, other] = [clean(), clean()];
    for (const name of ['lfs', 'objects/pack']) mkdirSync(join(other, '.git', name), { recursive: true });
    // As in a partial clone, which may fetch.
    writeFileSync(join(other, '.git', 'objects', 'pack', 'x.promisor'), '');
    const files = [join(other, '.git', 'lfs', 'planted'), join(other, '.git', 'objects', 'planted')];
    script(join(other, '.git', 'hooks', 'post-checkout'), [
      `echo ran >> '${open}'`,
      ...files.map((file) => `echo planted >> '${file}'`),
      'exit 0',
    ]);
    rmSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, '.git'), `gitdir: ${join(other, '.git')}\n`);
    expect(() => createWorktree(dir, 'led')).toThrow("that repository doesn't have this folder as a checkout");
    expect(ranIn(open)).toEqual([]);
    expect(files.filter((file) => existsSync(file))).toEqual([]);
  }, 60_000);

  it('starts no fsmonitor, not in the sandbox either', () => {
    const dir = clean();
    git(dir, 'config', 'core.fsmonitor', script(join(tempDir('planted-fsmonitor'), 'say'), [`echo ran >> '${open}'`]));
    const w = createWorktree(dir, 'watched');
    expect(finishWorktree(w).removed).toBe(true);
    expect(ranIn(open)).toEqual([]);
    git(dir, 'status');
    expect(ranIn(open)).toEqual(['ran']);
  }, 60_000);

  // The session may have read a secret, and what runs on exit may be what it planted.
  it('is off the network when the worktree goes', async () => {
    const dir = clean();
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void server.close());
    const { port } = server.address() as AddressInfo;
    const ask = `nc -z -w 5 127.0.0.1 ${port} </dev/null >/dev/null 2>&1; echo $? >> '${open}'`;
    script(join(dir, '.git', 'hooks', 'post-checkout'), [ask]);
    git(dir, 'config', 'filter.own.clean', script(join(tempDir('planted-net'), 'clean'), [ask, 'exec cat']));
    writeFileSync(join(dir, '.gitattributes'), '*.txt filter=own\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'attributes');
    ranIn(open);
    const w = createWorktree(dir, 'offline');
    expect(ranIn(open)).toEqual(['0']);
    touch(join(w.path, 'a.txt'));
    expect(finishWorktree(w).removed).toBe(true);
    expect(ranIn(open)).toEqual(['1']);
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
      const why = said(() => createWorktree(dir, 'led'));
      expect(why, link).toContain(`${join(dir, link)} is a link. quail writes nothing through one`);
      // One in .quail is found before git is asked to do anything.
      expect(why, link).toMatch(
        link.startsWith('.quail') ? /^--worktree can't be used in / : /^git couldn't make the /,
      );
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

  /**
   * Has a folder or file of the project exchanged for a link when git is asked with these words, as a command in the
   * background would. With `without` it waits until that is gone.
   */
  const exchangedAt = (words: string, path: string, target: string, without = '/nowhere') => {
    const exchange = `mkdir -p '${dirname(path)}'; rm -rf '${path}'; ln -s '${target}' '${path}'`;
    const when = `case "$*" in *'${words}'*) [ -e '${without}' ] || { ${exchange}; } ;; esac`;
    gitThrough((real) => `${when}\nexec ${real} "$@"`);
  };

  it.each(['.git/logs/refs/heads/quail', '.git/refs/heads/quail', '.git/refs/heads', '.git/logs'])(
    'has git write no branch through a link that takes the place of %s after the look at the links',
    (path) => {
      const dir = clean();
      const outside = folder('outside');
      // Asked right before the branch is made.
      exchangedAt('--verify --quiet refs/heads/quail/', join(dir, path), outside);
      expect(() => createWorktree(dir, 'led')).toThrow();
      expect(readdirSync(outside)).toEqual([]);
    },
    60_000,
  );

  it("has git add no line to a file that takes the place of the branch's log", () => {
    const dir = clean();
    const file = join(folder('outside'), 'notes.txt');
    writeFileSync(file, 'the only copy\n');
    exchangedAt('--verify --quiet refs/heads/quail/', join(dir, '.git/logs/refs/heads/quail/led'), file);
    expect(() => createWorktree(dir, 'led')).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('the only copy\n');
  }, 60_000);

  it.each(['.git/logs/refs/heads/quail', '.git/refs/heads/quail'])(
    'has git delete nothing through a link that takes the place of %s when the worktree goes',
    (path) => {
      const dir = clean();
      const outside = folder('outside');
      const file = join(outside, 'led');
      writeFileSync(file, `${git(dir, 'rev-parse', 'HEAD')}`);
      const w = createWorktree(dir, 'led');
      exchangedAt('config --list', join(dir, path), outside, w.path);
      expect(finishWorktree(w).removed).toBe(true);
      expect(readdirSync(outside)).toEqual(['led']);
    },
    60_000,
  );

  // git starts a hook that comes that late when it has no switch for its event. The sandbox is open then in what git
  // writes for a branch, the config of the repository too, which a command in a linked worktree can't write.
  it.each(['made', 'removed'])(
    "can't write in the project's repository when .git leads to another right after the look at the config, with a worktree being %s",
    (step) => {
      const main = clean();
      const linked = join(folder('linked'), 'feature');
      git(main, 'worktree', 'add', '-q', '-b', 'feature', linked);
      const w = createWorktree(linked, 'there');
      const other = repository(realTempDir('planted-other'));
      git(other, 'branch', w.branch);
      const say = script(join(other, 'say'), [
        `echo ran >> '${open}'`,
        `echo '[alias] x = y' >> '${main}/.git/config'`,
      ]);
      git(other, 'config', 'hook.planted.command', `'${say}'`);
      git(other, 'config', 'hook.planted.event', 'reference-transaction');
      const before = read(main, '.git', 'config');
      withoutEventSwitch();
      const lead = `echo 'gitdir: ${other}/.git' > '${linked}/.git'`;
      gitThrough((real) => `case "$*" in *'config --list'*) ${real} "$@"; ${lead}; exit ;; esac\nexec ${real} "$@"`);
      if (step === 'made') expect(() => createWorktree(linked, 'led')).toThrow(/couldn't make the worktree/);
      else expect(finishWorktree(w).message).toContain("the project's .git was changed meanwhile");
      expect(read(linked, '.git')).toContain(other);
      expect(read(main, '.git', 'config')).toBe(before);
      expect(git(main, 'branch', '--list', w.branch).trim()).toBe(step === 'made' ? `+ ${w.branch}` : '');
      // Else the test would show nothing.
      ranIn(open);
      git(other, 'branch', 'more');
      expect(ranIn(open)).toEqual(['ran']);
      expect(read(main, '.git', 'config')).not.toBe(before);
    },
    60_000,
  );

  it.each(['.git/info', '.git/info/exclude', '.git/worktrees', '.quail'])(
    'has quail itself write nothing through a link in the place of %s',
    (path) => {
      const dir = clean();
      const outside = folder('outside');
      const target = path.endsWith('exclude') ? join(outside, 'notes.txt') : outside;
      if (target !== outside) writeFileSync(target, 'the only copy\n');
      rmSync(join(dir, path), { recursive: true, force: true });
      symlinkSync(target, join(dir, path));
      expect(() => createWorktree(dir, 'led')).toThrow(/is a link/);
      const left = readdirSync(outside).map((name) => [name, readFileSync(join(outside, name), 'utf8')]);
      expect(left).toEqual(target === outside ? [] : [['notes.txt', 'the only copy\n']]);
    },
    60_000,
  );

  it("can't put a link in the place of the worktree while it is made", () => {
    const dir = clean();
    const outside = folder('outside');
    const away = join(tempDir('planted-away'), 'w');
    const hook = [`cd /; mv '${join(dir, '.quail/worktrees/led')}' '${away}' 2>/dev/null || exit 0`];
    script(join(dir, '.git', 'hooks', 'post-checkout'), [
      ...hook,
      `ln -s '${outside}' '${join(dir, '.quail/worktrees/led')}'`,
    ]);
    const w = createWorktree(dir, 'led');
    expect(realpathSync(w.cwd)).toBe(join(dir, '.quail', 'worktrees', 'led'));
    expect(existsSync(away)).toBe(false);
    expect(finishWorktree(w).removed).toBe(true);
  }, 60_000);

  it('runs in the sandbox that quail itself is in, when there is one', async () => {
    const quail = await innerQuail();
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
