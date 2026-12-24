import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Checkpoints, RestoreError, rewindReport, type Untouched } from '../src/git/checkpoints';
import { tempDir } from './helpers';

// Each snapshot, tool call and restore here runs git several times: past vitest's 5 s limit on a busy Mac.
vi.setConfig({ testTimeout: 30_000 });

/**
 * A rewind deletes what was "made since the checkpoint": every path staged now that the checkpoint lacks. A file can
 * be on disk when a checkpoint is taken and still not be in it (git could not add it, or an ignore rule covered it).
 * Once one of quail's own commands makes such a file stageable, it looks made since, and the rewind deleted it
 * (#205). A rewind now deletes a file only when quail can show the checkpoint is not missing it.
 */

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: 'ignore',
  });
}

const read = (...parts: string[]) => (existsSync(join(...parts)) ? readFileSync(join(...parts), 'utf8') : 'MISSING');
const NONE: Untouched = { nested: [], former: [], lost: [], leftOut: [], older: [], tooBig: [] };
const notRoot = process.getuid?.() !== 0;

/** One tool call of quail's, which stages the work tree before and after it. */
async function toolCall(cps: Checkpoints, run: () => void) {
  const before = await cps.beginTool();
  run();
  await cps.endTool(before);
}

/** A project with `a.txt` = one, set up further by `prepare`, then snapshotted once. */
async function project(name: string, prepare: (cwd: string) => void = () => {}) {
  const cwd = tempDir(name);
  writeFileSync(join(cwd, 'a.txt'), 'one');
  prepare(cwd);
  const cps = new Checkpoints(cwd);
  const first = await cps.snapshot('t', 0);
  expect(first).toBeDefined();
  cps.takeWarning();
  return { cwd, cps, first: first! };
}

/** A repository at `project/name` with `src/f.txt` = v1, committed or not. */
function nestedRepo(project: string, name: string, commit: boolean) {
  const repo = join(project, name);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'f.txt'), 'v1');
  git(repo, 'init', '--quiet');
  if (!commit) return;
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'init');
}

describe('a rewind keeps a file that was on disk at the checkpoint but not in it (#205)', () => {
  it('a repository with no commit, whose .git quail then removes', async () => {
    const { cwd, cps, first } = await project('lo-nocommit', (cwd) => nestedRepo(cwd, 'app', false));
    expect(first.leftOut).toEqual(['app/']);
    await toolCall(cps, () => {
      rmSync(join(cwd, 'app', '.git'), { recursive: true, force: true });
      writeFileSync(join(cwd, 'a.txt'), 'two');
    });
    await cps.settle();
    const plan = await cps.planRestore(first);
    expect(plan.changed).toEqual(['M\ta.txt']);
    expect(plan.conflicts).toEqual([]);
    expect(plan.untouched).toEqual({ ...NONE, leftOut: ['app/'] });
    const done = await cps.restore(first);
    expect(done.changed).toEqual(['M\ta.txt']);
    expect(done.untouched).toEqual({ ...NONE, leftOut: ['app/'] });
    expect(read(cwd, 'app', 'src', 'f.txt')).toBe('v1');
    expect(read(cwd, 'a.txt')).toBe('one');
  });

  it('a repository quail renames and then strips of its .git', async () => {
    const { cwd, cps, first } = await project('lo-renamed', (cwd) => nestedRepo(cwd, 'app', true));
    await toolCall(cps, () => {
      renameSync(join(cwd, 'app'), join(cwd, 'web'));
      rmSync(join(cwd, 'web', '.git'), { recursive: true, force: true });
    });
    await cps.settle();
    const plan = await cps.planRestore(first);
    expect(plan.changed).toEqual([]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.untouched).toEqual({ ...NONE, lost: ['app'], older: ['web/src/f.txt'] });
    const done = await cps.restore(first);
    expect(done.untouched).toEqual({ ...NONE, lost: ['app'], older: ['web/src/f.txt'] });
    expect(read(cwd, 'web', 'src', 'f.txt')).toBe('v1');
  });

  it.skipIf(!notRoot)('an unreadable file quail then makes readable', async () => {
    const { cwd, cps, first } = await project('lo-locked', (cwd) => {
      writeFileSync(join(cwd, 'locked.txt'), 'was here all along');
      chmodSync(join(cwd, 'locked.txt'), 0o000);
    });
    try {
      expect(first.leftOut).toEqual(['locked.txt']);
      await toolCall(cps, () => chmodSync(join(cwd, 'locked.txt'), 0o644));
      await cps.settle();
      expect((await cps.planRestore(first)).conflicts).toEqual([]);
      const done = await cps.restore(first);
      expect(done.changed).toEqual([]);
      expect(done.untouched).toEqual({ ...NONE, leftOut: ['locked.txt'] });
      expect(read(cwd, 'locked.txt')).toBe('was here all along');
    } finally {
      if (existsSync(join(cwd, 'locked.txt'))) chmodSync(join(cwd, 'locked.txt'), 0o644);
    }
  });

  // The file's creation time is new here, so only the name the checkpoint recorded shows it was there.
  it.skipIf(!notRoot)('an unreadable file quail then replaces with a new one of the same name', async () => {
    const { cwd, cps, first } = await project('lo-replaced', (cwd) => {
      writeFileSync(join(cwd, 'locked.txt'), 'old');
      chmodSync(join(cwd, 'locked.txt'), 0o000);
    });
    await toolCall(cps, () => {
      writeFileSync(join(cwd, 'locked.tmp'), 'rewritten');
      renameSync(join(cwd, 'locked.tmp'), join(cwd, 'locked.txt'));
    });
    await cps.settle();
    const done = await cps.restore(first);
    expect(done.untouched).toEqual({ ...NONE, leftOut: ['locked.txt'] });
    expect(read(cwd, 'locked.txt')).toBe('rewritten');
  });

  it('a file the project ignored, once quail removes the ignore rule', async () => {
    const { cwd, cps, first } = await project('lo-ignored', (cwd) => {
      writeFileSync(join(cwd, '.gitignore'), 'notes/\n');
      mkdirSync(join(cwd, 'notes'));
      writeFileSync(join(cwd, 'notes', 'diary.md'), 'dear diary');
    });
    await toolCall(cps, () => {
      writeFileSync(join(cwd, '.gitignore'), '');
      writeFileSync(join(cwd, 'notes', 'made.md'), 'made by quail');
      writeFileSync(join(cwd, 'made.txt'), 'made by quail');
    });
    await cps.settle();
    // Of an ignored folder the checkpoint records the name alone (listing what is in node_modules/ every turn would
    // be slow), so quail's file in it can't be told from one the owner saved there: it is kept too (#212).
    const untouched = { ...NONE, leftOut: ['notes/made.md'], older: ['notes/diary.md'] };
    const plan = await cps.planRestore(first);
    expect(plan.conflicts).toEqual([]);
    expect(plan.untouched).toEqual(untouched);
    const done = await cps.restore(first);
    // What quail made since the checkpoint anywhere else goes, as it always did.
    expect(done.changed.sort()).toEqual(['A\tmade.txt', 'M\t.gitignore']);
    expect(done.untouched).toEqual(untouched);
    expect(read(cwd, 'notes', 'diary.md')).toBe('dear diary');
    expect(read(cwd, 'notes', 'made.md')).toBe('made by quail');
    expect(read(cwd, 'made.txt')).toBe('MISSING');
    expect(read(cwd, '.gitignore')).toBe('notes/\n');
  });

  it('holds for a checkpoint a resumed session took over', async () => {
    const { cwd, first } = await project('lo-resumed', (cwd) => nestedRepo(cwd, 'app', false));
    const later = new Checkpoints(cwd);
    await later.resume(JSON.parse(JSON.stringify([first])));
    rmSync(join(cwd, 'app', '.git'), { recursive: true, force: true });
    const done = await later.restore(later.list[0]);
    expect(done.untouched).toEqual({ ...NONE, leftOut: ['app/'] });
    expect(read(cwd, 'app', 'src', 'f.txt')).toBe('v1');
  });
});

// An editor that saves by write-then-rename gives an old file a new creation time, so its age does not show that it
// was there at the checkpoint. The ignored paths recorded with the checkpoint do (#212).
describe('a rewind keeps an ignored file the owner saved during the turn, once quail removes the ignore rule', () => {
  /** `notes/` and `*.local` ignored, `logs/` holding nothing but an ignored file, and a checkpoint taken. */
  async function ignoring(name: string) {
    return project(name, (cwd) => {
      writeFileSync(join(cwd, '.gitignore'), 'notes/\n*.local\n*.log\n');
      mkdirSync(join(cwd, 'notes'));
      writeFileSync(join(cwd, 'notes', 'diary.md'), 'monday');
      writeFileSync(join(cwd, 'cfg.local'), 'KEY=1');
      mkdirSync(join(cwd, 'logs'));
      writeFileSync(join(cwd, 'logs', 'run.log'), 'a line');
    });
  }
  /** What an editor does on save. */
  function save(file: string, text: string) {
    writeFileSync(`${file}~`, text);
    renameSync(`${file}~`, file);
  }
  /** The owner saves both ignored files, and then quail empties .gitignore and makes files of its own. */
  async function saveThenUnignore(cwd: string, cps: Checkpoints) {
    await toolCall(cps, () => writeFileSync(join(cwd, 'a.txt'), 'two'));
    save(join(cwd, 'notes', 'diary.md'), 'monday, tuesday');
    save(join(cwd, 'cfg.local'), 'KEY=2');
    await toolCall(cps, () => {
      writeFileSync(join(cwd, '.gitignore'), '*.log\n');
      mkdirSync(join(cwd, 'src'));
      writeFileSync(join(cwd, 'src', 'made.ts'), 'made by quail');
      writeFileSync(join(cwd, 'logs', 'made.txt'), 'made by quail');
    });
    await cps.settle();
  }
  const kept = { ...NONE, leftOut: ['cfg.local', 'notes/diary.md'] };

  it('keeps and names them, and still deletes what quail made in folders that were never ignored', async () => {
    const { cwd, cps, first } = await ignoring('lo-saved');
    await saveThenUnignore(cwd, cps);
    const plan = await cps.planRestore(first);
    expect(plan.conflicts).toEqual([]);
    expect(plan.untouched).toEqual(kept);
    const done = await cps.restore(first);
    expect(done.untouched).toEqual(kept);
    expect(done.changed.sort()).toEqual(['A\tlogs/made.txt', 'A\tsrc/made.ts', 'M\t.gitignore', 'M\ta.txt']);
    expect(read(cwd, 'notes', 'diary.md')).toBe('monday, tuesday');
    expect(read(cwd, 'cfg.local')).toBe('KEY=2');
    expect(read(cwd, 'src', 'made.ts')).toBe('MISSING');
    // `logs/` held only an ignored file, and is not ignored itself.
    expect(read(cwd, 'logs', 'made.txt')).toBe('MISSING');
  });

  it('holds for a checkpoint a resumed session took over', async () => {
    const { cwd, cps, first } = await ignoring('lo-saved-resumed');
    await saveThenUnignore(cwd, cps);
    const later = new Checkpoints(cwd);
    await later.resume(JSON.parse(JSON.stringify([first])));
    const done = await later.restore(later.list[0]);
    expect(done.untouched).toEqual(kept);
    expect(read(cwd, 'notes', 'diary.md')).toBe('monday, tuesday');
    expect(read(cwd, 'src', 'made.ts')).toBe('MISSING');
  });

  it('restores them like any other file from the first checkpoint that holds them', async () => {
    const { cwd, cps } = await ignoring('lo-saved-held');
    await saveThenUnignore(cwd, cps);
    const second = (await cps.snapshot('t2', 1))!;
    await toolCall(cps, () => writeFileSync(join(cwd, 'notes', 'diary.md'), 'gone'));
    await cps.settle();
    const done = await cps.restore(second);
    expect(done).toEqual({ changed: ['M\tnotes/diary.md'], untouched: NONE });
    expect(read(cwd, 'notes', 'diary.md')).toBe('monday, tuesday');
  });

  // Fail closed: without the record, no new file is shown to have been missing at the checkpoint.
  it('keeps every new file when the record of what was ignored is gone, damaged or was never made', async () => {
    for (const how of ['gone', 'damaged', 'never made']) {
      const { cwd, cps, first } = await ignoring(`lo-saved-${how.replace(' ', '-')}`);
      await saveThenUnignore(cwd, cps);
      const dir = join((cps as unknown as { gitDir: string }).gitDir, 'ignored');
      expect(readdirSync(dir)).toEqual([first.ignored]);
      if (how === 'gone') rmSync(dir, { recursive: true, force: true });
      if (how === 'damaged') writeFileSync(join(dir, first.ignored!), 'cut sh');
      if (how === 'never made') first.ignored = undefined;
      const done = await cps.restore(first);
      expect(done.untouched.leftOut, how).toEqual(['cfg.local', 'logs/made.txt', 'notes/diary.md', 'src/made.ts']);
      expect(done.changed.sort(), how).toEqual(['M\t.gitignore', 'M\ta.txt']);
      expect(read(cwd, 'notes', 'diary.md'), how).toBe('monday, tuesday');
    }
  });

  it('a snapshot survives a failure to list what is ignored', async () => {
    const { cwd, cps } = await ignoring('lo-saved-nolist');
    const inner = cps as unknown as { git: (args: string[], ...rest: unknown[]) => Promise<unknown> };
    const git = inner.git.bind(cps);
    inner.git = (args, ...rest) =>
      args.includes('--ignored') ? Promise.reject(new Error('timed out')) : git(args, ...rest);
    const second = await cps.snapshot('t2', 1);
    expect(second).toBeDefined();
    expect(second!.ignored).toBeUndefined();
    expect(cps.takeWarning()).toBeUndefined();
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
  });

  it("still covers what quail's file tools write in an ignored folder (#49)", async () => {
    const { cwd, cps, first } = await ignoring('lo-saved-tool');
    const [diary, made] = [join(cwd, 'notes', 'diary.md'), join(cwd, 'notes', 'made.md')];
    for (const file of [diary, made]) {
      await cps.adoptIgnored(file);
      await toolCall(cps, () => save(file, 'written by quail'));
      await cps.noteWritten(file);
    }
    await cps.settle();
    // The owner's change to quail's file is still asked about.
    writeFileSync(made, 'written by quail, and by me');
    expect((await cps.planRestore(first)).conflicts).toEqual(['notes/made.md']);
    writeFileSync(made, 'written by quail');
    expect((await cps.planRestore(first)).conflicts).toEqual([]);
    const done = await cps.restore(first);
    expect(done.changed.sort()).toEqual(['A\tnotes/made.md', 'M\tnotes/diary.md']);
    expect(done.untouched).toEqual(NONE);
    expect(read(cwd, 'notes', 'diary.md')).toBe('monday');
    expect(read(cwd, 'notes', 'made.md')).toBe('MISSING');
  });
});

// The names git lists at a checkpoint show only what was on disk then. The checkpoint's own .gitignore files show what
// it would have left out, whatever was there (#363).
describe('a rewind keeps a file the owner made while it was ignored, once quail removes the ignore rule', () => {
  function put(cwd: string, path: string, text: string) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  const cases = [
    { rule: 'a rule that matched nothing yet', ignore: 'notes/\n', there: [], made: 'notes/new.md' },
    { rule: 'a pattern that matched another file', ignore: '*.local\n', there: ['old.local'], made: 'new.local' },
    { rule: 'a pattern for what is in a folder', ignore: 'notes/*\n', there: ['notes/old.md'], made: 'notes/new.md' },
    { rule: "one of quail's own rules", ignore: '', there: [], made: 'data.db' },
  ];
  for (const { rule, ignore, there, made } of cases)
    it(rule, async () => {
      const { cwd, cps, first } = await project('lo-rule', (cwd) => {
        writeFileSync(join(cwd, '.gitignore'), ignore);
        for (const path of there) put(cwd, path, 'was there');
      });
      put(cwd, made, 'mine');
      await toolCall(cps, () => {
        writeFileSync(join(cwd, '.gitignore'), '!data.db\n');
        put(cwd, 'src/made.ts', 'made by quail');
      });
      await cps.settle();
      const plan = await cps.planRestore(first);
      expect(plan.conflicts).toEqual([]);
      expect(plan.untouched.leftOut).toEqual([made]);
      const done = await cps.restore(first);
      expect(done.changed.sort()).toEqual(['A\tsrc/made.ts', 'M\t.gitignore']);
      expect(read(cwd, made)).toBe('mine');
      for (const path of there) expect(read(cwd, path)).toBe('was there');
      expect(read(cwd, 'src', 'made.ts')).toBe('MISSING');
    });

  it("a rule for a folder that holds a file of quail's file tools", async () => {
    const { cwd, cps } = await project('lo-rule-tool', (cwd) => {
      writeFileSync(join(cwd, '.gitignore'), 'notes/\n');
      put(cwd, 'notes/diary.md', 'monday');
    });
    await cps.adoptIgnored(join(cwd, 'notes', 'made.md'));
    await toolCall(cps, () => put(cwd, 'notes/made.md', 'made by quail'));
    await cps.settle();
    const second = (await cps.snapshot('t2', 1))!;
    put(cwd, 'notes/new.md', 'mine');
    await toolCall(cps, () => writeFileSync(join(cwd, '.gitignore'), ''));
    await cps.settle();
    const done = await cps.restore(second);
    expect(done.untouched).toEqual({ ...NONE, leftOut: ['notes/new.md'], older: ['notes/diary.md'] });
    expect(read(cwd, 'notes', 'new.md')).toBe('mine');
    expect(read(cwd, 'notes', 'made.md')).toBe('made by quail');
  });

  it('a rule in a folder of its own, but not what that rule leaves in', async () => {
    const { cwd, cps, first } = await project('lo-rule-nested', (cwd) => {
      put(cwd, 'docs/.gitignore', '*.md\n!readme.md\n');
    });
    put(cwd, 'docs/mine.md', 'mine');
    await toolCall(cps, () => {
      rmSync(join(cwd, 'docs', '.gitignore'));
      put(cwd, 'docs/readme.md', 'made by quail');
      put(cwd, 'made.md', 'made by quail');
    });
    await cps.settle();
    const done = await cps.restore(first);
    expect(done.untouched).toEqual({ ...NONE, leftOut: ['docs/mine.md'] });
    expect(done.changed.sort()).toEqual(['A\tdocs/readme.md', 'A\tmade.md', 'D\tdocs/.gitignore']);
    expect(read(cwd, 'docs', 'mine.md')).toBe('mine');
  });

  // Fail closed: without an answer from git, no new file is shown to have been visible at the checkpoint.
  it('every new file when git cannot say what the checkpoint ignored', async () => {
    const { cwd, cps, first } = await project('lo-rule-fails', (cwd) => put(cwd, '.gitignore', 'notes/\n'));
    put(cwd, 'notes/new.md', 'mine');
    await toolCall(cps, () => {
      writeFileSync(join(cwd, '.gitignore'), '');
      put(cwd, 'made.md', 'made by quail');
    });
    await cps.settle();
    const inner = cps as unknown as { git: (args: string[], ...rest: unknown[]) => Promise<unknown> };
    const git = inner.git.bind(cps);
    inner.git = (args, ...rest) =>
      git(args.some((a) => a.startsWith('--work-tree=')) ? ['no-such-command'] : args, ...rest);
    const done = await cps.restore(first);
    expect(done.untouched).toEqual({ ...NONE, leftOut: ['made.md', 'notes/new.md'] });
    expect(read(cwd, 'notes', 'new.md')).toBe('mine');
  });
});

// A tool call can bring a file into view that it did not make: by moving it out of an ignored folder, say. It was on
// disk before the call began, so it is not quail's to delete unasked (#363).
describe('a rewind asks about a file that was there before the tool call that brought it into view', () => {
  it('one the owner saved in an ignored folder that quail then moved', async () => {
    const { cwd, cps, first } = await project('lo-found-moved', (cwd) => {
      writeFileSync(join(cwd, '.gitignore'), 'private/\n');
      mkdirSync(join(cwd, 'private'));
      writeFileSync(join(cwd, 'private', 'key.md'), 'v1');
    });
    writeFileSync(join(cwd, 'private', 'key~'), 'v2');
    renameSync(join(cwd, 'private', 'key~'), join(cwd, 'private', 'key.md'));
    await toolCall(cps, () => renameSync(join(cwd, 'private'), join(cwd, 'open')));
    // A later edit of quail's does not make it quail's.
    await toolCall(cps, () => writeFileSync(join(cwd, 'open', 'key.md'), 'v2, and more'));
    await cps.settle();
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts).toEqual(['open/key.md']);
    await cps.restore(first, { keep: conflicts });
    expect(read(cwd, 'open', 'key.md')).toBe('v2, and more');
  });

  it("one the owner made in view that quail then renamed, also when a subagent's call did", async () => {
    const { cwd, cps, first } = await project('lo-found-renamed');
    const task = await cps.beginTool();
    writeFileSync(join(cwd, 'mine.md'), 'mine');
    await toolCall(cps, () => renameSync(join(cwd, 'mine.md'), join(cwd, 'theirs.md')));
    await cps.endTool(task);
    await cps.settle();
    expect((await cps.planRestore(first)).conflicts).toEqual(['theirs.md']);
  });

  it("but not about quail's own renames, with or without an edit in the same call", async () => {
    const { cwd, cps, first } = await project('lo-found-own', (cwd) => {
      mkdirSync(join(cwd, 'src'));
      writeFileSync(join(cwd, 'src', 'x.ts'), 'x');
      writeFileSync(join(cwd, 'b.txt'), 'b');
    });
    await toolCall(cps, () => writeFileSync(join(cwd, 'src', 'made.ts'), 'made by quail'));
    await toolCall(cps, () => renameSync(join(cwd, 'src'), join(cwd, 'lib')));
    await toolCall(cps, () => {
      renameSync(join(cwd, 'b.txt'), join(cwd, 'c.txt'));
      writeFileSync(join(cwd, 'c.txt'), 'b, edited in place');
    });
    await cps.settle();
    expect((await cps.planRestore(first)).conflicts).toEqual([]);
    const done = await cps.restore(first);
    expect(done.untouched).toEqual(NONE);
    expect(readdirSync(cwd).sort()).toEqual(['a.txt', 'b.txt', 'src']);
    expect(readdirSync(join(cwd, 'src'))).toEqual(['x.ts']);
  });
});

// On the Mac `Readme.md` and `README.md` are one file. git knows that for ASCII letters only, and held `Ärger.md` and
// `ärger.md` as two files: a rewind deleted the second as made since, and with it the first (#363).
describe('a rewind after a rename that changes only upper and lower case', () => {
  /** Whether this disk treats names that differ only in case as one file; the Mac's does, Linux doesn't. */
  const probe = tempDir('lo-case-probe');
  writeFileSync(join(probe, 'a'), '');
  const oneFile = existsSync(join(probe, 'A'));

  const pairs = [
    ['Ärger.md', 'ärger.md'],
    ['ΟΔΟΣ.md', 'οδος.md'],
    ['Übung/x.md', 'übung/x.md'],
  ];
  for (const [before, after] of pairs)
    it(`brings ${before} back when quail renamed it to ${after}`, async () => {
      const { cwd, cps, first } = await project('lo-case-quail', (cwd) => {
        mkdirSync(dirname(join(cwd, before)), { recursive: true });
        writeFileSync(join(cwd, before), 'v1');
      });
      await toolCall(cps, () => renameSync(join(cwd, before.split('/')[0]), join(cwd, after.split('/')[0])));
      await toolCall(cps, () => writeFileSync(join(cwd, after), 'v2'));
      await cps.settle();
      expect((await cps.planRestore(first)).conflicts).toEqual([]);
      const done = await cps.restore(first);
      expect(done.untouched).toEqual(NONE);
      expect(done.changed.sort()).toEqual([`A\t${after}`, `D\t${before}`].sort());
      expect(read(cwd, before)).toBe('v1');
    });

  it('asks about one the owner renamed, and keeps it under its new name', async () => {
    const { cwd, cps, first } = await project('lo-case-owner', (cwd) => writeFileSync(join(cwd, 'Ärger.md'), 'v1'));
    renameSync(join(cwd, 'Ärger.md'), join(cwd, 'ärger.md'));
    writeFileSync(join(cwd, 'ärger.md'), 'mine');
    await toolCall(cps, () => writeFileSync(join(cwd, 'a.txt'), 'two'));
    await cps.settle();
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts).toContain('ärger.md');
    await cps.restore(first, { keep: conflicts });
    expect(read(cwd, 'ärger.md')).toBe('mine');
    expect(readdirSync(cwd).map((name) => name.normalize('NFC'))).toContain('ärger.md');
    expect(read(cwd, 'a.txt')).toBe('one');
  });

  it.skipIf(!oneFile)('keeps an edit the owner made after quail renamed the file', async () => {
    const { cwd, cps, first } = await project('lo-case-edit', (cwd) => writeFileSync(join(cwd, 'Ärger.md'), 'v1'));
    await toolCall(cps, () => renameSync(join(cwd, 'Ärger.md'), join(cwd, 'ärger.md')));
    await cps.settle();
    writeFileSync(join(cwd, 'ärger.md'), 'mine');
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts).toEqual(['ärger.md']);
    await cps.restore(first, { keep: conflicts });
    expect(read(cwd, 'ärger.md')).toBe('mine');
  });

  it.skipIf(!oneFile)('holds one name for the file in the next checkpoint', async () => {
    const { cwd, cps } = await project('lo-case-next', (cwd) => writeFileSync(join(cwd, 'Ärger.md'), 'v1'));
    renameSync(join(cwd, 'Ärger.md'), join(cwd, 'ärger.md'));
    await cps.settle();
    const second = (await cps.snapshot('t2', 1))!;
    expect(cps.canRestore([join(cwd, 'ärger.md')])).toBe(true);
    await toolCall(cps, () => writeFileSync(join(cwd, 'ärger.md'), 'v2'));
    expect(cps.canRestore([join(cwd, 'ärger.md')])).toBe(false);
    await cps.settle();
    const done = await cps.restore(second);
    expect(done).toEqual({ changed: ['M\tärger.md'], untouched: NONE });
    expect(read(cwd, 'ärger.md')).toBe('v1');
  });

  // From before quail dropped the old name, or a rename in the middle of a staging.
  it.skipIf(!oneFile)('does not lose the file when git still holds both names', async () => {
    const { cwd, cps, first } = await project('lo-case-both', (cwd) => writeFileSync(join(cwd, 'Ärger.md'), 'v1'));
    renameSync(join(cwd, 'Ärger.md'), join(cwd, 'ärger.md'));
    await (cps as unknown as { git: (args: string[]) => Promise<unknown> }).git(['add', '-A', '.']);
    await cps.restore(first);
    expect(read(cwd, 'Ärger.md')).toBe('v1');
  });

  // git finds a name that differs in A to Z alone by itself, and keeps the old one: its one entry for the file.
  const shot = 'Screenshot 2026-12-24 at 1.05.32\u202fPM.png';
  for (const [before, after] of [
    ['Ärger Notes.md', 'Ärger notes.md'],
    [shot, shot.replace('S', 's')],
  ])
    it.skipIf(!oneFile)(`asks about ${after}, which the owner made as ${before}`, async () => {
      const { cwd, cps, first } = await project('lo-case-letters');
      writeFileSync(join(cwd, before), 'mine');
      await toolCall(cps, () => writeFileSync(join(cwd, 'a.txt'), 'two'));
      renameSync(join(cwd, before), join(cwd, after));
      await cps.settle();
      const { conflicts } = await cps.planRestore(first);
      expect(conflicts).toEqual([before]);
      await cps.restore(first, { keep: conflicts });
      expect(read(cwd, after)).toBe('mine');
      expect(read(cwd, 'a.txt')).toBe('one');
    });

  it.skipIf(!oneFile)('holds a new name in a folder the owner renamed', async () => {
    const { cwd, cps } = await project('lo-case-folder', (cwd) => {
      mkdirSync(join(cwd, 'Images'));
      writeFileSync(join(cwd, 'Images', 'a.png'), 'a');
    });
    await cps.settle();
    renameSync(join(cwd, 'Images'), join(cwd, 'images'));
    writeFileSync(join(cwd, 'images', shot), 'mine');
    const second = (await cps.snapshot('t2', 1))!;
    await toolCall(cps, () => rmSync(join(cwd, 'images', shot)));
    await cps.settle();
    await cps.restore(second);
    expect(read(cwd, 'images', shot)).toBe('mine');
  });

  it.skipIf(!oneFile)('keeps an edit the owner made before quail renamed the file', async () => {
    const { cwd, cps, first } = await project('lo-case-edited', (cwd) => writeFileSync(join(cwd, 'Ärger.md'), 'v1'));
    await cps.settle();
    writeFileSync(join(cwd, 'Ärger.md'), 'mine');
    await cps.snapshot('t2', 1);
    await toolCall(cps, () => renameSync(join(cwd, 'Ärger.md'), join(cwd, 'ärger.md')));
    await cps.settle();
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts).toContain('Ärger.md');
    await cps.restore(first, { keep: conflicts });
    expect(read(cwd, 'ärger.md')).toBe('mine');
  });

  // Upper case makes the two alike, and the disk does not: both `ı` and `i` become `I`.
  it.skipIf(!oneFile)('does not take Kisa.md for the Kısa.md the owner renamed', async () => {
    const { cwd, cps } = await project('lo-case-dotless', (cwd) => {
      writeFileSync(join(cwd, 'Kısa.md'), 'v1');
      writeFileSync(join(cwd, 'Kisa.md'), 'mine');
    });
    renameSync(join(cwd, 'Kısa.md'), join(cwd, 'kısa.md'));
    await cps.settle();
    const second = (await cps.snapshot('t2', 1))!;
    await toolCall(cps, () => writeFileSync(join(cwd, 'kısa.md'), 'v2'));
    await cps.settle();
    await cps.restore(second);
    expect(read(cwd, 'kısa.md')).toBe('v1');
    expect(read(cwd, 'Kisa.md')).toBe('mine');
  });

  it("keeps an ignored file whose name differs in case from the checkpoint's", async () => {
    const { cwd, cps, first } = await project('lo-case-ignored', (cwd) => writeFileSync(join(cwd, 'cfg.json'), 'v1'));
    await toolCall(cps, () => {
      rmSync(join(cwd, 'cfg.json'));
      writeFileSync(join(cwd, '.gitignore'), 'cfg.json\nCfg.json\n');
    });
    writeFileSync(join(cwd, 'Cfg.json'), 'mine');
    await cps.settle();
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts).toEqual(oneFile ? ['Cfg.json'] : []);
    await cps.restore(first, { keep: conflicts });
    expect(read(cwd, 'Cfg.json')).toBe('mine');
  });

  it('leaves the case of a name as it is on disk, whether or not it restores the file', async () => {
    const { cwd, cps } = await project('lo-case-ascii', (cwd) => {
      for (const name of ['README.md', 'NOTES.md']) writeFileSync(join(cwd, name), 'v1');
      mkdirSync(join(cwd, 'docs'));
      writeFileSync(join(cwd, 'docs', 'Old.md'), 'v1');
    });
    await cps.settle();
    renameSync(join(cwd, 'README.md'), join(cwd, 'Readme.md'));
    renameSync(join(cwd, 'NOTES.md'), join(cwd, 'Notes.md'));
    renameSync(join(cwd, 'docs'), join(cwd, 'Docs'));
    renameSync(join(cwd, 'Docs', 'Old.md'), join(cwd, 'Docs', 'old.md'));
    const second = (await cps.snapshot('t2', 1))!;
    for (const kept of [[], ['a.txt']]) {
      await toolCall(cps, () => {
        writeFileSync(join(cwd, 'Readme.md'), 'v2');
        writeFileSync(join(cwd, 'Docs', 'old.md'), 'v2');
      });
      await cps.settle();
      if (kept.length) writeFileSync(join(cwd, 'a.txt'), 'mine');
      await cps.restore(second, { keep: kept });
      expect(read(cwd, 'Readme.md')).toBe('v1');
      expect(read(cwd, 'Docs', 'old.md')).toBe('v1');
      expect(readdirSync(cwd).sort()).toEqual(['Docs', 'Notes.md', 'Readme.md', 'a.txt']);
      expect(readdirSync(join(cwd, 'Docs'))).toEqual(['old.md']);
    }
  });
});

describe('a rewind still removes what was made since the checkpoint', () => {
  it('a file quail created', async () => {
    const { cwd, cps, first } = await project('lo-made');
    await toolCall(cps, () => writeFileSync(join(cwd, 'made.txt'), 'made by quail'));
    await cps.settle();
    const done = await cps.restore(first);
    expect(done).toEqual({ changed: ['A\tmade.txt'], untouched: NONE });
    expect(read(cwd, 'made.txt')).toBe('MISSING');
  });

  // A renamed file keeps its creation time, so it looks older than the checkpoint. The checkpoint holds it under
  // its old name, which the record of the files it held (by inode) shows.
  it('a file the checkpoint holds that quail renamed, and edited in place', async () => {
    const { cwd, cps, first } = await project('lo-moved', (cwd) => {
      mkdirSync(join(cwd, 'src'));
      writeFileSync(join(cwd, 'src', 'old.ts'), 'export const a = 1;\n');
    });
    await toolCall(cps, () => {
      renameSync(join(cwd, 'src', 'old.ts'), join(cwd, 'src', 'new.ts'));
      writeFileSync(join(cwd, 'src', 'new.ts'), 'export const a = 2;\n// and much more\n');
      renameSync(join(cwd, 'a.txt'), join(cwd, 'b.txt'));
    });
    await cps.settle();
    const done = await cps.restore(first);
    expect(done.changed.sort()).toEqual(['A\tb.txt', 'A\tsrc/new.ts', 'D\ta.txt', 'D\tsrc/old.ts']);
    expect(done.untouched).toEqual(NONE);
    expect(read(cwd, 'src', 'new.ts')).toBe('MISSING');
    expect(read(cwd, 'src', 'old.ts')).toBe('export const a = 1;\n');
    expect(read(cwd, 'b.txt')).toBe('MISSING');
  });

  // Fail closed: with no record of what the checkpoint held, an older file is not shown to be in it.
  it('but keeps a renamed file when the record of what the checkpoint held is gone', async () => {
    const { cwd, cps, first } = await project('lo-norecord');
    rmSync(join((cps as unknown as { gitDir: string }).gitDir, 'held'), { recursive: true, force: true });
    await toolCall(cps, () => renameSync(join(cwd, 'a.txt'), join(cwd, 'b.txt')));
    await cps.settle();
    const done = await cps.restore(first);
    expect(done.changed).toEqual(['D\ta.txt']);
    expect(done.untouched).toEqual({ ...NONE, older: ['b.txt'] });
    expect(read(cwd, 'a.txt')).toBe('one');
    expect(read(cwd, 'b.txt')).toBe('one');
  });
});

describe('the record of what a checkpoint held', () => {
  it('is kept for the newest thirty checkpoints of a project, and dropped with a checkpoint a rewind drops', async () => {
    const { cwd, cps, first } = await project('lo-records');
    const held = join((cps as unknown as { gitDir: string }).gitDir, 'held');
    expect(readdirSync(held)).toEqual([`${first.time}.index`]);
    for (let i = 1; i <= 30; i++) writeFileSync(join(held, `${i}.index`), '');
    await cps.settle();
    const second = await cps.snapshot('t2', 1);
    const names = readdirSync(held);
    expect(names).toHaveLength(30);
    expect(names).toContain(`${first.time}.index`);
    expect(names).toContain(`${second!.time}.index`);
    expect(names).not.toContain('1.index');
    expect(names).not.toContain('2.index');
    writeFileSync(join(cwd, 'a.txt'), 'two');
    await cps.restore(first);
    expect(readdirSync(held)).not.toContain(`${second!.time}.index`);
  });
});

describe('the lists of what checkpoints ignored', () => {
  const lists = (cps: Checkpoints) => join((cps as unknown as { gitDir: string }).gitDir, 'ignored');

  it('writes a damaged list again when a later checkpoint has the same one', async () => {
    const { cwd, cps, first } = await project('lo-lists-damaged', (cwd) => {
      writeFileSync(join(cwd, '.gitignore'), '*.local\n');
      writeFileSync(join(cwd, 'cfg.local'), 'KEY=1');
    });
    writeFileSync(join(lists(cps), first.ignored!), 'cut sh');
    await cps.settle();
    const second = (await cps.snapshot('t2', 1))!;
    expect(second.ignored).toBe(first.ignored);
    await toolCall(cps, () => writeFileSync(join(cwd, 'made.txt'), 'made by quail'));
    await cps.settle();
    expect(await cps.restore(second)).toEqual({ changed: ['A\tmade.txt'], untouched: NONE });
  });

  it('keeps the hundred used last', async () => {
    const { cwd, cps, first } = await project('lo-lists-many', (cwd) =>
      writeFileSync(join(cwd, '.gitignore'), '*.l\n'),
    );
    const dir = lists(cps);
    for (let i = 0; i < 100; i++) {
      writeFileSync(join(dir, `old${i}`), '');
      utimesSync(join(dir, `old${i}`), 1000 + i, 1000 + i);
    }
    utimesSync(join(dir, first.ignored!), 1, 1); // the oldest, until the next checkpoint uses it again
    await cps.settle();
    await cps.snapshot('same list', 1);
    writeFileSync(join(cwd, 'new.l'), '');
    await cps.settle();
    const third = (await cps.snapshot('new list', 2))!;
    const names = readdirSync(dir);
    expect(names).toHaveLength(100);
    expect(names).toEqual(expect.arrayContaining([first.ignored, third.ignored, 'old2', 'old99']));
  });
});

describe('a rewind that keeps many files', () => {
  // It compared every change with every kept name: 6,000 files un-ignored at once took it 2 to 8 seconds. The work is
  // counted, not timed: each comparison normalizes the names.
  it('does not compare every change with every kept file', async () => {
    const files = 400;
    const { cwd, cps, first } = await project('lo-many', (cwd) => {
      writeFileSync(join(cwd, '.gitignore'), 'gen/\n');
      mkdirSync(join(cwd, 'gen'));
      writeFileSync(join(cwd, 'gen', 'seed'), 'x');
    });
    await toolCall(cps, () => {
      for (let i = 0; i < files; i++) writeFileSync(join(cwd, 'gen', `f${i}`), `${i}`);
      writeFileSync(join(cwd, '.gitignore'), '');
    });
    await cps.settle();
    const normalize = vi.spyOn(String.prototype, 'normalize');
    try {
      expect((await cps.planRestore(first)).untouched.leftOut).toHaveLength(files);
      expect((await cps.restore(first)).untouched.leftOut).toHaveLength(files);
      expect(normalize.mock.calls.length).toBeLessThan(files * 40);
    } finally {
      normalize.mockRestore();
    }
    expect(readdirSync(join(cwd, 'gen'))).toHaveLength(files + 1);
  });
});

describe('a rewind that keeps a file never restores over it', () => {
  it('stops before touching anything when a kept file stands inside a path that would go back to a file', async () => {
    const outside = tempDir('lo-outside');
    writeFileSync(join(outside, 'o.txt'), 'older than the checkpoint');
    const { cwd, cps, first } = await project('lo-collide', (cwd) => writeFileSync(join(cwd, 'data'), 'a file'));
    await toolCall(cps, () => {
      rmSync(join(cwd, 'data'));
      mkdirSync(join(cwd, 'data'));
      renameSync(join(outside, 'o.txt'), join(cwd, 'data', 'o.txt'));
      writeFileSync(join(cwd, 'a.txt'), 'two');
    });
    await cps.settle();
    const err = await cps.restore(first).catch((e) => e);
    expect(err).toBeInstanceOf(RestoreError);
    expect((err as Error).message).toMatch(/^Nothing was rewound: data can't be restored while data\/o\.txt/);
    expect(read(cwd, 'data', 'o.txt')).toBe('older than the checkpoint');
    expect(read(cwd, 'a.txt')).toBe('two');
    expect(cps.list).toHaveLength(1);
  });
});

describe('what /rewind says about files it kept', () => {
  it('names what the checkpoint left out, and what is older than it', () => {
    const r = rewindReport(['M\ta.txt'], { ...NONE, leftOut: ['app/', 'locked.txt'], older: ['notes/diary.md'] });
    expect(r.summary).toBe('restored 1 file, kept 3 paths that checkpoint does not hold');
    expect(r.lines).toContain(
      '/rewind kept `app/` and `locked.txt` as they are: that checkpoint left them out, so it holds no copy of them.',
    );
    expect(r.lines).toContain(
      '/rewind kept `notes/diary.md` as it is: it is older than that checkpoint, which does not hold it.',
    );
  });

  it('counts folders and kept paths apart', () => {
    const r = rewindReport([], { ...NONE, nested: ['app'], older: ['x'] });
    expect(r.summary).toBe('no file changes, left 1 folder as it is, kept 1 path that checkpoint does not hold');
  });
});
