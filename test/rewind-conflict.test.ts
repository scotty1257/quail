import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Checkpoints, RestoreError, rewindConflicts } from '../src/git/checkpoints';
import { dataDir } from '../src/paths';
import { tempDir } from './helpers';

// Each snapshot, tool call and restore here runs git several times, so the work itself is slow: 2 s for the longest
// test on a quiet Mac, and past vitest's 5 s limit on a busy one.
vi.setConfig({ testTimeout: 30_000 });

/** A project with a.txt and b.txt, a checkpoint at the start of a turn, and quail's edits during that turn. */
async function afterOneTurn() {
  const cwd = tempDir('rewind');
  writeFileSync(join(cwd, 'a.txt'), 'a0\n');
  writeFileSync(join(cwd, 'b.txt'), 'b0\n');
  const cps = new Checkpoints(cwd);
  const cp = (await cps.snapshot('first turn', 0))!;
  // quail edits both files and creates one, then the turn ends.
  await byQuail(cps, () => {
    writeFileSync(join(cwd, 'a.txt'), 'a1\n');
    writeFileSync(join(cwd, 'b.txt'), 'b1\n');
    writeFileSync(join(cwd, 'new.txt'), 'n1\n');
  });
  await cps.settle();
  return { cwd, cps, cp };
}

/** Writes made by one of quail's tool calls (a file tool or run_command), bracketed the way the session does it. */
async function byQuail(cps: Checkpoints, write: () => void) {
  const mark = await cps.beginTool();
  write();
  await cps.endTool(mark);
}

describe('/rewind and files saved while a turn runs (#105)', () => {
  it("flags a file the user saved during the turn and leaves quail's own edits to restore silently", async () => {
    const cwd = tempDir('rewind-midturn');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    writeFileSync(join(cwd, 'b.txt'), 'b0\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await byQuail(cps, () => writeFileSync(join(cwd, 'a.txt'), 'a1\n'));
    writeFileSync(join(cwd, 'b.txt'), 'saved in my editor\n'); // the user, while the model is still working
    await cps.settle();
    const plan = await cps.planRestore(cp);
    expect(plan.conflicts).toEqual(['b.txt']);
    await cps.restore(cp, { keep: plan.conflicts });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a0\n');
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('saved in my editor\n');
  });

  it('flags a file the user edited mid-turn even after a later quail edit to the same file', async () => {
    // The user fixes a line while an approval waits, then quail's edit builds on it: rewinding to before the turn
    // would throw the user's line away, so it must ask.
    const cwd = tempDir('rewind-midturn-both');
    writeFileSync(join(cwd, 'a.txt'), 'line1\nline2\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    writeFileSync(join(cwd, 'a.txt'), 'USER WORK\nline2\n');
    await byQuail(cps, () => writeFileSync(join(cwd, 'a.txt'), 'USER WORK\nline2 edited by quail\n'));
    await cps.settle();
    expect((await cps.planRestore(cp)).conflicts).toEqual(['a.txt']);
  });

  it('flags a file the user edited mid-turn and then deleted', async () => {
    const cwd = tempDir('rewind-midturn-gone');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    writeFileSync(join(cwd, 'b.txt'), 'b0\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    writeFileSync(join(cwd, 'a.txt'), 'mine\n');
    await byQuail(cps, () => writeFileSync(join(cwd, 'b.txt'), 'b1\n'));
    rmSync(join(cwd, 'a.txt'));
    await cps.settle();
    expect((await cps.planRestore(cp)).conflicts).toEqual(['a.txt']);
  });

  it('flags a file a command generated that the user then changed, before the turn ended', async () => {
    const cwd = tempDir('rewind-midturn-cmd');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    writeFileSync(join(cwd, 'gen.txt'), 'g0\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await byQuail(cps, () => writeFileSync(join(cwd, 'a.txt'), 'a1\n')); // edit_file
    await byQuail(cps, () => writeFileSync(join(cwd, 'gen.txt'), 'g1\n')); // run_command regenerates it
    writeFileSync(join(cwd, 'gen.txt'), 'hand-tuned\n'); // the user, mid-turn
    await cps.settle();
    expect((await cps.planRestore(cp)).conflicts).toEqual(['gen.txt']);
  });

  it("counts a file created and one deleted by a command as quail's", async () => {
    const cwd = tempDir('rewind-midturn-del');
    writeFileSync(join(cwd, 'old.txt'), 'o\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await byQuail(cps, () => {
      rmSync(join(cwd, 'old.txt'));
      mkdirSync(join(cwd, 'src'));
      writeFileSync(join(cwd, 'src', 'made.txt'), 'm\n');
    });
    await cps.settle();
    const plan = await cps.planRestore(cp);
    expect(plan.conflicts).toEqual([]);
    expect(plan.changed.length).toBe(2);
  });
});

describe('rewindConflicts', () => {
  it('keeps the files a rewind would change that were also changed outside quail', () => {
    expect(rewindConflicts(['a', 'b', 'c'], [['b'], ['c', 'z']])).toEqual(['b', 'c']);
    expect(rewindConflicts(['a'], [])).toEqual([]);
  });
});

describe('/rewind conflicts', () => {
  it('finds none when only quail changed files since the checkpoint', async () => {
    const { cps, cp } = await afterOneTurn();
    const plan = await cps.planRestore(cp);
    expect(plan.conflicts).toEqual([]);
    expect(plan.changed.length).toBe(3);
  });

  it('flags a file edited after the turn ended, with what is on disk and what the rewind would write', async () => {
    const { cwd, cps, cp } = await afterOneTurn();
    writeFileSync(join(cwd, 'a.txt'), 'mine\n');
    const plan = await cps.planRestore(cp);
    expect(plan.conflicts).toEqual(['a.txt']);
    const [c] = await cps.conflicts(cp, plan.conflicts);
    expect(c).toEqual({
      path: 'a.txt',
      now: { kind: 'file', bytes: Buffer.from('mine\n') },
      restored: { kind: 'file', bytes: Buffer.from('a0\n') },
    });
  });

  it('flags edits made between turns too, when rewinding past the turn that followed them', async () => {
    const { cwd, cps, cp } = await afterOneTurn();
    writeFileSync(join(cwd, 'b.txt'), 'between turns\n'); // the user, before the next message
    await cps.snapshot('second turn', 2);
    await byQuail(cps, () => writeFileSync(join(cwd, 'a.txt'), 'a2\n')); // quail, during it
    await cps.settle();
    expect((await cps.planRestore(cp)).conflicts).toEqual(['b.txt']);
    expect((await cps.planRestore(cps.list[1])).conflicts).toEqual([]);
  });

  it('counts a deleted file and a file turned into a directory as conflicts', async () => {
    const { cwd, cps, cp } = await afterOneTurn();
    rmSync(join(cwd, 'a.txt'));
    rmSync(join(cwd, 'b.txt'));
    mkdirSync(join(cwd, 'b.txt'));
    writeFileSync(join(cwd, 'b.txt', 'inner'), 'x\n');
    const plan = await cps.planRestore(cp);
    expect(plan.conflicts).toEqual(['a.txt', 'b.txt', 'b.txt/inner']);
    const sides = await cps.conflicts(cp, plan.conflicts);
    expect(sides.map((c) => [c.path, c.now.kind, c.restored.kind])).toEqual([
      ['a.txt', 'missing', 'file'],
      ['b.txt', 'directory', 'file'],
      ['b.txt/inner', 'file', 'missing'],
    ]);
  });

  it('skipping keeps the conflicting files and restores the rest', async () => {
    const { cwd, cps, cp } = await afterOneTurn();
    writeFileSync(join(cwd, 'a.txt'), 'mine\n');
    const plan = await cps.planRestore(cp);
    await cps.restore(cp, { keep: plan.conflicts });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('mine\n');
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('b0\n');
    expect(existsSync(join(cwd, 'new.txt'))).toBe(false);
    expect(cps.list).toEqual([cp]);
  });

  it('a kept file stays a conflict for a later rewind', async () => {
    const { cwd, cps, cp } = await afterOneTurn();
    writeFileSync(join(cwd, 'a.txt'), 'mine\n');
    await cps.restore(cp, { keep: ['a.txt'] });
    await cps.snapshot('again', 0);
    await cps.settle();
    expect((await cps.planRestore(cp)).conflicts).toEqual(['a.txt']);
  });

  it('overwriting restores everything, the user’s later edit included', async () => {
    const { cwd, cps, cp } = await afterOneTurn();
    writeFileSync(join(cwd, 'a.txt'), 'mine\n');
    await cps.restore(cp);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a0\n');
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('b0\n');
    expect(existsSync(join(cwd, 'new.txt'))).toBe(false);
    expect((await cps.planRestore(cp)).changed).toEqual([]);
  });

  it('a path with glob characters is kept literally, not as a pattern', async () => {
    const { cwd, cps, cp } = await afterOneTurn();
    writeFileSync(join(cwd, '*.txt'), 'star\n'); // made by the user after the turn
    const plan = await cps.planRestore(cp);
    expect(plan.conflicts).toEqual(['*.txt']);
    await cps.restore(cp, { keep: plan.conflicts });
    expect(readFileSync(join(cwd, '*.txt'), 'utf8')).toBe('star\n');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a0\n');
  });
});

describe('/rewind and files git ignores (#49)', () => {
  /** A repository whose .gitignore covers `app.local`, `local.cfg` and `notes.txt`, with a checkpoint taken. */
  async function ignoringProject() {
    const cwd = tempDir('rewind-ignored');
    mkdirSync(join(cwd, '.git'));
    writeFileSync(join(cwd, '.gitignore'), 'app.local\nlocal.cfg\nnotes.txt\n');
    writeFileSync(join(cwd, 'app.local'), 'KEY=old\n');
    writeFileSync(join(cwd, 'notes.txt'), 'mine\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    return { cwd, cps, cp };
  }

  it("brings back an ignored file quail's file tools changed, and removes one they created", async () => {
    const { cwd, cps, cp } = await ignoringProject();
    await cps.adoptIgnored(join(cwd, 'app.local'));
    await cps.adoptIgnored(join(cwd, 'local.cfg'));
    await byQuail(cps, () => {
      writeFileSync(join(cwd, 'app.local'), 'KEY=new\n');
      writeFileSync(join(cwd, 'local.cfg'), 'x\n');
    });
    await cps.settle();
    const plan = await cps.planRestore(cp);
    expect(plan.conflicts).toEqual([]);
    await cps.restore(cp);
    expect(readFileSync(join(cwd, 'app.local'), 'utf8')).toBe('KEY=old\n');
    expect(existsSync(join(cwd, 'local.cfg'))).toBe(false);
  });

  it('leaves an ignored file no quail tool wrote alone', async () => {
    const { cwd, cps, cp } = await ignoringProject();
    await byQuail(cps, () => writeFileSync(join(cwd, 'notes.txt'), 'changed by a command\n'));
    await cps.settle();
    await cps.restore(cp);
    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('changed by a command\n');
  });
});

// Ignored files are staged nowhere, so a rewind that puts something else in their place leaves no copy of them.
describe('/rewind asks before it puts a file back where an ignored one stands now', () => {
  /** Whether this disk treats names that differ only in case as one file; the Mac's does, Linux doesn't. */
  const probe = tempDir('rewind-case-probe');
  writeFileSync(join(probe, 'a'), '');
  const oneFile = existsSync(join(probe, 'A'));

  /** A project holding `held`, which quail's one tool call then changes with `quail`. */
  async function turnThat(held: string, quail: (cwd: string) => void) {
    const cwd = tempDir('rewind-stands');
    mkdirSync(dirname(join(cwd, held)), { recursive: true });
    writeFileSync(join(cwd, held), 'old\n');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    await byQuail(cps, () => {
      writeFileSync(join(cwd, 'a.txt'), 'a1\n');
      quail(cwd);
    });
    return { cwd, cps, cp };
  }
  const moveAndIgnore = (cwd: string) => {
    renameSync(join(cwd, 'config.json'), join(cwd, 'config.example.json'));
    writeFileSync(join(cwd, '.gitignore'), 'config.json\n');
  };

  for (const when of ['during the turn', 'after it'])
    it(`a file the owner wrote ${when} under a name quail freed and ignored`, async () => {
      const { cwd, cps, cp } = await turnThat('config.json', moveAndIgnore);
      if (when === 'after it') await cps.settle();
      writeFileSync(join(cwd, 'config.json'), 'my own keys\n');
      if (when === 'during the turn') await cps.settle();
      const { conflicts } = await cps.planRestore(cp);
      // The old words are under the new name only: with config.json kept, they would be nowhere (#494).
      expect(conflicts).toEqual(['config.json', 'config.example.json']);
      const [shown] = await cps.conflicts(cp, conflicts);
      expect(shown.now).toEqual({ kind: 'file', bytes: Buffer.from('my own keys\n') });
      expect(shown.restored).toEqual({ kind: 'file', bytes: Buffer.from('old\n') });
      await cps.restore(cp, { keep: conflicts });
      expect(readFileSync(join(cwd, 'config.json'), 'utf8')).toBe('my own keys\n');
      expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a0\n');
      expect(readFileSync(join(cwd, 'config.example.json'), 'utf8')).toBe('old\n');
    });

  it('a folder with an ignored file in it, where the checkpoint has a file', async () => {
    const { cwd, cps, cp } = await turnThat('data', (cwd) => {
      rmSync(join(cwd, 'data'));
      mkdirSync(join(cwd, 'data'));
      writeFileSync(join(cwd, '.gitignore'), 'data/\n');
    });
    writeFileSync(join(cwd, 'data', 'mine.md'), 'mine\n');
    await cps.settle();
    const { conflicts } = await cps.planRestore(cp);
    expect(conflicts).toEqual(['data']);
    await cps.restore(cp, { keep: conflicts });
    expect(readFileSync(join(cwd, 'data', 'mine.md'), 'utf8')).toBe('mine\n');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a0\n');
  });

  it('an ignored file where the checkpoint has a folder, named as what stands there', async () => {
    const { cwd, cps, cp } = await turnThat('data/deep/x.txt', (cwd) => {
      rmSync(join(cwd, 'data'), { recursive: true });
      writeFileSync(join(cwd, '.gitignore'), 'data\n');
    });
    writeFileSync(join(cwd, 'data'), 'mine\n');
    await cps.settle();
    const { conflicts } = await cps.planRestore(cp);
    expect(conflicts).toEqual(['data']);
    const [shown] = await cps.conflicts(cp, conflicts);
    expect(shown.now).toEqual({ kind: 'file', bytes: Buffer.from('mine\n') });
    expect(shown.restored).toEqual({ kind: 'directory' });
    // The folder can't come back while the file is kept, so nothing is touched and the error says to move it.
    const err = await cps.restore(cp, { keep: conflicts }).catch((e) => e);
    expect(err).toBeInstanceOf(RestoreError);
    expect((err as Error).message).toMatch(/^Nothing was rewound: data\/deep\/x\.txt can't be restored while data/);
    expect(readFileSync(join(cwd, 'data'), 'utf8')).toBe('mine\n');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a1\n');
  });

  it.skipIf(!oneFile)('and does not replace a kept one whose name differs in case', async () => {
    const { cwd, cps, cp } = await turnThat('data/x.txt', (cwd) => {
      rmSync(join(cwd, 'data'), { recursive: true });
      writeFileSync(join(cwd, '.gitignore'), 'Data\ndata\n');
    });
    writeFileSync(join(cwd, 'Data'), 'mine\n');
    await cps.settle();
    const { conflicts } = await cps.planRestore(cp);
    expect(conflicts).toEqual(['Data']);
    const err = await cps.restore(cp, { keep: conflicts }).catch((e) => e);
    expect(err).toBeInstanceOf(RestoreError);
    expect((err as Error).message).toMatch(/^Nothing was rewound: data\/x\.txt can't be restored while Data/);
    expect(readFileSync(join(cwd, 'Data'), 'utf8')).toBe('mine\n');
  });

  for (const holds of ['a staged file', 'nothing'])
    it(`but not about a folder that holds ${holds}`, async () => {
      const { cwd, cps, cp } = await turnThat('data', (cwd) => {
        rmSync(join(cwd, 'data'));
        mkdirSync(join(cwd, 'data'));
        if (holds === 'a staged file') writeFileSync(join(cwd, 'data', 'made.md'), 'made by quail\n');
      });
      await cps.settle();
      expect((await cps.planRestore(cp)).conflicts).toEqual([]);
      await cps.restore(cp);
      expect(readFileSync(join(cwd, 'data'), 'utf8')).toBe('old\n');
    });
});

describe('/rewind to before quail first edited a file the checkpoint does not hold (#222)', () => {
  /** An `.env` the project ignores, on disk through a first turn that leaves it alone and into a second. */
  async function twoTurns() {
    const cwd = tempDir('rewind-env');
    const env = join(cwd, '.env');
    writeFileSync(join(cwd, '.gitignore'), '.env\ncreated.cfg\n');
    writeFileSync(env, 'DEBUG=0\n');
    const cps = new Checkpoints(cwd);
    const first = (await cps.snapshot('turn 1', 0))!;
    await cps.settle();
    const second = (await cps.snapshot('turn 2', 2))!;
    return { cwd, env, cps, first, second };
  }

  it('keeps and names an ignored file that was there all along, instead of deleting it', async () => {
    const { cwd, env, cps, first } = await twoTurns();
    await byFileTool(cps, env, 'DEBUG=1\n');
    await cps.settle();
    const plan = await cps.planRestore(first);
    expect(plan.changed).toEqual([]);
    expect(plan.conflicts).toEqual([]);
    const done = await cps.restore(first);
    expect(done.untouched.leftOut).toEqual(['.env']);
    expect(readFileSync(join(cwd, '.env'), 'utf8')).toBe('DEBUG=1\n');
  });

  it('still restores it when rewinding to the turn that first edited it', async () => {
    const { env, cps, second } = await twoTurns();
    await byFileTool(cps, env, 'DEBUG=1\n');
    await cps.settle();
    await cps.restore(second);
    expect(readFileSync(env, 'utf8')).toBe('DEBUG=0\n');
  });

  it('keeps it for another conversation on the project, and after a restart', async () => {
    const { cwd, env, cps, first } = await twoTurns();
    await byFileTool(cps, env, 'DEBUG=1\n');
    await cps.settle();
    const reopened = new Checkpoints(cwd);
    await reopened.resume([first]);
    await reopened.restore(reopened.list[0]);
    expect(readFileSync(env, 'utf8')).toBe('DEBUG=1\n');
  });

  it('keeps a file that stopped being ignored before quail edited it', async () => {
    const { cwd, env, cps, first } = await twoTurns();
    writeFileSync(join(cwd, '.gitignore'), '');
    await cps.settle();
    await cps.snapshot('turn 3', 4); // the file joins the snapshots here
    await byFileTool(cps, env, 'DEBUG=1\n');
    await cps.settle();
    await cps.restore(first, { keep: [] });
    expect(existsSync(env)).toBe(true);
  });

  it("keeps it when a subagent's file tool is the one that replaces it", async () => {
    const { cwd, env, cps, first } = await twoTurns();
    writeFileSync(join(cwd, '.gitignore'), '');
    await cps.settle();
    await cps.snapshot('turn 3', 4);
    // The subagent's call is bracketed inside the parent's bracket around the task call (see forwardFileHistory).
    const task = await cps.beginTool();
    await byFileTool(cps, env, 'DEBUG=1\n');
    await cps.endTool(task);
    await cps.settle();
    await cps.restore(first);
    expect(existsSync(env)).toBe(true);
  });

  it('removes a file quail created again after a rewind, or after the owner deleted it (/retry)', async () => {
    const { cwd, cps, first } = await twoTurns();
    const made = join(cwd, 'a.py');
    await byFileTool(cps, made, 'a\n');
    await byFileTool(cps, made, 'b\n');
    await cps.settle();
    await cps.restore(first);
    expect(existsSync(made)).toBe(false);
    for (const label of ['again', 'once more']) {
      const cp = (await cps.snapshot(label, 2))!;
      await byFileTool(cps, made, 'c\n');
      await byFileTool(cps, made, 'd\n');
      await cps.settle();
      await cps.restore(cp);
      expect(existsSync(made)).toBe(false);
    }
    await byFileTool(cps, made, 'e\n');
    await byFileTool(cps, made, 'f\n');
    rmSync(made);
    await cps.settle();
    const cp = (await cps.snapshot('after the owner deleted it', 4))!;
    await byFileTool(cps, made, 'g\n');
    await byFileTool(cps, made, 'h\n');
    await cps.settle();
    await cps.restore(cp);
    expect(existsSync(made)).toBe(false);
  });

  it('removes the new name of a file quail renamed and then edited, and brings back the old one', async () => {
    const { cwd, cps } = await twoTurns();
    const [from, to] = [join(cwd, 'a.ts'), join(cwd, 'b.ts')];
    writeFileSync(from, 'one\n');
    const cp = (await cps.snapshot('rename it', 4))!;
    await byQuail(cps, () => renameSync(from, to));
    await byFileTool(cps, to, 'two\n');
    await byFileTool(cps, to, 'three\n');
    await cps.settle();
    await cps.restore(cp);
    expect(readFileSync(from, 'utf8')).toBe('one\n');
    expect(existsSync(to)).toBe(false);
  });

  it('keeps a file it cannot judge when the record of what was replaced is damaged', async () => {
    const { cwd, env, cps, first } = await twoTurns();
    const made = join(cwd, 'created.cfg'); // quail's own, which an intact record lets the rewind remove
    await byFileTool(cps, env, 'DEBUG=1\n');
    await byFileTool(cps, made, 'a\n');
    await cps.settle();
    const shadow = join(dataDir(), 'checkpoints');
    for (const repo of readdirSync(shadow)) {
      const record = join(shadow, repo, 'replaced.json');
      if (existsSync(record)) writeFileSync(record, '{"cut short');
    }
    await cps.restore(first);
    expect(existsSync(env)).toBe(true);
    expect(existsSync(made)).toBe(true);
  });

  it('removes a file quail created, however often quail edited it since', async () => {
    const { cwd, cps, first } = await twoTurns();
    const made = join(cwd, 'created.cfg');
    await byFileTool(cps, made, 'a\n');
    await byFileTool(cps, made, 'b\n');
    await cps.settle();
    await cps.snapshot('turn 3', 4);
    await byFileTool(cps, made, 'c\n');
    await cps.settle();
    await cps.restore(first);
    expect(existsSync(made)).toBe(false);
  });
});

/** A file tool's write as the session makes it: adopted first, then replaced by rename, inside the tool bracket. */
async function byFileTool(cps: Checkpoints, path: string, content: string) {
  await cps.adoptIgnored(path);
  await byQuail(cps, () => {
    writeFileSync(`${path}.tmp`, content);
    renameSync(`${path}.tmp`, path);
  });
  await cps.noteWritten(path);
}
