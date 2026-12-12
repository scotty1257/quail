import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Checkpoints, rewindConflicts } from '../src/checkpoints';
import { tempDir } from './helpers';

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
