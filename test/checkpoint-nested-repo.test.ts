import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Checkpoints, leftOutNotice, nestedRepoNotice } from '../src/git/checkpoints';
import { tempDir } from './helpers';

/** git in `cwd` with no user or system config, so the developer's settings (signing, hooks) can't change a result. */
function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: 'ignore',
  });
}

/** A folder inside `project` that is its own git repository, with one file in `src/`; committed unless `commit` is false. */
function nestedRepo(project: string, name: string, commit = true): string {
  const repo = join(project, name);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'f.txt'), 'v1');
  git(repo, 'init', '--quiet');
  if (commit) {
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'init');
  }
  return repo;
}

describe('checkpoints: a git repository inside the project (#181)', () => {
  it('answers false for a path inside a nested repository, for its folder, and for a folder that holds one', async () => {
    const cwd = tempDir('cp-nested');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    nestedRepo(cwd, 'app');
    mkdirSync(join(cwd, 'vendor'));
    nestedRepo(cwd, join('vendor', 'lib'));
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    // The snapshot holds each nested repository as one gitlink entry, not its files, so /rewind can't restore them.
    expect(cps.canRestore([join(cwd, 'app', 'src')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'app', 'src', 'f.txt')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'app')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'vendor')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'a.txt'), join(cwd, 'app', 'src')])).toBe(false);
  });

  it('still answers true for ordinary files beside a nested repository', async () => {
    const cwd = tempDir('cp-nested');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'a.ts'), 'a');
    nestedRepo(cwd, 'app');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    expect(cps.canRestore([join(cwd, 'src')])).toBe(true);
  });
});

// The checkpoint holds such a repository by its files, and git names no `.git`: nothing it lists shows that one goes too.
describe('checkpoints: a folder with a `.git` in it that git takes for no repository', () => {
  const STATES: [name: string, make: (cwd: string) => void][] = [
    ['one that lost its HEAD', (cwd) => rmSync(join(nestedRepo(cwd, 'vendor/r'), '.git', 'HEAD'))],
    [
      'a linked worktree whose repository was moved away',
      (cwd) => {
        const repo = nestedRepo(tempDir('cp-nested-main'), 'main');
        git(repo, 'worktree', 'add', '--quiet', '--detach', join(cwd, 'vendor', 'r'));
        renameSync(repo, `${repo}-moved`);
      },
    ],
    [
      'one with nothing in it but its commits',
      (cwd) => {
        const repo = nestedRepo(cwd, 'vendor/r');
        rmSync(join(repo, '.git', 'HEAD'));
        rmSync(join(repo, 'src'), { recursive: true });
      },
    ],
  ];

  it.each(STATES)('answers false for a folder that holds %s', async (_, make) => {
    const cwd = tempDir('cp-nested-unread');
    mkdirSync(join(cwd, 'vendor'));
    writeFileSync(join(cwd, 'vendor', 'a.txt'), 'one');
    make(cwd);
    const cps = new Checkpoints(cwd);
    for (const turn of [0, 1]) {
      expect(await cps.snapshot('t', turn)).toBeDefined();
      expect(cps.canRestore([join(cwd, 'vendor')])).toBe(false);
      expect(cps.canRestore([join(cwd, 'vendor', 'r')])).toBe(false);
      expect(cps.canRestore([join(cwd, 'vendor', 'a.txt')])).toBe(true);
    }
  });

  // `rm -rf` deletes a link and not what it leads to. And a link to a folder above it would lead round for ever.
  it('answers true for a folder with a link in it to one that has a repository', async () => {
    const cwd = tempDir('cp-nested-link');
    nestedRepo(cwd, 'app');
    mkdirSync(join(cwd, 'docs', 'more'), { recursive: true });
    writeFileSync(join(cwd, 'docs', 'more', 'a.txt'), 'one');
    symlinkSync('../../app', join(cwd, 'docs', 'more', 'app'));
    symlinkSync('../..', join(cwd, 'docs', 'more', 'up'));
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    expect(cps.canRestore([join(cwd, 'docs')])).toBe(true);
    expect(cps.canRestore([join(cwd, 'docs', 'more', 'up')])).toBe(true);
  });

  it('answers false when it lost its HEAD between two turns', async () => {
    const cwd = tempDir('cp-nested-unread');
    const repo = nestedRepo(cwd, 'vendor/r');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    await cps.settle();
    rmSync(join(repo, '.git', 'HEAD'));
    expect(await cps.snapshot('t', 1)).toBeDefined();
    expect(cps.canRestore([join(cwd, 'vendor')])).toBe(false);
  });

  it('answers false for a folder of files that became a repository between two turns', async () => {
    const cwd = tempDir('cp-nested-late');
    mkdirSync(join(cwd, 'vendor', 'r'), { recursive: true });
    writeFileSync(join(cwd, 'vendor', 'r', 'f.txt'), 'v1');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    expect(cps.canRestore([join(cwd, 'vendor')])).toBe(true);
    await cps.settle();
    git(join(cwd, 'vendor', 'r'), 'init', '--quiet');
    git(join(cwd, 'vendor', 'r'), 'add', '-A');
    git(join(cwd, 'vendor', 'r'), 'commit', '--quiet', '-m', 'init');
    expect(await cps.snapshot('t', 1)).toBeDefined();
    expect(cps.canRestore([join(cwd, 'vendor')])).toBe(false);
  });
});

// The shadow index keeps a nested repository's gitlink after its .git is gone, and `git add -A` never replaces it:
// the folder looks like ordinary files on disk while no snapshot holds one of them. The next snapshot replaces the
// entry with the folder's files (#192).
describe('checkpoints: a folder that used to be a git repository (#181)', () => {
  it('answers false for paths in a nested repository whose .git was removed, until a snapshot holds them', async () => {
    const cwd = tempDir('cp-former');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    nestedRepo(cwd, 'app');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    const before = await cps.beginTool();
    rmSync(join(cwd, 'app', '.git'), { recursive: true, force: true });
    await cps.endTool(before);
    const inApp = [['app'], ['app', 'src'], ['app', 'src', 'f.txt']];
    for (const parts of inApp) expect(cps.canRestore([join(cwd, ...parts)])).toBe(false);
    expect(cps.canRestore([join(cwd, 'a.txt'), join(cwd, 'app', 'src')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    await cps.settle();
    expect(await cps.snapshot('t2', 1)).toBeDefined();
    for (const parts of inApp) expect(cps.canRestore([join(cwd, ...parts)])).toBe(true);
  });

  it('answers false for a plain folder made where a nested repository was moved away from', async () => {
    const cwd = tempDir('cp-moved');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    mkdirSync(join(cwd, 'pkg'));
    nestedRepo(cwd, join('pkg', 'app'));
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    const before = await cps.beginTool();
    renameSync(join(cwd, 'pkg', 'app'), join(cwd, 'pkg', 'app2'));
    mkdirSync(join(cwd, 'pkg', 'app', 'src'), { recursive: true });
    writeFileSync(join(cwd, 'pkg', 'app', 'src', 'new.txt'), 'new');
    await cps.endTool(before);
    expect(cps.canRestore([join(cwd, 'pkg', 'app', 'src')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'pkg', 'app')])).toBe(false);
    // A folder that holds the former repository, and the repository where it is now.
    expect(cps.canRestore([join(cwd, 'pkg')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'pkg', 'app2', 'src')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
  });

  // root reads any folder, so nothing is unreadable to it
  it.skipIf(process.getuid?.() === 0)('answers false for a folder git cannot look into', async () => {
    const cwd = tempDir('cp-closed');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    mkdirSync(join(cwd, 'data', 'pg'), { recursive: true });
    writeFileSync(join(cwd, 'data', 'pg', 'db'), 'rows');
    chmodSync(join(cwd, 'data', 'pg'), 0o000);
    try {
      const cps = new Checkpoints(cwd);
      expect(await cps.snapshot('t', 0)).toBeDefined();
      // `chmod -R u+rwx data && rm -rf data` is checked before the chmod runs: no snapshot holds data/pg/db.
      expect(cps.canRestore([join(cwd, 'data', 'pg')])).toBe(false);
      expect(cps.canRestore([join(cwd, 'data')])).toBe(false);
      expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    } finally {
      chmodSync(join(cwd, 'data', 'pg'), 0o755);
    }
  });
});

describe('checkpoints: files git cannot stage are skipped, not fatal (#183)', () => {
  it('still snapshots the rest of a project that holds a repository with no commit yet', async () => {
    const cwd = tempDir('cp-nested');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    nestedRepo(cwd, 'app', false);
    mkdirSync(join(cwd, 'box'));
    nestedRepo(cwd, join('box', 'new'), false);
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('t', 0);
    expect(cps.takeWarning()).toMatch(/^Checkpoints leave out app\/ and box\/new\/ because/);
    expect(cp).toBeDefined();
    // What git skipped is in no snapshot, so deleting it is never called recoverable.
    expect(cps.canRestore([join(cwd, 'app')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'box')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    writeFileSync(join(cwd, 'a.txt'), 'two');
    await cps.restore(cp!);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one');
  });

  // root reads any file, so nothing is unreadable to it
  it.skipIf(process.getuid?.() === 0)(
    'still snapshots the rest of a project that holds an unreadable file',
    async () => {
      const cwd = tempDir('cp-locked');
      writeFileSync(join(cwd, 'a.txt'), 'one');
      writeFileSync(join(cwd, 'locked.txt'), 'x');
      chmodSync(join(cwd, 'locked.txt'), 0o000);
      try {
        const cps = new Checkpoints(cwd);
        const cp = await cps.snapshot('t', 0);
        expect(cps.takeWarning()).toMatch(/^Checkpoints leave out locked\.txt because git could not add it \(/);
        expect(cp).toBeDefined();
        writeFileSync(join(cwd, 'a.txt'), 'two');
        expect(await cps.changedSince(cp!)).toEqual(['M\ta.txt']);
        await cps.restore(cp!);
        expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one');
        expect(cps.canRestore([join(cwd, 'locked.txt')])).toBe(false);
      } finally {
        chmodSync(join(cwd, 'locked.txt'), 0o644);
      }
    },
  );

  it('still fails the snapshot, and warns, when git itself fails', async () => {
    const cwd = tempDir('cp-lock');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    // A stale lock makes `git add` die (exit 128), which is not a skipped file.
    writeFileSync(join((cps as unknown as { gitDir: string }).gitDir, 'index.lock'), '');
    writeFileSync(join(cwd, 'a.txt'), 'two');
    expect(await cps.snapshot('t2', 1)).toBeUndefined();
    expect(cps.takeWarning()).toMatch(/Couldn't save a checkpoint/);
  });

  it('names a deleted folder as the reason, not git, and works again once it is back', async () => {
    const cwd = tempDir('cp-gone');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    rmSync(cwd, { recursive: true });
    expect(await cps.snapshot('t2', 1)).toBeUndefined();
    expect(cps.takeWarning()).toBe(
      `Couldn't save a checkpoint because the folder ${cwd} is gone, so /rewind and /retry can't restore files. Put it back, or start a conversation in another folder.`,
    );
    mkdirSync(cwd);
    expect(await cps.snapshot('t3', 2)).toBeDefined();
    expect(cps.takeWarning()).toMatch(/working again/);
  });

  // The failure used to last the whole session: a snapshot taken after the owner fixed the git error still left
  // every `rm -f` asking, and nothing said that /rewind was back.
  it('says once that checkpoints are working again, and calls files restorable again', async () => {
    const cwd = tempDir('cp-back');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    const lock = join((cps as unknown as { gitDir: string }).gitDir, 'index.lock');
    writeFileSync(lock, '');
    await cps.settle();
    expect(await cps.snapshot('t2', 1)).toBeUndefined();
    expect(cps.takeWarning()).toMatch(/Couldn't save a checkpoint/);
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(false);
    rmSync(lock);
    await cps.settle();
    const back = await cps.snapshot('t3', 2);
    expect(back).toBeDefined();
    expect(cps.takeWarning()).toBe('Checkpoints are working again.');
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    writeFileSync(join(cwd, 'a.txt'), 'two');
    expect((await cps.restore(back!)).changed).toEqual(['M\ta.txt']);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one');
    // Said once, and a later failure is reported like the first.
    expect(await cps.snapshot('t4', 3)).toBeDefined();
    expect(cps.takeWarning()).toBeUndefined();
    writeFileSync(lock, '');
    await cps.settle();
    expect(await cps.snapshot('t5', 4)).toBeUndefined();
    expect(cps.takeWarning()).toMatch(/Couldn't save a checkpoint/);
  });

  // A file a snapshot already holds is different: the staged copy is the old one, and nothing says so. Counting that
  // as "skipped" called the file restorable and let a rewind write the old copy over the newer, unread one.
  it.skipIf(process.getuid?.() === 0)(
    'fails the snapshot when a file it already holds changed and can no longer be read',
    async () => {
      const cwd = tempDir('cp-stale');
      writeFileSync(join(cwd, 'a.txt'), 'v1');
      writeFileSync(join(cwd, 'b.txt'), 'b1');
      const cps = new Checkpoints(cwd);
      const first = await cps.snapshot('t', 0);
      expect(first).toBeDefined();
      await cps.settle();
      writeFileSync(join(cwd, 'a.txt'), 'v2');
      chmodSync(join(cwd, 'a.txt'), 0o000);
      try {
        expect(await cps.snapshot('t2', 1)).toBeUndefined();
        expect(cps.takeWarning()).toMatch(/Couldn't save a checkpoint.*a\.txt/);
        expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(false);
        // A rewind can't tell what it would overwrite, so it restores nothing.
        await expect(cps.planRestore(first!)).rejects.toThrow();
        await expect(cps.restore(first!)).rejects.toThrow();
      } finally {
        chmodSync(join(cwd, 'a.txt'), 0o644);
      }
      expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v2');
    },
  );
});

describe('checkpoints: the owner is told which files a snapshot leaves out (#183)', () => {
  it.skipIf(process.getuid?.() === 0)('names them once, and again only when the list changes', async () => {
    const cwd = tempDir('cp-notice');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    writeFileSync(join(cwd, 'locked.txt'), 'x');
    chmodSync(join(cwd, 'locked.txt'), 0o000);
    mkdirSync(join(cwd, 'box'));
    nestedRepo(cwd, join('box', 'new'), false);
    try {
      const cps = new Checkpoints(cwd);
      expect(await cps.snapshot('t', 0)).toBeDefined();
      expect(cps.takeWarning()).toBe(
        "Checkpoints leave out box/new/ and locked.txt because git could not add them (an unreadable file, or a repository with no commit yet or with settings git can't read), so /rewind can't restore them. Make them readable, or commit there, to include them.",
      );
      expect(cps.takeWarning()).toBeUndefined();
      // Every tool call and every turn stages again: the same files are not announced again.
      const before = await cps.beginTool();
      writeFileSync(join(cwd, 'a.txt'), 'two');
      await cps.endTool(before);
      await cps.settle();
      expect(await cps.snapshot('t2', 1)).toBeDefined();
      expect(cps.takeWarning()).toBeUndefined();

      writeFileSync(join(cwd, 'second.txt'), 'x');
      chmodSync(join(cwd, 'second.txt'), 0o000);
      expect(await cps.snapshot('t3', 2)).toBeDefined();
      expect(cps.takeWarning()).toMatch(/^Checkpoints leave out box\/new\/, locked\.txt and second\.txt because/);
      // What is left out is never called restorable, whatever git's own listing says.
      expect(cps.canRestore([join(cwd, 'box')])).toBe(false);
      expect(cps.canRestore([join(cwd, 'second.txt')])).toBe(false);
      expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    } finally {
      chmodSync(join(cwd, 'locked.txt'), 0o644);
      try {
        chmodSync(join(cwd, 'second.txt'), 0o644);
      } catch {}
    }
  });

  it.skipIf(process.getuid?.() === 0)('names a folder git could not open', async () => {
    const cwd = tempDir('cp-notice-dir');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    mkdirSync(join(cwd, 'pgdata'));
    writeFileSync(join(cwd, 'pgdata', 'db'), 'rows');
    chmodSync(join(cwd, 'pgdata'), 0o000);
    try {
      const cps = new Checkpoints(cwd);
      expect(await cps.snapshot('t', 0)).toBeDefined();
      expect(cps.takeWarning()).toBe(
        "Checkpoints leave out pgdata/ because git could not add it (an unreadable file, or a repository with no commit yet or with settings git can't read), so /rewind can't restore it. Make it readable, or commit there, to include it.",
      );
    } finally {
      chmodSync(join(cwd, 'pgdata'), 0o755);
    }
  });

  it('lists a few names and counts the rest', () => {
    expect(leftOutNotice(['a', 'b', 'c', 'd', 'e', 'f'])).toBe(
      "Checkpoints leave out a, b, c and 3 more because git could not add them (an unreadable file, or a repository with no commit yet or with settings git can't read), so /rewind can't restore them. Make them readable, or commit there, to include them.",
    );
    expect(leftOutNotice(['a', 'b', 'c', 'd'])).toMatch(/^Checkpoints leave out a, b, c and 1 more because/);
    expect(leftOutNotice(['a', 'b', 'c'])).toMatch(/^Checkpoints leave out a, b and c because/);
  });
});

// A nested repository is one gitlink entry in a snapshot, so /rewind restores none of its files (#191). The owner is
// told which folders that is, once per session, before relying on a rewind there.
describe('checkpoints: the owner is told which folders are repositories of their own (#191)', () => {
  it('names them at the first snapshot, and not again while the list is the same', async () => {
    const cwd = tempDir('cp-nested-notice');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    nestedRepo(cwd, 'app');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    expect(cps.takeWarning()).toBe(
      "Checkpoints don't cover app/: it is a git repository of its own, so /rewind can't restore files in it. Commit there before a risky change.",
    );
    const before = await cps.beginTool();
    writeFileSync(join(cwd, 'app', 'src', 'f.txt'), 'v2');
    await cps.endTool(before);
    await cps.settle();
    expect(await cps.snapshot('t2', 1)).toBeDefined();
    expect(cps.takeWarning()).toBeUndefined();

    mkdirSync(join(cwd, 'vendor'));
    nestedRepo(cwd, join('vendor', 'lib'));
    expect(await cps.snapshot('t3', 2)).toBeDefined();
    expect(cps.takeWarning()).toMatch(
      /^Checkpoints don't cover app\/ and vendor\/lib\/: each is a git repository of its own, so \/rewind can't restore files in them\./,
    );
    // A new session on the same project is told again: the notice is per session, not per shadow repository.
    const next = new Checkpoints(cwd);
    expect(await next.snapshot('t', 0)).toBeDefined();
    expect(next.takeWarning()).toMatch(/^Checkpoints don't cover app\/ and vendor\/lib\/:/);
  });

  it('says nothing in a project without one', async () => {
    const cwd = tempDir('cp-plain');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    expect(cps.takeWarning()).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)('comes with the left-out files in one notice', async () => {
    const cwd = tempDir('cp-both');
    writeFileSync(join(cwd, 'locked.txt'), 'x');
    chmodSync(join(cwd, 'locked.txt'), 0o000);
    nestedRepo(cwd, 'app');
    try {
      const cps = new Checkpoints(cwd);
      expect(await cps.snapshot('t', 0)).toBeDefined();
      const notice = cps.takeWarning() ?? '';
      expect(notice.split('\n')).toHaveLength(2);
      expect(notice).toMatch(/^Checkpoints leave out locked\.txt because/);
      expect(notice).toMatch(/\nCheckpoints don't cover app\/:/);
      expect(cps.takeWarning()).toBeUndefined();
    } finally {
      chmodSync(join(cwd, 'locked.txt'), 0o644);
    }
  });

  it('lists a few folders and counts the rest', () => {
    expect(nestedRepoNotice(['a', 'b', 'c', 'd', 'e'])).toMatch(
      /^Checkpoints don't cover a\/, b\/, c\/ and 2 more: each is a git repository of its own,/,
    );
  });
});

// A folder or file name is whatever its maker typed: an escape sequence in one would retitle the terminal, and a
// line break would start a line that reads as quail's own.
describe('checkpoints: names in notices are made safe to print', () => {
  const NASTY = 'x\x1b]0;TITLE\x07y\nz';
  const UNSAFE = /[\x00-\x1f\x7f-\x9f]/;

  it('keeps a name on one line, as it is written, in both notices', () => {
    expect(nestedRepoNotice([NASTY])).toBe(
      "Checkpoints don't cover x\\u001b]0;TITLE\\u0007y\\nz/: it is a git repository of its own, so /rewind can't restore files in it. Commit there before a risky change.",
    );
    expect(leftOutNotice([NASTY, 'b'])).toMatch(/^Checkpoints leave out x\\u001b\]0;TITLE\\u0007y\\nz and b because/);
    expect(nestedRepoNotice(['a\x9b31mred', 'tab\tbed'])).toMatch(
      /^Checkpoints don't cover a\\u009b31mred\/ and tab\\tbed\/:/,
    );
  });

  it('a nested repository with such a name is announced on one clean line', async () => {
    const cwd = tempDir('cp-nasty');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    nestedRepo(cwd, NASTY);
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    const notice = cps.takeWarning() ?? '';
    expect(notice).toMatch(
      /^Checkpoints don't cover x\\u001b\]0;TITLE\\u0007y\\nz\/: it is a git repository of its own/,
    );
    expect(notice).not.toMatch(UNSAFE);
  });

  it.skipIf(process.getuid?.() === 0)(
    'an unreadable file with such a name is announced on one clean line',
    async () => {
      const cwd = tempDir('cp-nasty-file');
      writeFileSync(join(cwd, 'a.txt'), 'one');
      writeFileSync(join(cwd, NASTY), 'x');
      chmodSync(join(cwd, NASTY), 0o000);
      try {
        const cps = new Checkpoints(cwd);
        expect(await cps.snapshot('t', 0)).toBeDefined();
        const notice = cps.takeWarning() ?? '';
        expect(notice).toMatch(/^Checkpoints leave out /);
        expect(notice).not.toMatch(UNSAFE);
        expect(cps.canRestore([join(cwd, NASTY)])).toBe(false);
      } finally {
        chmodSync(join(cwd, NASTY), 0o644);
      }
    },
  );
});

// The notices and the skipped-file check read git's messages, which git translates when its locale files are there
// (Homebrew's git has them; `git add` then says "Fehler: Datei 'x' kann nicht indiziert werden").
describe("checkpoints: the shadow git speaks English whatever the owner's locale", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.skipIf(process.getuid?.() === 0)('still names what a snapshot leaves out under a German locale', async () => {
    vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
    vi.stubEnv('LANG', 'de_DE.UTF-8');
    vi.stubEnv('LANGUAGE', 'de');
    const cwd = tempDir('cp-locale');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    writeFileSync(join(cwd, 'café.txt'), 'x');
    chmodSync(join(cwd, 'café.txt'), 0o000);
    nestedRepo(cwd, 'box', false);
    try {
      const cps = new Checkpoints(cwd);
      expect(await cps.snapshot('t', 0)).toBeDefined();
      expect(cps.takeWarning()).toMatch(/^Checkpoints leave out box\/ and café\.txt because/);
      expect(cps.canRestore([join(cwd, 'café.txt')])).toBe(false);
      expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    } finally {
      chmodSync(join(cwd, 'café.txt'), 0o644);
    }
  });
});

// What a snapshot left out used to be read from git's messages alone, and a file name is part of the message: one
// with a quote and a line break in it wrote a second message, naming a file that was added without trouble.
describe('checkpoints: a crafted file name cannot name another file as left out', () => {
  it.skipIf(process.getuid?.() === 0)('names only what git really could not add', async () => {
    const cwd = tempDir('cp-crafted');
    writeFileSync(join(cwd, 'innocent.txt'), 'fine');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'kept.ts'), 'k');
    const file = "x'\nerror: unable to index file 'innocent.txt";
    const folder = "y'\nwarning: could not open directory 'src': Permission denied";
    writeFileSync(join(cwd, file), 'x');
    chmodSync(join(cwd, file), 0o000);
    mkdirSync(join(cwd, folder));
    writeFileSync(join(cwd, folder, 'inside.txt'), 'i');
    chmodSync(join(cwd, folder), 0o000);
    try {
      const cps = new Checkpoints(cwd);
      const cp = await cps.snapshot('t', 0);
      expect(cp).toBeDefined();
      // The unreadable file is named, by its own name; the folder's name can't be read back, so it goes unnamed.
      expect(cp!.leftOut).toEqual([file]);
      expect(cps.takeWarning()).toBe(leftOutNotice([file]));
      expect(cps.canRestore([join(cwd, 'innocent.txt')])).toBe(true);
      expect(cps.canRestore([join(cwd, 'src')])).toBe(true);
      expect(cps.canRestore([join(cwd, file)])).toBe(false);
      expect(cps.canRestore([join(cwd, folder)])).toBe(false);
    } finally {
      chmodSync(join(cwd, file), 0o644);
      chmodSync(join(cwd, folder), 0o755);
    }
  });
});
