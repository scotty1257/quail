import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Checkpoints, RestoreError } from '../src/git/checkpoints';
import { MAX_DIFF_BYTES } from '../src/git/fileside';
import { conflictPatch } from '../src/ui/conflict';
import { tempDir } from './helpers';

// The longest test here makes some forty rewinds: 3 s on a quiet Mac, and past vitest's 5 s limit on a busy one.
vi.setConfig({ testTimeout: 60_000 });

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

describe('/rewind when one of its git commands fails', () => {
  afterEach(() => vi.unstubAllEnvs());

  /**
   * A `git` in front of the real one that counts its runs in `count`, once that file is there, and fails the run
   * whose number is in `fail`: as a full disk or a lock makes one command fail and not the next.
   */
  function countingGit() {
    const dir = tempDir('rewind-git');
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const [count, fail] = [join(dir, 'count'), join(dir, 'fail')];
    const script = [
      '#!/bin/sh',
      `if [ -f '${count}' ]; then`,
      `  n=$(($(cat '${count}') + 1)); echo $n > '${count}'`,
      `  if [ "$n" = "$(cat '${fail}')" ]; then echo 'fatal: No space left on device' >&2; exit 128; fi`,
      'fi',
      `exec '${real}' "$@"`,
    ];
    writeFileSync(join(dir, 'git'), `${script.join('\n')}\n`);
    chmodSync(join(dir, 'git'), 0o755);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH}`);
    return {
      /** Run `f` with git run number `n` failing (0 for none); answers how many git runs it made. */
      async failing(n: number, f: () => Promise<void>) {
        writeFileSync(fail, `${n}`);
        writeFileSync(count, '0');
        await f();
        const runs = Number(readFileSync(count, 'utf8'));
        rmSync(count);
        return runs;
      },
    };
  }

  /**
   * A turn in which the owner made three files: in view, in an ignored folder, and under an ignored name. quail then
   * lifted the ignore rules, renamed one file and made another.
   */
  async function mixedTurn() {
    const cwd = tempDir('rewind-each');
    const put = (path: string, text: string) => writeFileSync(join(cwd, path), text);
    mkdirSync(join(cwd, 'notes'));
    put('a.txt', 'a0');
    put('b.txt', 'b0');
    put('.gitignore', 'notes/\n*.local\n');
    put('notes/old.md', 'mine');
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    put('notes/new.md', 'mine');
    put('cfg.local', 'mine');
    put('mine.md', 'mine');
    const mark = await cps.beginTool();
    put('.gitignore', '');
    put('made.md', 'made by quail');
    put('a.txt', 'a1');
    renameSync(join(cwd, 'b.txt'), join(cwd, 'c.txt'));
    await cps.endTool(mark);
    await cps.settle();
    return { cwd, cps, cp };
  }

  it("deletes none of the owner's files, whichever one it is", async () => {
    const git = countingGit();
    let turn = await mixedTurn();
    /** What the rewind asked about, and how it ended. */
    const rewind = async () => {
      const { conflicts } = await turn.cps.planRestore(turn.cp);
      await turn.cps.restore(turn.cp, { keep: conflicts });
      return conflicts;
    };
    let asked: string[] = [];
    const runs = await git.failing(0, async () => {
      asked = await rewind();
    });
    expect(asked).toEqual(['mine.md']);
    let refused = 0;
    for (let n = 1; n <= runs; n++) {
      if (!existsSync(join(turn.cwd, 'made.md')) || readFileSync(join(turn.cwd, 'a.txt'), 'utf8') !== 'a1')
        turn = await mixedTurn(); // the last round did rewind something
      await git.failing(n, async () => {
        const err: Error | undefined = await rewind().then(
          () => undefined,
          (e) => e,
        );
        if (/^Nothing was rewound/.test(err?.message ?? '')) refused++;
      });
      for (const path of ['notes/old.md', 'notes/new.md', 'cfg.local', 'mine.md'])
        expect(existsSync(join(turn.cwd, path)), `${path} after git run ${n} of ${runs} failed`).toBe(true);
    }
    expect(refused).toBeGreaterThan(0);
  });
});

describe('a file saved in the instant before a rewind writes', () => {
  /** A turn in which quail changed a.txt and b.txt, and nobody c.txt. */
  async function turnBesideC() {
    const cwd = tempDir('rewind-instant');
    const put = (path: string, text: string) => writeFileSync(join(cwd, path), text);
    for (const name of ['a', 'b', 'c']) put(`${name}.txt`, `${name}0`);
    const cps = new Checkpoints(cwd);
    const cp = (await cps.snapshot('turn', 0))!;
    const mark = await cps.beginTool();
    put('a.txt', 'a1');
    put('b.txt', 'b1');
    await cps.endTool(mark);
    await cps.settle();
    return { cwd, put, cps, cp };
  }

  it.each([[[]], [['b.txt']]])('stays as saved when the rewind does not list it (kept: %j)', async (keep) => {
    const { cwd, put, cps, cp } = await turnBesideC();
    const runner = cps as unknown as GitRunner;
    const git = runner.git.bind(cps);
    // The safety commit comes after the files were compared and before any is written.
    vi.spyOn(runner, 'git').mockImplementation(async (args, timeout) => {
      const out = await git(args, timeout);
      if (args[0] === 'commit') put('c.txt', 'saved just now');
      return out;
    });
    await cps.restore(cp, { keep });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a0');
    expect(readFileSync(join(cwd, 'c.txt'), 'utf8')).toBe('saved just now');
  });
});
