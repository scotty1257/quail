import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitSnapshot } from '../src/git/snapshot';
import { type ChangesSource, readChanges } from '../src/interaction/changes';
import { spawnSandboxed } from '../src/sandbox';
import { realTempDir, tempDir } from './helpers';
import { canStartSandbox } from './own-sandbox';
import { git, repository, stubGitConfig, touch } from './planted-git';

/*
 * What the model hears of a project's changes with each turn, and what /diff says. quail asks git with every filter off
 * and nothing asked of a submodule (src/git/ask.ts), and must not say more than it knows from that.
 */

/** What the owner does right before or after quail reads their index, once. */
const meanwhile: { before?: () => void; after?: () => void } = {};
vi.mock('../src/util/plainfile', async (original) => {
  const actual = await original<typeof import('../src/util/plainfile')>();
  const act = (when: keyof typeof meanwhile) => {
    const { [when]: owner } = meanwhile;
    delete meanwhile[when];
    owner?.();
  };
  return {
    ...actual,
    readPlainFileSync: (path: string) => {
      const isIndex = path.endsWith('/index');
      if (isIndex) act('before');
      const bytes = actual.readPlainFileSync(path);
      if (isIndex) act('after');
      return bytes;
    },
  };
});

beforeEach(() => void stubGitConfig());
afterEach(() => vi.unstubAllEnvs());

/** What the model is told after the branch. */
const told = (dir: string) => gitSnapshot(dir)?.text.split('\n').slice(1);

/** What /diff shows of a session without checkpoints. */
function diff(cwd: string) {
  const session: ChangesSource = { cwd, history: { checkpoints: async () => [], diffSince: async () => '' } };
  return readChanges(session, 'git');
}

/** Sets up the filter `name`, which commits a file in other words and of another size, as git-lfs does. */
function setUpFilter(dir: string, name = 'big'): void {
  const folder = tempDir('snapshot-filter');
  const program = (file: string, code: string) => {
    writeFileSync(join(folder, file), `#!/bin/sh\n${code}\n`);
    chmodSync(join(folder, file), 0o755);
    return join(folder, file);
  };
  git(dir, 'config', '--global', `filter.${name}.clean`, program('clean', "sed 's/^/pointer to /'"));
  git(dir, 'config', '--global', `filter.${name}.smudge`, program('smudge', "sed 's/^pointer to //'"));
  git(dir, 'config', '--global', `filter.${name}.required`, 'true');
}

/** Gives a file and the index the same time, and has git know the file: it may have changed since without a trace. */
function makeAsOldAsTheIndex(dir: string, file: string): void {
  const second = new Date(Date.UTC(2026, 1, 1));
  git(dir, 'config', 'core.trustctime', 'false');
  utimesSync(join(dir, file), second, second);
  git(dir, 'update-index', '--refresh', '--', file);
  utimesSync(join(dir, '.git', 'index'), second, second);
}

/** Commits these files, and has git take them for possibly changed, as right after a clone. */
function commit(dir: string, files: string[]): void {
  for (const file of files) writeFileSync(join(dir, file), `${file}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'files');
  for (const file of files) touch(join(dir, file));
}

describe('a file that a filter rewrites', () => {
  /** A repository with everything committed, in which the *.bin files go through a filter. */
  function filtered(files = ['one.bin'], name = 'big'): string {
    const dir = repository();
    setUpFilter(dir, name);
    writeFileSync(join(dir, '.gitattributes'), `*.bin filter=${name}\n`);
    commit(dir, files);
    expect(git(dir, 'show', 'HEAD:one.bin')).toBe('pointer to one.bin\n');
    return dir;
  }
  const unknown = (files: string) => `not known to have changed, as quail does not run their git filter: ${files}`;

  it('is not called changed after a clone and a switch of branches', () => {
    const origin = filtered(['one.bin', 'two.bin', 'three.bin', 'four.bin', 'five.bin']);
    const dir = realTempDir('snapshot-clone');
    git(dir, 'clone', '-q', origin, '.');
    git(dir, 'switch', '-q', '-c', 'other');
    writeFileSync(join(dir, 'one.bin'), 'another\n');
    git(dir, 'commit', '-q', '-a', '-m', 'other');
    git(dir, 'switch', '-q', 'main');
    // git compares a file as old as its index, and whether these are is a matter of the moment.
    for (const file of ['one.bin', 'two.bin', 'three.bin', 'four.bin', 'five.bin']) touch(join(dir, file));
    expect(gitSnapshot(dir)).toEqual({
      branch: 'main',
      changes: 0,
      text: `branch: main\nno uncommitted changes seen\n${unknown('five.bin, four.bin, one.bin and 2 more')}`,
    });
    // Once the owner's own git has compared them, git knows them.
    git(dir, 'status');
    expect(told(dir)).toEqual(['working tree clean']);
  });

  it('keeps what is certain in the list, by any name', () => {
    const dir = filtered(['one.bin', 'a b.bin', 'ü.bin', 'old.bin', 'gone.bin']);
    git(dir, 'mv', 'old.bin', 'x -> y.bin');
    writeFileSync(join(dir, 'new.bin'), 'new\n');
    git(dir, 'add', 'new.bin');
    for (const file of ['new.bin', 'x -> y.bin']) touch(join(dir, file));
    git(dir, 'rm', '-q', '--cached', 'gone.bin');
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    expect(gitSnapshot(dir)?.changes).toBe(5);
    expect(told(dir)).toEqual([
      'uncommitted changes:',
      ' M a.txt',
      'D  gone.bin',
      'A  new.bin',
      'R  old.bin -> "x -> y.bin"',
      '?? gone.bin',
      unknown('a b.bin, new.bin, one.bin and 2 more'),
    ]);
  });

  it('is known by the path from the folder that the session is in', () => {
    const dir = filtered();
    mkdirSync(join(dir, 'below'));
    expect(told(join(dir, 'below'))).toEqual(['no uncommitted changes seen', unknown('../one.bin')]);
  });

  it('is found whatever the filters are called', () => {
    const dir = filtered();
    setUpFilter(dir, 'an odd (name)');
    expect(told(dir)).toEqual(['no uncommitted changes seen', unknown('one.bin')]);
  });

  it('is changed when nobody has set the filter up, as for git itself', () => {
    const dir = repository();
    setUpFilter(dir);
    writeFileSync(join(dir, '.gitattributes'), '*.txt filter=notebook\n');
    commit(dir, ['a.txt']);
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    expect(told(dir)).toEqual(['uncommitted changes:', ' M a.txt']);
  });

  it('is named in the heading of /diff, and is not in the patch', async () => {
    const dir = filtered();
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    const { heading, patch } = await diff(dir);
    expect(heading).toBe(
      `Changes in the working tree (vs. HEAD; new untracked files are not shown; ${unknown('one.bin')})`,
    );
    expect(patch).toContain('+changed\n');
    expect(patch).not.toContain('one.bin');
    git(dir, 'status');
    expect((await diff(dir)).heading).toBe('Changes in the working tree (vs. HEAD; new untracked files are not shown)');
  });

  it('takes no room in the patch from what is known to have changed', async () => {
    const dir = filtered();
    writeFileSync(join(dir, 'one.bin'), 'line\n'.repeat(100_000));
    git(dir, 'commit', '-q', '-a', '-m', 'big');
    touch(join(dir, 'one.bin'));
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    expect((await diff(dir)).patch.slice(0, 1000)).toContain('+changed\n');
  });

  it('is known to have changed when it is gone, or a link is in its place', async () => {
    const dir = filtered(['one.bin', 'gone.bin', 'link.bin']);
    for (const file of ['gone.bin', 'link.bin']) rmSync(join(dir, file));
    symlinkSync('a.txt', join(dir, 'link.bin'));
    expect(told(dir)).toEqual(['uncommitted changes:', ' D gone.bin', ' T link.bin', unknown('one.bin')]);
    const { heading, patch } = await diff(dir);
    expect(heading).toContain(`; ${unknown('one.bin')})`);
    expect(patch).toContain('-pointer to gone.bin\n');
    expect(patch).toContain('new file mode 120000');
  });

  it('is not read, however big it is', async () => {
    const dir = filtered();
    // It takes up no room on the disk, and minutes to read. The index has no size for it, so only its content would do.
    truncateSync(join(dir, 'one.bin'), 100 * 2 ** 30);
    git(dir, 'read-tree', 'HEAD');
    expect(told(dir)).toEqual(['no uncommitted changes seen', unknown('one.bin')]);
    expect(told(dir)).toEqual(['no uncommitted changes seen', unknown('one.bin')]);
    expect(await diff(dir)).toEqual({
      heading: `No changes in the working tree (vs. HEAD; new untracked files are not shown; ${unknown('one.bin')})`,
      patch: '',
    });
  });

  // `git lfs track` for a file that is in the repository as it is: git commits a pointer once it looks at it again.
  it("is still changed for the owner's git when it was committed before it had the filter", () => {
    const dir = repository();
    writeFileSync(join(dir, 'secret.bin'), 'as it is\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'as it is');
    setUpFilter(dir);
    writeFileSync(join(dir, '.gitattributes'), '*.bin filter=big\n');
    touch(join(dir, 'secret.bin'));
    expect(told(dir)).toContain(unknown('secret.bin'));
    expect(git(dir, 'status', '--short')).toContain(' M secret.bin\n');
    git(dir, 'add', '.');
    expect(git(dir, 'show', ':secret.bin')).toBe('pointer to as it is\n');
  });

  // Right after a clone that is every such file, and all of them would be called changed.
  it('is not called changed when it is as old as the index', async () => {
    const dir = filtered();
    git(dir, 'status');
    expect(told(dir)).toEqual(['working tree clean']);
    makeAsOldAsTheIndex(dir, 'one.bin');
    expect(told(dir)).toEqual(['no uncommitted changes seen', unknown('one.bin')]);
    expect((await diff(dir)).patch).toBe('');
  });

  it('is in the list when it is to be added later, and when it has a conflict', () => {
    const dir = filtered();
    writeFileSync(join(dir, 'later.bin'), 'later\n');
    git(dir, 'add', '-N', 'later.bin');
    git(dir, 'status');
    expect(told(dir)).toEqual(['uncommitted changes:', ' A later.bin']);
    git(dir, 'rm', '-q', '--cached', 'later.bin');
    rmSync(join(dir, 'later.bin'));
    for (const branch of ['other', 'main']) {
      git(dir, 'switch', '-q', ...(branch === 'other' ? ['-c'] : []), branch);
      writeFileSync(join(dir, 'one.bin'), `on ${branch}\n`);
      git(dir, 'commit', '-q', '-a', '-m', branch);
    }
    expect(() => git(dir, 'merge', '-q', 'other')).toThrow();
    expect(told(dir)).toEqual(['uncommitted changes:', 'UU one.bin']);
  });

  it('is not named when the owner told git not to look at it', async () => {
    const dir = filtered(['one.bin', 'two.bin', 'three.bin']);
    git(dir, 'update-index', '--skip-worktree', 'one.bin');
    git(dir, 'update-index', '--assume-unchanged', 'two.bin');
    for (const file of ['one.bin', 'two.bin', 'three.bin']) writeFileSync(join(dir, file), 'the owner knows\n');
    expect(told(dir)).toEqual(['no uncommitted changes seen', unknown('three.bin')]);
    expect((await diff(dir)).heading).toContain(`; ${unknown('three.bin')})`);
  });

  // The copy would hold the files of one index and the marks of another, and call the new file changed, or gone.
  it.each(['before', 'after'] as const)('is not looked for in an index that changes right %s it is read', (when) => {
    const dir = filtered();
    meanwhile[when] = () => commit(dir, ['two.bin']);
    expect(told(dir)).toEqual(['uncommitted changes: unknown (git status failed or took too long)']);
    expect(meanwhile).toEqual({});
    // The owner's git has compared the other file meanwhile.
    expect(told(dir)).toEqual(['no uncommitted changes seen', unknown('two.bin')]);
  });

  it('leaves git to see another file that changed in the second of the last commit', () => {
    const dir = filtered();
    makeAsOldAsTheIndex(dir, 'a.txt');
    const second = new Date(Date.UTC(2026, 1, 1));
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    utimesSync(join(dir, 'a.txt'), second, second);
    touch(join(dir, 'one.bin'));
    expect(told(dir)).toEqual(['uncommitted changes:', ' M a.txt', unknown('one.bin')]);
  });
});

describe('a project whose index quail can not copy', () => {
  /** A repository with a changed file and one of a filter that may have changed, and a folder in it. */
  function changed(): string {
    const dir = repository();
    setUpFilter(dir);
    writeFileSync(join(dir, '.gitattributes'), '*.bin filter=big\n');
    commit(dir, ['one.bin', 'gone.bin']);
    rmSync(join(dir, 'gone.bin'));
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    mkdirSync(join(dir, 'below'));
    return dir;
  }
  const unseen = 'not known to have changed, as quail does not run their git filter: one.bin';

  it.each<[string, () => string]>([
    [
      'closed to it',
      () => {
        const folder = tempDir('snapshot-closed');
        chmodSync(folder, 0o500);
        return folder;
      },
    ],
    [
      'no folder',
      () => {
        const file = join(tempDir('snapshot-file'), 'file');
        writeFileSync(file, '');
        return join(file, 'quail');
      },
    ],
  ])('is told and shown the same, with its data folder %s', async (_, data) => {
    const dir = changed();
    const index = readFileSync(join(dir, '.git', 'index'));
    const ask = async () => [told(dir), told(join(dir, 'below')), await diff(dir), await diff(join(dir, 'below'))];
    const open = process.env.QUAIL_DATA_DIR;
    vi.stubEnv('QUAIL_DATA_DIR', data());
    const without = await ask();
    expect(without[0]).toEqual(['uncommitted changes:', ' M a.txt', ' D gone.bin', unseen]);
    expect(readFileSync(join(dir, '.git', 'index')).equals(index)).toBe(true);
    vi.stubEnv('QUAIL_DATA_DIR', open);
    expect(without).toEqual(await ask());
  });

  /** A quail that asks the same, as a program of its own. */
  async function innerQuail(): Promise<string> {
    const quail = join(realTempDir('inner-quail'), 'changes.mjs');
    await build({
      entryPoints: [join(__dirname, 'fixtures', 'inner-changes.ts')],
      outfile: quail,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'error',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    });
    return quail;
  }

  it.runIf(canStartSandbox)("is told the same by a quail that a command in quail's sandbox started", async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    const [dir, quail] = [changed(), await innerQuail()];
    const run = spawnSandboxed(`'${process.execPath}' '${quail}' '${dir}'`, { cwd: dir, sandbox: true });
    let output = '';
    run.child.stdout.on('data', (text) => (output += text));
    run.child.stderr.on('data', (text) => (output += text));
    await new Promise<void>((resolve) => run.onEnded(() => resolve()));
    const { heading, patch } = await diff(dir);
    expect(output).toBe(`${['branch: main', ...told(dir)!, heading, patch].join('\n')}\n`);
  });

  // macOS starts no sandbox within another one, and without it nothing keeps a filter that comes late from running.
  it.runIf(canStartSandbox)("is said not to be looked at in another program's sandbox", async () => {
    const [dir, quail] = [changed(), await innerQuail()];
    const profile = '(version 1)(allow default)(deny file-write* (subpath "/Library"))';
    const words = ['-p', profile, process.execPath, quail, dir];
    const { QUAIL_IN_SANDBOX: _, ...env } = process.env;
    const output = execFileSync('/usr/bin/sandbox-exec', words, { encoding: 'utf8', env });
    const why = "quail runs in another program's sandbox, where it can't have git look at files";
    expect(output).toBe(
      `branch: main\nuncommitted changes: unknown (${why})\nthe files could not be compared (${why})\n`,
    );
  });
});

describe('a submodule', () => {
  const unseen = 'not looked at: changes inside the submodule lib';
  /** A repository with everything committed and the submodule `lib`. */
  function withSubmodule(): string {
    const dir = repository();
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', repository(), 'lib');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'lib');
    return dir;
  }

  it('is named as not looked at, so that nobody takes the project for clean', async () => {
    const dir = withSubmodule();
    writeFileSync(join(dir, 'lib', 'a.txt'), 'changed\n');
    expect(told(dir)).toEqual(['no uncommitted changes seen', unseen]);
    expect(await diff(dir)).toEqual({
      heading: `No changes in the working tree (vs. HEAD; new untracked files are not shown; ${unseen})`,
      patch: '',
    });
    mkdirSync(join(dir, 'below'));
    expect(told(join(dir, 'below'))).toEqual(['no uncommitted changes seen', `${unseen.replace('lib', '../lib')}`]);
    git(join(dir, 'lib'), 'commit', '-q', '-a', '-m', 'newer');
    expect(told(dir)).toEqual(['uncommitted changes:', ' M lib', unseen]);
  });

  it('is not named when it is not checked out, and has no files', async () => {
    const dir = withSubmodule();
    git(dir, 'submodule', '--quiet', 'deinit', '-f', 'lib');
    expect(told(dir)).toEqual(['working tree clean']);
    expect((await diff(dir)).heading).toBe(
      'No changes in the working tree (vs. HEAD; new untracked files are not shown)',
    );
  });
});

describe('the status of a turn', () => {
  /** The ways to a folder of a repository, each with the path of a.txt from there. */
  const FOLDERS: [name: string, open: (dir: string) => string, file: string][] = [
    ['the project', (dir) => dir, 'a.txt'],
    [
      'a folder in it',
      (dir) => {
        mkdirSync(join(dir, 'below'));
        return join(dir, 'below');
      },
      '../a.txt',
    ],
    [
      'a linked worktree',
      (dir) => {
        const linked = join(realTempDir('snapshot-linked'), 'feature');
        git(dir, 'worktree', 'add', '-q', '-b', 'feature', linked);
        return linked;
      },
      'a.txt',
    ],
  ];

  it.each(FOLDERS)('has git compare a file once, and not at every turn, in %s', (_, open, file) => {
    const dir = repository();
    const cwd = open(dir);
    rmSync(join(dir, 'c.txt'));
    git(dir, 'config', 'core.trustctime', 'false');
    touch(join(cwd, file));
    expect(told(cwd)).toEqual(['working tree clean']);
    // git would call it changed now if it had to look into it.
    chmodSync(join(cwd, file), 0o000);
    expect(told(cwd)).toEqual(['working tree clean']);
    chmodSync(join(cwd, file), 0o644);
    writeFileSync(join(cwd, file), 'changed\n');
    expect(told(cwd)).toEqual(['uncommitted changes:', ` M ${file}`]);
    git(cwd, 'commit', '-q', '-a', '-m', 'changed');
    expect(told(cwd)).toEqual(['working tree clean']);
  });

  it("leaves the owner's index as it is, to the byte and the time", async () => {
    const dir = repository();
    const index = join(dir, '.git', 'index');
    touch(join(dir, 'a.txt'));
    const [before, { mtimeMs, ino }] = [readFileSync(index), statSync(index)];
    expect(told(dir)).toEqual(['uncommitted changes:', '?? c.txt']);
    await diff(dir);
    expect(readFileSync(index).equals(before)).toBe(true);
    expect(statSync(index)).toMatchObject({ mtimeMs, ino });
  });

  // A command can write a .git file, and what it plants must not get to write the index of another repository.
  it('writes no index that is outside the project', () => {
    const dir = repository();
    const other = realTempDir('snapshot-other');
    renameSync(join(dir, '.git'), join(other, 'repository'));
    writeFileSync(join(dir, '.git'), `gitdir: ${join(other, 'repository')}\n`);
    touch(join(dir, 'a.txt'));
    const before = readFileSync(join(other, 'repository', 'index'));
    expect(told(dir)).toEqual(['uncommitted changes:', '?? c.txt']);
    expect(readFileSync(join(other, 'repository', 'index')).equals(before)).toBe(true);
  });

  it.each([
    ['color.ui', 'always'],
    ['color.status', 'always'],
    ['status.relativePaths', 'false'],
    ['status.branch', 'true'],
    ['core.splitIndex', 'true'],
    ['core.untrackedCache', 'true'],
    ['core.quotePath', 'false'],
  ])('is told in the same words when the owner has set %s to %s', (key, value) => {
    const dir = repository();
    mkdirSync(join(dir, 'below'));
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    const before = told(join(dir, 'below'));
    expect(before).toEqual(['uncommitted changes:', ' M ../a.txt', '?? ../c.txt']);
    git(dir, 'config', key, value);
    git(dir, 'status');
    expect(told(join(dir, 'below'))).toEqual(before);
    expect(told(join(dir, 'below'))).toEqual(before);
  });

  it('is told in a repository where nothing was added yet', () => {
    const dir = realTempDir('snapshot-new');
    git(dir, 'init', '-q');
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    expect(told(dir)).toEqual(['uncommitted changes:', '?? a.txt']);
  });
});

describe('/diff where there are no files to compare', () => {
  it('says that it is no repository', async () => {
    const dir = repository();
    const bare = realTempDir('snapshot-bare');
    git(bare, 'clone', '-q', '--bare', dir, '.bare');
    writeFileSync(join(bare, '.git'), 'gitdir: ./.bare\n');
    expect(readFileSync(join(bare, '.bare', 'HEAD'), 'utf8')).toContain('main');
    const answer = { heading: 'Not a git repository (or no commits yet)', patch: '' };
    for (const folder of [bare, join(bare, '.bare'), join(dir, '.git'), realTempDir('snapshot-none')])
      expect(await diff(folder), folder).toEqual(answer);
  });
});
