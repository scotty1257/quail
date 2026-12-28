import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitSnapshot } from '../src/git/snapshot';
import { type ChangesSource, readChanges } from '../src/interaction/changes';
import { realTempDir, tempDir } from './helpers';
import { git, repository, stubGitConfig, touch } from './planted-git';

/*
 * What the model hears of a project's changes with each turn, and what /diff says. quail asks git with every filter off
 * and nothing asked of a submodule (src/git/ask.ts), and must not say more than it knows from that.
 */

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
      unknown('"a b.bin", new.bin, one.bin and 2 more'),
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

  it('is named in the heading of /diff, which shows it as it is on disk', async () => {
    const dir = filtered();
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    const { heading, patch } = await diff(dir);
    expect(heading).toBe(
      `Changes in the working tree (vs. HEAD; new untracked files are not shown; ${unknown('one.bin')})`,
    );
    expect(patch).toContain('+changed\n');
    git(dir, 'status');
    expect((await diff(dir)).heading).toBe('Changes in the working tree (vs. HEAD; new untracked files are not shown)');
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
  /** What the index has as the time of a.txt. */
  const time = (dir: string) => / {2}mtime: (\d+)/.exec(git(dir, 'ls-files', '--debug', 'a.txt'))?.[1];

  it('has git compare a file once, and not at every turn', () => {
    const dir = repository();
    touch(join(dir, 'a.txt'));
    const before = time(dir);
    expect(told(dir)).toEqual(['uncommitted changes:', '?? c.txt']);
    expect(time(dir)).not.toBe(before);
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
