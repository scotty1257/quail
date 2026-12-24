import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Checkpoints, rewindReport, type Untouched } from '../src/git/checkpoints';
import { tempDir } from './helpers';

/**
 * A folder inside the project that is a git repository of its own is one gitlink entry in a checkpoint: a commit id,
 * none of its files. A rewind can't restore anything in it, and must neither claim it did nor delete what is there
 * (#191, #192).
 */

// Some ten git commands a turn: past vitest's 5 s limit on a busy Mac.
vi.setConfig({ testTimeout: 30_000 });

/** git in `cwd` with no user or system config, so the developer's settings (signing, hooks) can't change a result. */
function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: 'ignore',
  });
}

/** A committed repository at `project/name` with `src/f.txt` = v1. */
function nestedRepo(project: string, name: string): string {
  const repo = join(project, name);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'f.txt'), 'v1');
  git(repo, 'init', '--quiet');
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'init');
  return repo;
}

const read = (...parts: string[]) => (existsSync(join(...parts)) ? readFileSync(join(...parts), 'utf8') : 'MISSING');
const NONE: Untouched = { nested: [], former: [], lost: [], leftOut: [], older: [], tooBig: [] };

/** A project with `a.txt` = one and a nested repository `app`, snapshotted once. */
async function project(name: string) {
  const cwd = tempDir(name);
  writeFileSync(join(cwd, 'a.txt'), 'one');
  nestedRepo(cwd, 'app');
  const cps = new Checkpoints(cwd);
  const first = await cps.snapshot('t', 0);
  expect(first).toBeDefined();
  return { cwd, cps, first: first! };
}

/** One tool call of quail's, which stages the work tree before and after it. */
async function toolCall(cps: Checkpoints, run: () => void) {
  const before = await cps.beginTool();
  run();
  await cps.endTool(before);
}

describe('a rewind in a project with a nested repository (#191)', () => {
  it('restores the project, leaves the repository as it is, and says so', async () => {
    const { cwd, cps, first } = await project('rw-nested');
    await toolCall(cps, () => {
      writeFileSync(join(cwd, 'a.txt'), 'two');
      writeFileSync(join(cwd, 'app', 'src', 'f.txt'), 'v2');
    });
    await cps.settle();
    const plan = await cps.planRestore(first);
    expect(plan.untouched).toEqual({ ...NONE, nested: ['app'] });
    const done = await cps.restore(first);
    expect(done.changed).toEqual(['M\ta.txt']);
    expect(done.untouched).toEqual({ ...NONE, nested: ['app'] });
    expect(read(cwd, 'a.txt')).toBe('one');
    expect(read(cwd, 'app', 'src', 'f.txt')).toBe('v2');
  });

  it('does not count a new commit in the repository as a restored file', async () => {
    const { cwd, cps, first } = await project('rw-ahead');
    await toolCall(cps, () => {
      writeFileSync(join(cwd, 'app', 'src', 'g.txt'), 'g');
      git(join(cwd, 'app'), 'add', '-A');
      git(join(cwd, 'app'), 'commit', '--quiet', '-m', 'two');
    });
    await cps.settle();
    expect((await cps.planRestore(first)).conflicts).toEqual([]);
    const done = await cps.restore(first);
    expect(done.changed).toEqual([]);
    expect(done.untouched.nested).toEqual(['app']);
    expect(read(cwd, 'app', 'src', 'g.txt')).toBe('g');
  });

  it('leaves a repository made since the checkpoint in place, with or without files to keep', async () => {
    for (const keep of [[], ['b.txt']]) {
      const { cwd, cps, first } = await project('rw-new');
      await toolCall(cps, () => {
        writeFileSync(join(cwd, 'a.txt'), 'two');
        writeFileSync(join(cwd, 'b.txt'), 'made since');
        nestedRepo(cwd, 'lib');
      });
      await cps.settle();
      const done = await cps.restore(first, { keep });
      // app/ is clean and where the checkpoint left it, so only the new repository is named.
      expect(done.untouched.nested).toEqual(['lib']);
      expect(done.changed).not.toContain('A\tlib');
      expect(read(cwd, 'a.txt')).toBe('one');
      expect(read(cwd, 'lib', 'src', 'f.txt')).toBe('v1');
      expect(existsSync(join(cwd, 'lib', '.git'))).toBe(true);
      expect(read(cwd, 'b.txt')).toBe(keep.length ? 'made since' : 'MISSING');
    }
  });

  it('says a repository deleted since the checkpoint could not be brought back', async () => {
    const { cwd, cps, first } = await project('rw-gone');
    await toolCall(cps, () => rmSync(join(cwd, 'app'), { recursive: true, force: true }));
    await cps.settle();
    const done = await cps.restore(first);
    expect(done.untouched).toEqual({ ...NONE, lost: ['app'] });
    expect(done.changed).toEqual([]);
  });

  // A submodule nobody touched would otherwise get the line on every rewind and retry, "no file changes" included.
  it('does not name a repository with nothing uncommitted in it, whose commit did not move', async () => {
    const { cwd, cps, first } = await project('rw-clean');
    await toolCall(cps, () => writeFileSync(join(cwd, 'a.txt'), 'two'));
    await cps.settle();
    expect((await cps.planRestore(first)).untouched).toEqual(NONE);
    expect(await cps.restore(first)).toEqual({ changed: ['M\ta.txt'], untouched: NONE });
    const again = await cps.snapshot('t2', 1);
    await cps.settle();
    expect(await cps.restore(again!)).toEqual({ changed: [], untouched: NONE });
  });

  it('names one with an untracked file in it', async () => {
    const { cwd, cps, first } = await project('rw-untracked');
    await toolCall(cps, () => writeFileSync(join(cwd, 'app', 'new.txt'), 'new'));
    await cps.settle();
    expect((await cps.restore(first)).untouched).toEqual({ ...NONE, nested: ['app'] });
  });

  // Fail towards telling: a repository quail could not ask is named.
  it('names one whose state git could not report', async () => {
    const { cps, first } = await project('rw-unasked');
    await cps.settle();
    vi.spyOn(cps as unknown as { repoStatus: () => Promise<string> }, 'repoStatus').mockRejectedValue(
      new Error('git status timed out'),
    );
    expect((await cps.restore(first)).untouched).toEqual({ ...NONE, nested: ['app'] });
  });

  it('asks at most eight repositories, and names the rest unasked', async () => {
    const cwd = tempDir('rw-many');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const names = Array.from({ length: 10 }, (_, i) => `r${i}`);
    for (const name of names) nestedRepo(cwd, name);
    const cps = new Checkpoints(cwd);
    const first = await cps.snapshot('t', 0);
    await cps.settle();
    expect((await cps.restore(first!)).untouched).toEqual({ ...NONE, nested: ['r8', 'r9'] });
  });

  it('a project without one reports nothing left alone', async () => {
    const cwd = tempDir('rw-plain');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    const first = await cps.snapshot('t', 0);
    writeFileSync(join(cwd, 'a.txt'), 'two');
    expect(await cps.restore(first!)).toEqual({ changed: ['M\ta.txt'], untouched: NONE });
  });
});

describe('an ignored file in a nested repository that a file tool of quail edits', () => {
  it('stops neither the next checkpoints nor a rewind', async () => {
    const { cwd, cps, first } = await project('rw-nested-ignored');
    writeFileSync(join(cwd, 'app', '.gitignore'), '.env\n');
    writeFileSync(join(cwd, 'app', '.env'), 'KEY=old');
    await cps.adoptIgnored(join(cwd, 'app', '.env'));
    await toolCall(cps, () => writeFileSync(join(cwd, 'app', '.env'), 'KEY=new'));
    await cps.settle();
    expect(await cps.snapshot('next', 1)).toBeDefined();
    await toolCall(cps, () => writeFileSync(join(cwd, 'a.txt'), 'two'));
    await cps.settle();
    await cps.restore(first);
    expect([read(cwd, 'a.txt'), read(cwd, 'app', '.env')]).toEqual(['one', 'KEY=new']);
  });
});

describe('an ignored file that a file tool of quail edits, in a folder that is something else later', () => {
  /** What takes the place of the folder `conf`, which is gone. */
  const places: [string, (cwd: string) => void][] = [
    ['a link to a folder', (cwd) => symlinkSync('app', join(cwd, 'conf'))],
    ['a git repository', (cwd) => nestedRepo(cwd, 'conf')],
  ];

  it.each(places)('stops neither the next checkpoints nor a rewind when it is %s', async (_what, place) => {
    const { cwd, cps } = await project('rw-adopted-folder');
    mkdirSync(join(cwd, 'conf'));
    writeFileSync(join(cwd, 'conf', '.env'), 'KEY=old');
    writeFileSync(join(cwd, '.gitignore'), '.env\n');
    await cps.snapshot('edits it', 1);
    await cps.adoptIgnored(join(cwd, 'conf', '.env'));
    await toolCall(cps, () => writeFileSync(join(cwd, 'conf', '.env'), 'KEY=new'));
    await cps.settle();
    rmSync(join(cwd, 'conf'), { recursive: true });
    await cps.snapshot('without the folder', 2);
    place(cwd);
    writeFileSync(join(cwd, 'conf', '.env'), 'KEY=mine');
    const last = await cps.snapshot('with the other one', 3);
    expect(last).toBeDefined();
    await toolCall(cps, () => writeFileSync(join(cwd, 'a.txt'), 'two'));
    await cps.settle();
    await cps.restore(last!);
    expect([read(cwd, 'a.txt'), read(cwd, 'conf', '.env')]).toEqual(['one', 'KEY=mine']);
  });
});

describe('a folder that becomes a git repository after quail moved a file out of it', () => {
  it('is left alone, so a rewind asks before it deletes the file under its new name (#494)', async () => {
    const cwd = tempDir('rw-becomes');
    mkdirSync(join(cwd, 'lib'));
    writeFileSync(join(cwd, 'lib', 'z.md'), 'mine');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('t', 0))!;
    await toolCall(cps, () => {
      mkdirSync(join(cwd, 'docs'));
      renameSync(join(cwd, 'lib', 'z.md'), join(cwd, 'docs', 'z.md'));
    });
    await toolCall(cps, () => nestedRepo(cwd, 'lib'));
    await cps.settle();
    const { conflicts } = await cps.planRestore(cp);
    expect(conflicts).toEqual(['docs/z.md']);
    await cps.restore(cp, { keep: conflicts });
    expect(read(cwd, 'docs', 'z.md')).toBe('mine');
  });
});

describe('a folder that stops being a git repository joins the checkpoints (#192)', () => {
  const dropGit = (cwd: string) => rmSync(join(cwd, 'app', '.git'), { recursive: true, force: true });

  it('holds its files from the next snapshot on', async () => {
    const { cwd, cps } = await project('rw-stale');
    const f = join(cwd, 'app', 'src', 'f.txt');
    expect(cps.canRestore([f])).toBe(false);
    dropGit(cwd);
    await cps.settle();
    const second = await cps.snapshot('t2', 1);
    expect(cps.canRestore([f])).toBe(true);
    // And they come back: this is the file the stale entry lost.
    await toolCall(cps, () => rmSync(join(cwd, 'app'), { recursive: true, force: true }));
    await cps.settle();
    const done = await cps.restore(second!);
    expect(done.changed).toEqual(['D\tapp/src/f.txt']);
    expect(done.untouched).toEqual(NONE);
    expect(read(f)).toBe('v1');
  });

  it('a rewind to a checkpoint from after that point restores its files like any others', async () => {
    const { cwd, cps } = await project('rw-after');
    dropGit(cwd);
    await cps.settle();
    const second = await cps.snapshot('t2', 1);
    await toolCall(cps, () => {
      writeFileSync(join(cwd, 'app', 'src', 'f.txt'), 'v2');
      writeFileSync(join(cwd, 'app', 'src', 'g.txt'), 'made since');
    });
    await cps.settle();
    expect((await cps.planRestore(second!)).conflicts).toEqual([]);
    const done = await cps.restore(second!);
    expect(done.changed.sort()).toEqual(['A\tapp/src/g.txt', 'M\tapp/src/f.txt']);
    expect(done.untouched).toEqual(NONE);
    expect(read(cwd, 'app', 'src', 'f.txt')).toBe('v1');
    expect(read(cwd, 'app', 'src', 'g.txt')).toBe('MISSING');
  });

  it('a rewind to a checkpoint from before that point keeps its files, and says so', async () => {
    // With nothing else to keep and with a file to keep: both must leave app/.
    for (const keep of [[], ['a.txt']]) {
      const { cwd, cps, first } = await project('rw-before');
      dropGit(cwd);
      await cps.settle();
      await cps.snapshot('t2', 1);
      await toolCall(cps, () => {
        writeFileSync(join(cwd, 'a.txt'), 'two');
        writeFileSync(join(cwd, 'app', 'src', 'f.txt'), 'v2');
        writeFileSync(join(cwd, 'app', 'src', 'g.txt'), 'made since');
      });
      await cps.settle();
      const plan = await cps.planRestore(first);
      expect(plan.changed).toEqual(['M\ta.txt']);
      expect(plan.conflicts).toEqual([]);
      expect(plan.untouched).toEqual({ ...NONE, former: ['app'] });
      // To that checkpoint every file in app/ was "made since": an ordinary rewind deletes them.
      const done = await cps.restore(first, { keep });
      expect(done.untouched).toEqual({ ...NONE, former: ['app'] });
      expect(read(cwd, 'app', 'src', 'f.txt')).toBe('v2');
      expect(read(cwd, 'app', 'src', 'g.txt')).toBe('made since');
      expect(read(cwd, 'a.txt')).toBe(keep.length ? 'two' : 'one');
    }
  });

  it('keeps the files when the repository is dropped and rewound within one turn', async () => {
    const { cwd, cps, first } = await project('rw-same-turn');
    await toolCall(cps, () => {
      dropGit(cwd);
      writeFileSync(join(cwd, 'app', 'src', 'f.txt'), 'v2');
    });
    await cps.settle();
    const done = await cps.restore(first);
    expect(done.untouched).toEqual({ ...NONE, former: ['app'] });
    expect(done.changed).toEqual([]);
    expect(read(cwd, 'app', 'src', 'f.txt')).toBe('v2');
  });

  // The stale entry is dropped at a snapshot or a rewind, not in the middle of a turn: there the change (one path
  // turning into a folder of them) would break the turn's record, and a rewind would ask about quail's own edits.
  it("still tells quail's edits from the owner's after the owner drops the repository mid-turn", async () => {
    const { cwd, cps, first } = await project('rw-owner');
    await toolCall(cps, () => writeFileSync(join(cwd, 'a.txt'), 'two'));
    dropGit(cwd);
    expect(cps.canRestore([join(cwd, 'app', 'src', 'f.txt')])).toBe(false);
    await toolCall(cps, () => writeFileSync(join(cwd, 'b.txt'), 'made by quail'));
    await cps.settle();
    const plan = await cps.planRestore(first);
    expect(plan.changed.sort()).toEqual(['A\tb.txt', 'M\ta.txt']);
    expect(plan.conflicts).toEqual([]);
    expect(plan.untouched).toEqual({ ...NONE, former: ['app'] });
  });

  it('holds a plain folder made where a repository was moved away from, and names the repository where it is now', async () => {
    const { cwd, cps } = await project('rw-moved');
    cps.takeWarning();
    renameSync(join(cwd, 'app'), join(cwd, 'app2'));
    mkdirSync(join(cwd, 'app'));
    writeFileSync(join(cwd, 'app', 'new.txt'), 'new');
    await cps.settle();
    expect(await cps.snapshot('t2', 1)).toBeDefined();
    expect(cps.canRestore([join(cwd, 'app')])).toBe(true);
    expect(cps.canRestore([join(cwd, 'app2')])).toBe(false);
    expect(cps.takeWarning()).toMatch(/^Checkpoints don't cover app2\/:/);
  });

  // On the Mac's file system `App` and `app` are one folder. Compared by case, the files read as made since in a
  // folder of another name, next to a line saying the folder was kept.
  it('keeps the files when the folder was also renamed in case only', async () => {
    const cwd = tempDir('rw-case');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    nestedRepo(cwd, 'App');
    const cps = new Checkpoints(cwd);
    const first = await cps.snapshot('t', 0);
    await toolCall(cps, () => {
      renameSync(join(cwd, 'App'), join(cwd, 'app'));
      rmSync(join(cwd, 'app', '.git'), { recursive: true, force: true });
    });
    await cps.settle();
    await cps.snapshot('t2', 1);
    await toolCall(cps, () => writeFileSync(join(cwd, 'a.txt'), 'two'));
    await cps.settle();
    const plan = await cps.planRestore(first!);
    expect(plan.changed).toEqual(['M\ta.txt']);
    expect(plan.conflicts).toEqual([]);
    const done = await cps.restore(first!);
    expect(done.changed).toEqual(['M\ta.txt']);
    // One folder, named once: kept where the file system folds case, not brought back where it does not.
    expect([...done.untouched.former, ...done.untouched.lost]).toEqual(['App']);
    expect(done.untouched.older).toEqual([]);
    expect(read(cwd, 'app', 'src', 'f.txt')).toBe('v1');
  });

  it('finds an entry left stale by an earlier session', async () => {
    const { cwd } = await project('rw-resume');
    dropGit(cwd);
    const later = new Checkpoints(cwd);
    expect(await later.snapshot('t', 0)).toBeDefined();
    expect(later.canRestore([join(cwd, 'app', 'src', 'f.txt')])).toBe(true);
    expect(later.takeWarning()).toBeUndefined();
  });

  it('a repository made and unmade between two snapshots is plain files to the next one', async () => {
    const cwd = tempDir('rw-brief');
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    const first = await cps.snapshot('t', 0);
    await toolCall(cps, () => nestedRepo(cwd, 'app'));
    await toolCall(cps, () => dropGit(cwd));
    await cps.settle();
    // The files were made since that checkpoint and are no repository now: the rewind removes them, as it says.
    const done = await cps.restore(first!);
    expect(done.changed).toEqual(['A\tapp/src/f.txt']);
    expect(done.untouched).toEqual(NONE);
    expect(read(cwd, 'app', 'src', 'f.txt')).toBe('MISSING');
  });
});

describe('a folder that was a repository at the checkpoint, further cases', () => {
  it('keeps a plain file that stands where the repository was', async () => {
    const { cwd, cps, first } = await project('rw-file');
    await toolCall(cps, () => {
      rmSync(join(cwd, 'app'), { recursive: true, force: true });
      writeFileSync(join(cwd, 'app'), 'now a file');
      writeFileSync(join(cwd, 'a.txt'), 'two');
    });
    await cps.settle();
    const done = await cps.restore(first);
    expect(done.changed).toEqual(['M\ta.txt']);
    expect(done.untouched).toEqual({ ...NONE, former: ['app'] });
    expect(read(cwd, 'app')).toBe('now a file');
    expect(read(cwd, 'a.txt')).toBe('one');
  });

  // The staging that takes the folder's files in can itself leave some out: they join what the snapshot left out.
  it.skipIf(process.getuid?.() === 0)('names a file it could not read in the folder as left out', async () => {
    const { cwd, cps } = await project('rw-drop-locked');
    cps.takeWarning();
    writeFileSync(join(cwd, 'top.txt'), 'x');
    chmodSync(join(cwd, 'top.txt'), 0o000);
    writeFileSync(join(cwd, 'app', 'locked.txt'), 'x');
    chmodSync(join(cwd, 'app', 'locked.txt'), 0o000);
    rmSync(join(cwd, 'app', '.git'), { recursive: true, force: true });
    await cps.settle();
    try {
      const second = await cps.snapshot('t2', 1);
      expect(second!.leftOut).toEqual(['app/locked.txt', 'top.txt']);
      expect(cps.takeWarning()).toMatch(/^Checkpoints leave out app\/locked\.txt and top\.txt because/);
      expect(cps.canRestore([join(cwd, 'app')])).toBe(false);
      expect(cps.canRestore([join(cwd, 'app', 'src')])).toBe(true);
    } finally {
      chmodSync(join(cwd, 'top.txt'), 0o644);
      chmodSync(join(cwd, 'app', 'locked.txt'), 0o644);
    }
  });
});

describe('when git cannot be read', () => {
  type Git = (args: string[], ...rest: unknown[]) => Promise<{ stdout: string; stderr: string }>;
  /** Make the shadow git answer `fail(args)` for some commands and run the rest. */
  function breakGit(
    cps: Checkpoints,
    fail: (args: string[]) => Promise<{ stdout: string; stderr: string }> | undefined,
  ) {
    const real = (cps as unknown as { git: Git }).git.bind(cps);
    vi.spyOn(cps as unknown as { git: Git }, 'git').mockImplementation(
      (args, ...rest) => fail(args) ?? real(args, ...rest),
    );
  }

  // The list of nested repositories feeds a notice and two guards. Failing to read it must not cost the snapshot,
  // and must not let a guard answer as if there were none.
  it('a snapshot survives a failure to list the nested repositories, and canRestore answers no until it can', async () => {
    const { cwd, cps } = await project('rw-nolist');
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    expect(cps.takeWarning()).toMatch(/^Checkpoints don't cover app\//);
    await cps.settle();
    breakGit(cps, (args) => (args.includes('--stage') ? Promise.reject(new Error('index unreadable')) : undefined));
    expect(await cps.snapshot('t2', 1)).toBeDefined();
    expect(cps.takeWarning()).toBeUndefined();
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(false);
    vi.restoreAllMocks();
    await cps.settle();
    expect(await cps.snapshot('t3', 2)).toBeDefined();
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
  });

  it('a rewind stops before touching anything when the list of changes is not what git prints', async () => {
    const { cwd, cps, first } = await project('rw-garbled');
    await toolCall(cps, () => writeFileSync(join(cwd, 'a.txt'), 'two'));
    await cps.settle();
    breakGit(cps, (args) =>
      args.includes('--raw') ? Promise.resolve({ stdout: 'M\0a.txt\0', stderr: '' }) : undefined,
    );
    await expect(cps.planRestore(first)).rejects.toThrow(/could not read git's list of changes/);
    await expect(cps.restore(first)).rejects.toThrow(/could not read git's list of changes/);
    expect(read(cwd, 'a.txt')).toBe('two');
    expect(cps.list).toHaveLength(1);
  });
});

describe('what /rewind says about folders it left alone', () => {
  it('names a nested repository, in the summary and on a line of its own', () => {
    const r = rewindReport(['M\ta.txt'], { ...NONE, nested: ['app'] });
    expect(r.summary).toBe('restored 1 file, left 1 folder as it is');
    expect(r.lines).toContain('/rewind left `app/` as it is: it is a git repository of its own.');
  });

  it('is not a clean rewind when the only thing to say is what it left', () => {
    const r = rewindReport([], { ...NONE, nested: ['app', 'vendor/lib'] });
    expect(r.summary).toBe('no file changes, left 2 folders as they are');
    expect(r.lines).toEqual([
      '/rewind left `app/` and `vendor/lib/` as they are: each is a git repository of its own.',
    ]);
  });

  it('says why it kept the files of a folder that was a repository at the checkpoint, and what it could not bring back', () => {
    const r = rewindReport([], { ...NONE, former: ['app'], lost: ['gone'] });
    expect(r.summary).toBe('no file changes, left 2 folders as they are');
    expect(r.lines).toEqual([
      '/rewind kept the files in `app/` as they are: it was a git repository of its own at that checkpoint, so the checkpoint holds none of its files.',
      '',
      '/rewind could not bring back `gone/`: it was a git repository of its own at that checkpoint, so the checkpoint holds none of its files.',
    ]);
  });

  it('makes names safe to print, and counts past three', () => {
    const r = rewindReport([], { ...NONE, nested: ['a\x1b]0;T\x07b\nc', 'd', 'e', 'f', 'g'] });
    expect(r.lines).toEqual([
      '/rewind left `ab c/`, `d/`, `e/` and 2 more as they are: each is a git repository of its own.',
    ]);
  });

  it('says what it always said when nothing was left alone', () => {
    expect(rewindReport(['M\ta.txt'], NONE)).toEqual(rewindReport(['M\ta.txt']));
    expect(rewindReport([])).toEqual({ summary: 'no file changes', lines: [] });
  });
});
