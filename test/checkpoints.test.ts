import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Checkpoints } from '../src/git/checkpoints';

/** A file of `bytes` zeros, sparse so the test writes almost nothing to disk. */
function sparseFile(path: string, bytes: number) {
  const fd = openSync(path, 'w');
  ftruncateSync(fd, bytes);
  closeSync(fd);
}

describe('checkpoints: which folders are snapshotted', () => {
  it('refuses a folder directly under home that is not a git repository, like ~/Downloads', () => {
    // The test setup points HOME at a temp directory.
    const downloads = join(homedir(), 'Downloads');
    mkdirSync(downloads, { recursive: true });
    expect(new Checkpoints(downloads).eligible).toBe(false);
    expect(new Checkpoints(homedir()).eligible).toBe(false);
  });

  it('accepts a git repository directly under home, and any deeper folder', () => {
    const project = join(homedir(), 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    expect(new Checkpoints(project).eligible).toBe(true);
    const deeper = join(homedir(), 'Documents', 'notes');
    mkdirSync(deeper, { recursive: true });
    expect(new Checkpoints(deeper).eligible).toBe(true);
  });
});

describe('checkpoints: what a snapshot leaves out', () => {
  it('skips archives, model weights, media and any file over 50 MB', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-big-'));
    writeFileSync(join(cwd, 'a.txt'), 'keep');
    const skipped = [
      'x.zip',
      'x.tar.gz',
      'x.tgz',
      'x.dmg',
      'x.iso',
      'm.gguf',
      'm.safetensors',
      'v.mp4',
      'v.mov',
      'v.mkv',
      's.mp3',
      's.wav',
      'x.tar',
    ];
    for (const f of skipped) writeFileSync(join(cwd, f), 'blob');
    mkdirSync(join(cwd, 'data'));
    sparseFile(join(cwd, 'data', 'huge.csv'), 51 * 1024 * 1024);
    sparseFile(join(cwd, 'data', '#[odd] *name!.csv'), 51 * 1024 * 1024); // matched literally, not as a pattern
    sparseFile(join(cwd, 'small.csv'), 1024);
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('one', 0);
    expect(cp).toBeDefined();
    // Delete everything, then rewind: only what the checkpoint holds comes back.
    for (const f of [...skipped, 'a.txt', 'small.csv', 'data/huge.csv', 'data/#[odd] *name!.csv']) rmSync(join(cwd, f));
    await cps.restore(cp!);
    expect(existsSync(join(cwd, 'a.txt'))).toBe(true);
    expect(existsSync(join(cwd, 'small.csv'))).toBe(true);
    expect(existsSync(join(cwd, 'data', 'huge.csv'))).toBe(false);
    expect(existsSync(join(cwd, 'data', '#[odd] *name!.csv'))).toBe(false);
    for (const f of skipped) expect(existsSync(join(cwd, f)), f).toBe(false);
  });
});

describe('checkpoints: names of changed files', () => {
  it('lists a changed file with a non-ASCII name as the plain path, not git’s quoted form', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-name-'));
    writeFileSync(join(cwd, 'café.txt'), 'before');
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('one', 0);
    writeFileSync(join(cwd, 'café.txt'), 'after');
    expect(await cps.changedSince(cp!)).toEqual(['M\tcafé.txt']);
  });
});

describe('checkpoints: a repository removed while the session is open', () => {
  it('rebuilds the repository on the next snapshot instead of warning about a git error', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-gone-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('first', 0)).toBeDefined();
    // Housekeeping deletes the repository of an idle project; the session stays open.
    rmSync((cps as unknown as { gitDir: string }).gitDir, { recursive: true, force: true });
    writeFileSync(join(cwd, 'a.txt'), 'two');
    const cp = await cps.snapshot('second', 1);
    expect(cp).toBeDefined();
    expect(cps.takeWarning()).toBeUndefined();
  });
});

// The shadow index is staged again around every tool call, so it knows files no snapshot holds (#199). Restorable
// means: what is on disk is what a rewind would put back.
describe('checkpoints: a file made or changed since the turn started is not restorable (#199)', () => {
  async function project() {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-turn-'));
    writeFileSync(join(cwd, 'a.txt'), 'v1');
    writeFileSync(join(cwd, 'b.txt'), 'b1');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'x.ts'), 'x');
    mkdirSync(join(cwd, 'docs'));
    writeFileSync(join(cwd, 'docs', 'old.md'), 'old');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('t', 0)).toBeDefined();
    return { cwd, cps, can: (...parts: string[]) => cps.canRestore([join(cwd, ...parts)]) };
  }
  /** One tool call of quail's, which stages the work tree before and after it. */
  async function toolCall(cps: Checkpoints, run: () => void = () => {}) {
    const before = await cps.beginTool();
    run();
    await cps.endTool(before);
  }

  it('answers false for a file the owner made or edited while the turn runs, once a tool call has staged it', async () => {
    const { cwd, cps, can } = await project();
    writeFileSync(join(cwd, 'notes.txt'), 'my notes');
    writeFileSync(join(cwd, 'a.txt'), 'v2');
    writeFileSync(join(cwd, 'docs', 'new.md'), 'new');
    await toolCall(cps);
    expect(can('notes.txt')).toBe(false);
    expect(can('a.txt')).toBe(false);
    // A folder that holds one such file.
    expect(can('docs')).toBe(false);
    expect(cps.canRestore([join(cwd, 'b.txt'), join(cwd, 'a.txt')])).toBe(false);
    // What the turn found and nobody touched is as restorable as before.
    expect(can('b.txt')).toBe(true);
    expect(can('src')).toBe(true);
    expect(can('docs', 'old.md')).toBe(true);
  });

  it('answers false for an edit made after the last tool call, which nothing has staged', async () => {
    const { cwd, cps, can } = await project();
    await toolCall(cps);
    writeFileSync(join(cwd, 'a.txt'), 'v2');
    writeFileSync(join(cwd, 'b.txt'), 'b1, and more');
    expect(can('a.txt')).toBe(false);
    expect(can('b.txt')).toBe(false);
    expect(can('src')).toBe(true);
  });

  it('answers false for a file the checkpoint holds that quail changed this turn', async () => {
    const { cwd, cps, can } = await project();
    await toolCall(cps, () => writeFileSync(join(cwd, 'b.txt'), 'b2'));
    expect(can('b.txt')).toBe(false);
    expect(can('a.txt')).toBe(true);
  });

  // A file the checkpoint lacks is in no snapshot, so deleting it can't be undone, whoever made it. Telling quail's
  // scratch files from the owner's was tried (#199) and undone: each sequence below made owner content pass as
  // quail's, by the turn's record or by birth time, and auto mode deleted it unasked.
  it("answers false for a file quail's own tool call made this turn, and for a folder holding one", async () => {
    const { cwd, cps, can } = await project();
    await toolCall(cps, () => {
      writeFileSync(join(cwd, 'scratch.py'), 'print(1)');
      mkdirSync(join(cwd, 'tmp', 'deep'), { recursive: true });
      writeFileSync(join(cwd, 'tmp', 'deep', 'out.txt'), 'out');
      writeFileSync(join(cwd, 'docs', 'draft.md'), 'draft');
    });
    expect(can('scratch.py')).toBe(false);
    expect(can('tmp')).toBe(false);
    expect(can('docs')).toBe(false);
    expect(cps.canRestore([join(cwd, 'scratch.py'), join(cwd, 'a.txt')])).toBe(false);
    expect(can('a.txt')).toBe(true);
    expect(can('docs', 'old.md')).toBe(true);
  });

  it('answers false for a file a command of quail’s made this turn', async () => {
    const { cwd, cps, can } = await project();
    await toolCall(cps, () =>
      execFileSync('sh', ['-c', 'echo out > out.txt && mkdir -p tmp && cp b.txt tmp/b.txt'], { cwd }),
    );
    expect(can('out.txt')).toBe(false);
    expect(can('tmp')).toBe(false);
  });

  describe('answers false for the owner’s content a tool call of quail’s moved, renamed or rewrote', () => {
    async function ignoring(rules: string, files: Record<string, string>) {
      const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-view-'));
      writeFileSync(join(cwd, '.gitignore'), rules);
      writeFileSync(join(cwd, 'a.txt'), 'a');
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(cwd, name)), { recursive: true });
        writeFileSync(join(cwd, name), text);
      }
      const cps = new Checkpoints(cwd);
      expect(await cps.snapshot('t', 0)).toBeDefined();
      return { cwd, cps, can: (...parts: string[]) => cps.canRestore([join(cwd, ...parts)]) };
    }
    /** git in `dir`, away from the developer's own git settings. */
    function gitIn(dir: string) {
      return (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
          cwd: dir,
          env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
          stdio: 'ignore',
        });
    }
    /** What `sed -i` and quail's edit tool do: write a new file beside the old one and rename it over. */
    function rewriteInPlace(file: string, text: string) {
      writeFileSync(`${file}.tmp`, text);
      renameSync(`${file}.tmp`, file);
    }

    it('an ignored file renamed to a name the project does not ignore', async () => {
      const { cwd, cps, can } = await ignoring('*.local\n', { 'cfg.local': 'my secrets' });
      await toolCall(cps, () => renameSync(join(cwd, 'cfg.local'), join(cwd, 'tmp.txt')));
      expect(can('tmp.txt')).toBe(false);
    });

    it('an ignored folder renamed', async () => {
      const { cwd, cps, can } = await ignoring('private/\n', { 'private/key.txt': 'my key' });
      await toolCall(cps, () => renameSync(join(cwd, 'private'), join(cwd, 'scratch')));
      expect(can('scratch')).toBe(false);
      expect(can('scratch', 'key.txt')).toBe(false);
    });

    it('an ignored folder the project stops ignoring', async () => {
      const { cwd, cps, can } = await ignoring('notes/\n', { 'notes/diary.md': 'dear diary' });
      await toolCall(cps, () => writeFileSync(join(cwd, '.gitignore'), ''));
      expect(can('notes')).toBe(false);
      expect(can('notes', 'diary.md')).toBe(false);
    });

    it('a file moved out of a nested repository’s uncommitted work', async () => {
      const { cwd, cps, can } = await ignoring('', {});
      // The nested repository is made before the turn, with work it never committed.
      const nested = join(cwd, 'nested');
      mkdirSync(nested);
      const git = gitIn(nested);
      git('init', '--quiet');
      writeFileSync(join(nested, 'README'), 'readme');
      git('add', '-A');
      git('commit', '--quiet', '-m', 'init');
      writeFileSync(join(nested, 'wip.txt'), 'work in progress');
      await cps.settle();
      expect(await cps.snapshot('t2', 1)).toBeDefined();
      await toolCall(cps, () => renameSync(join(nested, 'wip.txt'), join(cwd, 'wip.txt')));
      expect(can('wip.txt')).toBe(false);
    });

    it('a file moved in from outside the project, and a hard link to an older file', async () => {
      const outside = mkdtempSync(join(tmpdir(), 'quail-cp-outside-'));
      writeFileSync(join(outside, 'report.txt'), 'my report');
      writeFileSync(join(outside, 'kept.txt'), 'kept');
      const { cwd, cps, can } = await ignoring('', {});
      await toolCall(cps, () => {
        renameSync(join(outside, 'report.txt'), join(cwd, 'report.txt'));
        linkSync(join(outside, 'kept.txt'), join(cwd, 'hl.txt'));
      });
      expect(can('report.txt')).toBe(false);
      expect(can('hl.txt')).toBe(false);
    });

    it('a file the owner saved mid-turn that a tool call then renamed', async () => {
      const { cwd, cps, can } = await ignoring('', {});
      writeFileSync(join(cwd, 'notes.txt'), 'my notes');
      await toolCall(cps, () => renameSync(join(cwd, 'notes.txt'), join(cwd, 'tmp.txt')));
      expect(can('tmp.txt')).toBe(false);
    });

    it('a renamed file of the owner’s that a later tool call rewrote in place, as sed -i or the edit tool does', async () => {
      const { cwd, cps, can } = await ignoring('*.local\n', { 'cfg.local': 'my secrets', 'notes/n.txt': 'zz' });
      await toolCall(cps, () => renameSync(join(cwd, 'cfg.local'), join(cwd, 'tmp.txt')));
      await toolCall(cps, () => rewriteInPlace(join(cwd, 'tmp.txt'), 'my secrets'));
      expect(can('tmp.txt')).toBe(false);
      // In one tool call, and with a fresh birth time on the result.
      await toolCall(cps, () => {
        renameSync(join(cwd, 'notes', 'n.txt'), join(cwd, 'scratch.txt'));
        rewriteInPlace(join(cwd, 'scratch.txt'), 'zz');
      });
      expect(can('scratch.txt')).toBe(false);
    });

    it('a file git stash pop brought back from the owner’s stash', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-stash-'));
      const git = gitIn(cwd);
      git('init', '--quiet');
      writeFileSync(join(cwd, 'a.txt'), 'a');
      git('add', '-A');
      git('commit', '--quiet', '-m', 'init');
      writeFileSync(join(cwd, 'draft.md'), 'my draft');
      git('stash', 'push', '--include-untracked', '--quiet');
      const cps = new Checkpoints(cwd);
      expect(await cps.snapshot('t', 0)).toBeDefined();
      await toolCall(cps, () => git('stash', 'pop', '--quiet'));
      // The stash is gone once popped: the file on disk is the only copy of the draft.
      expect(execFileSync('git', ['stash', 'list'], { cwd, encoding: 'utf8' })).toBe('');
      expect(cps.canRestore([join(cwd, 'draft.md')])).toBe(false);
    });

    it('a new file where the checkpoint left a file out', async () => {
      const { cwd, cps, can } = await ignoring('', {});
      sparseFile(join(cwd, 'big.csv'), 51 * 1024 * 1024);
      await cps.settle();
      expect((await cps.snapshot('t2', 1))?.leftOut).toEqual(['big.csv']);
      await toolCall(cps, () => {
        rmSync(join(cwd, 'big.csv'));
        writeFileSync(join(cwd, 'big.csv'), 'small now');
      });
      expect(can('big.csv')).toBe(false);
    });
  });

  it("answers false for a scratch file of quail's that the owner then edited", async () => {
    const { cwd, cps, can } = await project();
    await toolCall(cps, () => writeFileSync(join(cwd, 'scratch.py'), 'print(1)'));
    writeFileSync(join(cwd, 'scratch.py'), 'print(1)  # and my own line');
    // Before anything stages the edit, after a tool call did, and once a later tool call writes the file again.
    expect(can('scratch.py')).toBe(false);
    await toolCall(cps);
    expect(can('scratch.py')).toBe(false);
    await toolCall(cps, () => writeFileSync(join(cwd, 'scratch.py'), 'print(3)'));
    expect(can('scratch.py')).toBe(false);
  });

  it('answers false for a folder quail made, and for its files', async () => {
    const { cwd, cps, can } = await project();
    await toolCall(cps, () => {
      mkdirSync(join(cwd, 'tmp'));
      writeFileSync(join(cwd, 'tmp', 'out.txt'), 'out');
    });
    writeFileSync(join(cwd, 'tmp', 'mine.txt'), 'mine');
    expect(can('tmp')).toBe(false);
    await toolCall(cps);
    expect(can('tmp')).toBe(false);
    expect(can('tmp', 'out.txt')).toBe(false);
  });

  // None of these changes what a rewind would bring back.
  it('answers true for a checkpointed file that was only touched or rewritten with the same bytes', async () => {
    const { cwd, cps, can } = await project();
    const later = new Date(Date.now() + 5000);
    utimesSync(join(cwd, 'a.txt'), later, later);
    writeFileSync(join(cwd, 'b.txt'), 'b1');
    for (const round of ['before a tool call stages them', 'after']) {
      expect(can('a.txt'), round).toBe(true);
      expect(can('b.txt'), round).toBe(true);
      expect(can('src'), round).toBe(true);
      await toolCall(cps);
    }
  });

  // A rewind would bring the script back as the checkpoint has it, without the permission to run (#214).
  it('answers false for a checkpointed file that was made executable since, and for its folder', async () => {
    const { cwd, cps, can } = await project();
    chmodSync(join(cwd, 'src', 'x.ts'), 0o755);
    for (const round of ['before a tool call stages it', 'after']) {
      expect(can('src', 'x.ts'), round).toBe(false);
      expect(can('src'), round).toBe(false);
      expect(can('a.txt'), round).toBe(true);
      await toolCall(cps);
    }
    chmodSync(join(cwd, 'src', 'x.ts'), 0o644);
    expect(can('src', 'x.ts'), 'as the checkpoint has it again').toBe(true);
  });

  // On the Mac's file system git keeps a file's old name after such a rename and stages the new content under it,
  // so asking git about the name on disk found no change (#214).
  describe('after a rename that changes only upper and lower case', () => {
    /** The project with README.md and docs/ renamed between two turns, the second one running. */
    async function renamed() {
      const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-case-'));
      writeFileSync(join(cwd, 'README.md'), 'v1');
      writeFileSync(join(cwd, 'other.md'), 'other');
      mkdirSync(join(cwd, 'docs'));
      writeFileSync(join(cwd, 'docs', 'old.md'), 'old');
      const cps = new Checkpoints(cwd);
      expect(await cps.snapshot('t', 0)).toBeDefined();
      await cps.settle();
      renameSync(join(cwd, 'README.md'), join(cwd, 'Readme.md'));
      renameSync(join(cwd, 'docs'), join(cwd, 'Docs'));
      expect(await cps.snapshot('t2', 1)).toBeDefined();
      return { cwd, cps, can: (...parts: string[]) => cps.canRestore([join(cwd, ...parts)]) };
    }

    it('answers true while the file is as the checkpoint has it', async () => {
      const { can } = await renamed();
      expect(can('Readme.md')).toBe(true);
      expect(can('Docs')).toBe(true);
    });

    it('answers false once the owner edits the file, or one in a renamed folder', async () => {
      const { cwd, cps, can } = await renamed();
      writeFileSync(join(cwd, 'Readme.md'), 'v2, with my own lines');
      writeFileSync(join(cwd, 'Docs', 'old.md'), 'old, with my own lines');
      for (const round of ['before a tool call stages them', 'after']) {
        expect(can('Readme.md'), round).toBe(false);
        expect(can('Docs'), round).toBe(false);
        expect(can('Docs', 'old.md'), round).toBe(false);
        expect(can('other.md'), round).toBe(true);
        await toolCall(cps);
      }
    });

    it('answers false for a file added to a renamed folder, and for that folder', async () => {
      const { cwd, cps, can } = await renamed();
      writeFileSync(join(cwd, 'Docs', 'new.md'), 'new');
      for (const round of ['before a tool call stages it', 'after']) {
        expect(can('Docs'), round).toBe(false);
        expect(can('Docs', 'new.md'), round).toBe(false);
        expect(can('Readme.md'), round).toBe(true);
        await toolCall(cps);
      }
    });

    it('answers false when a tool call renames the file and the owner then edits it', async () => {
      const { cwd, cps, can } = await project();
      await toolCall(cps, () => renameSync(join(cwd, 'a.txt'), join(cwd, 'A.txt')));
      writeFileSync(join(cwd, 'A.txt'), 'v2');
      expect(can('A.txt')).toBe(false);
      await toolCall(cps);
      expect(can('A.txt')).toBe(false);
    });
  });

  it('answers true for a folder one of whose files is already gone', async () => {
    const { cwd, cps, can } = await project();
    writeFileSync(join(cwd, 'docs', 'two.md'), 'two');
    await cps.settle();
    await cps.snapshot('t2', 1);
    await toolCall(cps, () => rmSync(join(cwd, 'docs', 'old.md')));
    expect(can('docs')).toBe(true);
  });

  it('answers false for a folder in which a git repository was made this turn', async () => {
    const { cwd, cps, can } = await project();
    await toolCall(cps, () => {
      mkdirSync(join(cwd, 'tmp', 'lib'), { recursive: true });
      writeFileSync(join(cwd, 'tmp', 'lib', 'f.txt'), 'f');
      const run = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
          cwd: join(cwd, 'tmp', 'lib'),
          env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
          stdio: 'ignore',
        });
      run('init', '--quiet');
      run('add', '-A');
      run('commit', '--quiet', '-m', 'init');
    });
    expect(can('tmp')).toBe(false);
    // And once its .git is gone, while the index still holds the folder as one commit id.
    await toolCall(cps, () => rmSync(join(cwd, 'tmp', 'lib', '.git'), { recursive: true, force: true }));
    expect(can('tmp')).toBe(false);
    expect(can('tmp', 'lib', 'f.txt')).toBe(false);
  });

  it('starts at most two git processes for one check', async () => {
    const { cwd, cps, can } = await project();
    await toolCall(cps, () => writeFileSync(join(cwd, 'scratch.py'), 'print(1)'));
    const gitSync = vi.spyOn(cps as unknown as { gitSync: (args: string[]) => string }, 'gitSync');
    expect(can('scratch.py')).toBe(false);
    expect(gitSync.mock.calls.length).toBeLessThanOrEqual(2);
    gitSync.mockClear();
    expect(can('a.txt')).toBe(true);
    expect(gitSync.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('answers false once the turn is over: no snapshot of the files as they are now exists', async () => {
    const { cps, can } = await project();
    expect(can('b.txt')).toBe(true);
    await cps.settle();
    expect(can('b.txt')).toBe(false);
    expect(await cps.snapshot('t2', 1)).toBeDefined();
    expect(can('b.txt')).toBe(true);
  });
});

describe('checkpoints: whether deleting a path can be undone', () => {
  it('answers false for a project file before any snapshot, since /rewind has nothing to restore', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    expect(new Checkpoints(cwd).canRestore([join(cwd, 'a.txt')])).toBe(false);
  });

  it('answers true after a snapshot for a tracked file and for a folder of ordinary files', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'a.ts'), 'a');
    writeFileSync(join(cwd, 'src', 'b.ts'), 'b');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'a.txt')])).toBe(true);
    expect(cps.canRestore([join(cwd, 'src')])).toBe(true);
  });

  it('answers true for a path that does not exist, with or without a snapshot', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    expect(cps.canRestore([join(cwd, 'gone.txt')])).toBe(true);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'gone.txt')])).toBe(true);
  });

  it('answers false for a file the project ignores, and for a folder that contains one', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, '.gitignore'), 'secret.txt\n');
    writeFileSync(join(cwd, 'secret.txt'), 'x');
    mkdirSync(join(cwd, 'box'));
    writeFileSync(join(cwd, 'box', 'secret.txt'), 'x');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'secret.txt')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'box')])).toBe(false);
  });

  it('answers false for files the snapshot always leaves out, like databases and logs', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, 'data.db'), 'x');
    writeFileSync(join(cwd, 'app.log'), 'x');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'data.db')])).toBe(false);
    expect(cps.canRestore([join(cwd, 'app.log')])).toBe(false);
  });

  it('answers true for build and dependency folders even before any snapshot, and false for .git', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    mkdirSync(join(cwd, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(cwd, 'node_modules', 'x', 'index.js'), 'x');
    mkdirSync(join(cwd, 'dist'));
    writeFileSync(join(cwd, 'dist', 'out.js'), 'x');
    mkdirSync(join(cwd, '.git'));
    const cps = new Checkpoints(cwd);
    expect(cps.canRestore([join(cwd, 'node_modules', 'x', 'index.js')])).toBe(true);
    expect(cps.canRestore([join(cwd, 'dist')])).toBe(true);
    expect(cps.canRestore([join(cwd, '.git')])).toBe(false);
  });

  it('answers false for a path outside the project and for the project root itself', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([dirname(cwd)])).toBe(false);
    expect(cps.canRestore([cwd])).toBe(false);
  });

  it('answers false when any one path in the list cannot be undone', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-restore-'));
    writeFileSync(join(cwd, '.gitignore'), 'secret.txt\n');
    writeFileSync(join(cwd, 'tracked.txt'), 'x');
    writeFileSync(join(cwd, 'secret.txt'), 'x');
    const cps = new Checkpoints(cwd);
    await cps.snapshot('t', 0);
    expect(cps.canRestore([join(cwd, 'tracked.txt'), join(cwd, 'secret.txt')])).toBe(false);
  });
});
