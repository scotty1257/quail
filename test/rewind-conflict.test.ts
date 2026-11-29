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
  writeFileSync(join(cwd, 'a.txt'), 'a1\n');
  writeFileSync(join(cwd, 'b.txt'), 'b1\n');
  writeFileSync(join(cwd, 'new.txt'), 'n1\n');
  await cps.settle();
  return { cwd, cps, cp };
}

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
    writeFileSync(join(cwd, 'a.txt'), 'a2\n'); // quail, during it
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
