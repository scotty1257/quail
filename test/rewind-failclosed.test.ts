import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Checkpoints } from '../src/checkpoints';
import { MAX_DIFF_BYTES } from '../src/fileside';
import { conflictPatch } from '../src/ui/conflict';
import { tempDir } from './helpers';

/** The private git runner, to watch or break it. */
type GitRunner = { git: (args: string[], timeout?: number) => Promise<{ stdout: string }> };

/** A project with a.txt and b.txt, a checkpoint at the start of a turn, and quail's edits during that turn. */
async function afterOneTurn() {
  const cwd = tempDir('rewind');
  writeFileSync(join(cwd, 'a.txt'), 'a0\n');
  writeFileSync(join(cwd, 'b.txt'), 'b0\n');
  const cps = new Checkpoints(cwd);
  const cp = (await cps.snapshot('first turn', 0))!;
  writeFileSync(join(cwd, 'a.txt'), 'a1\n');
  writeFileSync(join(cwd, 'b.txt'), 'b1\n');
  writeFileSync(join(cwd, 'new.txt'), 'n1\n');
  await cps.settle();
  return { cwd, cps, cp };
}

describe('/rewind conflicts: failing closed', () => {
  it('when a turn could not be settled, an edit before the next turn still counts as outside quail', async () => {
    const { cwd, cps, cp } = await afterOneTurn();
    await cps.snapshot('second turn', 2);
    const runner = cps as unknown as GitRunner;
    const git = runner.git.bind(cps);
    const spy = vi.spyOn(runner, 'git').mockImplementation(async (args, timeout) => {
      if (args.includes('write-tree')) throw new Error('disk full');
      return git(args, timeout);
    });
    await cps.settle(); // the end of the second turn fails to settle
    spy.mockRestore();
    writeFileSync(join(cwd, 'b.txt'), 'between turns\n'); // the user, before the third turn
    await cps.snapshot('third turn', 4);
    await cps.settle();
    expect((await cps.planRestore(cp)).conflicts).toContain('b.txt');
  });

  it('waits for a settle in progress before listing changes, so /diff never races it', async () => {
    const { cwd, cps, cp } = await afterOneTurn();
    // A settle still running (as right after a turn): hold the queue until it "finishes".
    let release = () => {};
    (cps as unknown as { queue: Promise<void> }).queue = new Promise<void>((r) => {
      release = r;
    });
    writeFileSync(join(cwd, 'b.txt'), 'later\n');
    let done = false;
    const changed = cps.changedSince(cp).then((c) => {
      done = true;
      return c;
    });
    const diff = cps.diffSince(cp);
    await new Promise((r) => setTimeout(r, 50));
    expect(done).toBe(false);
    release();
    expect((await changed).length).toBe(3);
    expect(await diff).toContain('later');
  });

  it('reads hundreds of conflicting files with a handful of git processes', async () => {
    const cwd = tempDir('rewind-many');
    const names = Array.from({ length: 300 }, (_, i) => `f${i}.txt`);
    for (const n of names) writeFileSync(join(cwd, n), `${n} before\n`);
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('one', 0))!;
    await cps.settle();
    for (const n of names) writeFileSync(join(cwd, n), `${n} mine\n`);
    const spy = vi.spyOn(cps as unknown as GitRunner, 'git');
    const sides = await cps.conflicts(cp, names);
    expect(spy.mock.calls.length).toBeLessThan(10);
    expect(sides[123]).toEqual({
      path: 'f123.txt',
      now: { kind: 'file', bytes: Buffer.from('f123.txt mine\n') },
      restored: { kind: 'file', bytes: Buffer.from('f123.txt before\n') },
    });
  });

  it('shows a file too large to diff as such instead of failing the rewind', async () => {
    const cwd = tempDir('rewind-large');
    const big = Buffer.alloc(MAX_DIFF_BYTES + 1, 'a');
    writeFileSync(join(cwd, 'big.txt'), big);
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('one', 0))!;
    await cps.settle();
    writeFileSync(join(cwd, 'big.txt'), Buffer.concat([big, Buffer.from('b')]));
    const [c] = await cps.conflicts(cp, ['big.txt']);
    expect(c.now).toMatchObject({ kind: 'large', size: MAX_DIFF_BYTES + 2 });
    expect(c.restored).toMatchObject({ kind: 'large', size: MAX_DIFF_BYTES + 1 });
    expect(conflictPatch(c)).toContain('too large to diff');
  });
});
