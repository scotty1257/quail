import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Checkpoints, FilesChanged, RestoreError } from '../src/git/checkpoints';
import { MAX_DIFF_BYTES } from '../src/git/fileside';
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

describe('/rewind that fails partway (P1.9)', () => {
  /** quail changed a.txt and made new.txt; the user's edit to b.txt is kept, so the per-path restore runs. */
  async function keepingB() {
    const cwd = tempDir('rewind-partial');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    writeFileSync(join(cwd, 'b.txt'), 'b0\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    const mark = await cps.beginTool();
    writeFileSync(join(cwd, 'a.txt'), 'a1\n');
    writeFileSync(join(cwd, 'new.txt'), 'n1\n');
    await cps.endTool(mark);
    await cps.settle();
    writeFileSync(join(cwd, 'b.txt'), 'mine\n');
    return { cwd, cps, cp };
  }

  it('stops at the first failure, names what was and was not restored, and points at the saved state', async () => {
    const { cwd, cps, cp } = await keepingB();
    const runner = cps as unknown as GitRunner;
    const git = runner.git.bind(cps);
    vi.spyOn(runner, 'git').mockImplementation(async (args, timeout) => {
      if (args.includes('rm')) throw new Error('unlink failed');
      return git(args, timeout);
    });
    const err = (await cps.restore(cp, { keep: ['b.txt'] }).catch((e) => e)) as RestoreError;
    expect(err).toBeInstanceOf(RestoreError);
    expect(err.restored).toEqual([]);
    expect(err.notRestored.sort()).toEqual(['a.txt', 'new.txt']);
    expect(err.before).toMatch(/^[0-9a-f]{40}$/);
    expect(err.message).toMatch(/Not restored: .*a\.txt/);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a1\n'); // untouched: the restore stopped before it
    expect(existsSync(join(cwd, 'new.txt'))).toBe(true);
  });

  it('changes nothing when a file to remove is no longer a plain file', async () => {
    const { cwd, cps, cp } = await keepingB();
    const runner = cps as unknown as GitRunner;
    const git = runner.git.bind(cps);
    // Between planning and removing, new.txt became a folder (a race with the user or a build).
    vi.spyOn(runner, 'git').mockImplementation(async (args, timeout) => {
      const out = await git(args, timeout);
      if (args[0] === 'commit' && args.some((a) => a.startsWith('before rewind'))) {
        rmSync(join(cwd, 'new.txt'));
        mkdirSync(join(cwd, 'new.txt'));
      }
      return out;
    });
    const err = (await cps.restore(cp, { keep: ['b.txt'] }).catch((e) => e)) as RestoreError;
    expect(err).toBeInstanceOf(RestoreError);
    expect(err.restored).toEqual([]);
    expect(err.message).toMatch(/new\.txt/);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a1\n');
  });
});

describe('a file saved in the instant before a restore replaces it (#492)', () => {
  const read = (cwd: string, name: string) => readFileSync(join(cwd, name), 'utf8');

  /**
   * The turn of afterOneTurn, with its edits bracketed as a tool call's: they are quail's, and no conflict. `others`
   * are files the turn leaves as they are.
   */
  async function turnByQuail(others: Record<string, string> = {}) {
    const cwd = tempDir('rewind');
    for (const [name, text] of Object.entries(others)) writeFileSync(join(cwd, name), text);
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    writeFileSync(join(cwd, 'b.txt'), 'b0\n');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('first turn', 0))!;
    const mark = await cps.beginTool();
    writeFileSync(join(cwd, 'a.txt'), 'a1\n');
    writeFileSync(join(cwd, 'b.txt'), 'b1\n');
    writeFileSync(join(cwd, 'new.txt'), 'n1\n');
    await cps.endTool(mark);
    await cps.settle();
    return { cwd, cps, cp };
  }

  /** Saves files as the restore makes its safety commit: after it compared them, before it writes. */
  function saveMeanwhile(cps: Checkpoints, save: () => void) {
    const runner = cps as unknown as GitRunner;
    const git = runner.git.bind(cps);
    vi.spyOn(runner, 'git').mockImplementation(async (args, timeout) => {
      const done = await git(args, timeout);
      if (args[0] === 'commit') save();
      return done;
    });
  }

  it.each([
    ['everything goes back', [], 'a.txt'],
    ['another file is kept', ['b.txt'], 'a.txt'],
    ['quail created it', [], 'new.txt'],
  ])('stops the restore before anything is touched: %s', async (_, keep, name) => {
    const { cwd, cps, cp } = await turnByQuail();
    saveMeanwhile(cps, () => writeFileSync(join(cwd, name), 'saved just now\n'));
    const err = await cps.restore(cp, { keep }).catch((e) => e);
    const now = { 'a.txt': 'a1\n', 'b.txt': 'b1\n', 'new.txt': 'n1\n', [name]: 'saved just now\n' };
    for (const [file, text] of Object.entries(now)) expect(read(cwd, file), file).toBe(text);
    expect(err).toBeInstanceOf(FilesChanged);
    // Nothing is lost for the next try, which finds the file changed outside quail.
    expect((await cps.planRestore(cp)).conflicts).toEqual([name]);
  });

  it('stops for a file made again where the restore puts one back', async () => {
    const { cwd, cps, cp } = await turnByQuail();
    rmSync(join(cwd, 'a.txt'));
    saveMeanwhile(cps, () => writeFileSync(join(cwd, 'a.txt'), 'saved just now\n'));
    const err = await cps.restore(cp).catch((e) => e);
    expect([read(cwd, 'a.txt'), read(cwd, 'b.txt')]).toEqual(['saved just now\n', 'b1\n']);
    expect(err).toBeInstanceOf(FilesChanged);
  });

  it('stops when what changed outside quail is not what the owner has seen', async () => {
    const { cwd, cps, cp } = await turnByQuail();
    writeFileSync(join(cwd, 'a.txt'), 'mine\n');
    const seen = await cps.conflicts(cp, ['a.txt']);
    writeFileSync(join(cwd, 'a.txt'), 'mine, later\n');
    for (const stale of [seen, []]) {
      const err = await cps.restore(cp, { seen: stale }).catch((e) => e);
      expect([read(cwd, 'a.txt'), read(cwd, 'b.txt')]).toEqual(['mine, later\n', 'b1\n']);
      expect(err).toBeInstanceOf(FilesChanged);
    }
    await cps.restore(cp, { seen: await cps.conflicts(cp, ['a.txt']) });
    expect([read(cwd, 'a.txt'), read(cwd, 'b.txt')]).toEqual(['a0\n', 'b0\n']);
  });

  it.each([[[]], [['b.txt']]])(
    'leaves alone what it has no reason to touch, saved or deleted just now (kept: %j)',
    async (keep) => {
      const { cwd, cps, cp } = await turnByQuail({ 'c.txt': 'c0\n', 'd.txt': 'd0\n' });
      saveMeanwhile(cps, () => {
        writeFileSync(join(cwd, 'c.txt'), 'saved just now\n');
        rmSync(join(cwd, 'd.txt'));
      });
      await cps.restore(cp, { keep });
      expect([read(cwd, 'a.txt'), read(cwd, 'c.txt')]).toEqual(['a0\n', 'saved just now\n']);
      expect(existsSync(join(cwd, 'd.txt'))).toBe(false);
    },
  );

  it('puts back a file that became a folder, and a folder that became a file', async () => {
    const { cwd, cps, cp } = await turnByQuail();
    rmSync(join(cwd, 'a.txt'));
    mkdirSync(join(cwd, 'a.txt'));
    writeFileSync(join(cwd, 'a.txt', 'inside.txt'), 'in\n');
    await cps.settle();
    const later = (await cps.snapshot('second turn', 0))!;
    rmSync(join(cwd, 'a.txt'), { recursive: true });
    writeFileSync(join(cwd, 'a.txt'), 'a file again\n');
    await cps.restore(later);
    expect(read(cwd, 'a.txt/inside.txt')).toBe('in\n');
    await cps.restore(cp);
    expect([read(cwd, 'a.txt'), read(cwd, 'b.txt')]).toEqual(['a0\n', 'b0\n']);
  });

  it('goes on past a file that was only touched, or is kept', async () => {
    const { cwd, cps, cp } = await turnByQuail();
    saveMeanwhile(cps, () => {
      writeFileSync(join(cwd, 'a.txt'), 'a1\n');
      writeFileSync(join(cwd, 'b.txt'), 'kept and saved\n');
    });
    await cps.restore(cp, { keep: ['b.txt'] });
    expect([read(cwd, 'a.txt'), read(cwd, 'b.txt')]).toEqual(['a0\n', 'kept and saved\n']);
  });
});
