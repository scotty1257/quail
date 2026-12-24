import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type Checkpoint, Checkpoints } from '../src/git/checkpoints';
import { tempDir } from './helpers';

/**
 * A file tool's first write to an ignored file adds that file to the turn's checkpoint. The checkpoint must stay what
 * it was otherwise: the project from before the turn, not from the middle of it (#521).
 */

vi.setConfig({ testTimeout: 30_000 });

/** What the project holds before the turn; quail's file tool edits the ignored `.env.local` in it. */
const BEFORE = { '.gitignore': '*.local\n', '.env.local': 'KEY=old\n', 'a.md': 'a0\n' };

/** A project folder with quail's hands on it, at the start of a turn. */
async function turnStarts() {
  const cwd = tempDir('adopted');
  const at = (path: string) => join(cwd, path);
  for (const [path, text] of Object.entries(BEFORE)) writeFileSync(at(path), text);
  const cps = new Checkpoints(cwd);
  const cp = (await cps.snapshot('turn', 0))!;
  const byQuail = async (run: () => void) => {
    const mark = await cps.beginTool();
    run();
    await cps.endTool(mark);
  };
  /** As edit_file goes about the ignored file, which it replaces by a new one; the last thing in the turn. */
  const editEnv = async () => {
    await cps.adoptIgnored(at('.env.local'));
    await byQuail(() => {
      writeFileSync(at('new-env'), 'KEY=new\n');
      renameSync(at('new-env'), at('.env.local'));
    });
    await cps.settle();
  };
  return { at, cps, cp, byQuail, editEnv };
}

/** The answer of a git command run on quail's private repository. */
const shadowGit = (cps: Checkpoints, ...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', cwd: (cps as unknown as { gitDir: string }).gitDir });

/** What a checkpoint holds, by path. */
function heldBy(cps: Checkpoints, cp: Checkpoint): Record<string, string> {
  const names = shadowGit(cps, 'ls-tree', '-r', '--name-only', cp.sha).split('\n').filter(Boolean);
  return Object.fromEntries(names.map((name) => [name, shadowGit(cps, 'show', `${cp.sha}:${name}`)]));
}

describe('a checkpoint that takes in an ignored file is still the project from before the turn', () => {
  const changes: [string, (at: (path: string) => string) => void][] = [
    ['an edit', (at) => writeFileSync(at('a.md'), 'a1\n')],
    ['a new file', (at) => writeFileSync(at('new.md'), 'new\n')],
    ['a deletion', (at) => rmSync(at('a.md'))],
    ['a rename', (at) => renameSync(at('a.md'), at('b.md'))],
  ];
  for (const [what, change] of changes)
    it(`after ${what} of quail's earlier in the turn`, async () => {
      const { at, cps, cp, byQuail, editEnv } = await turnStarts();
      await byQuail(() => change(at));
      await editEnv();
      expect(heldBy(cps, cp)).toEqual(BEFORE);
      expect((await cps.planRestore(cp)).conflicts).toEqual([]);
      await cps.restore(cp);
      for (const [path, text] of Object.entries(BEFORE)) expect(readFileSync(at(path), 'utf8')).toBe(text);
      expect([existsSync(at('new.md')), existsSync(at('b.md'))]).toEqual([false, false]);
    });

  it("and after an edit of the owner's, which a rewind asks about", async () => {
    const { at, cps, cp, editEnv } = await turnStarts();
    writeFileSync(at('a.md'), 'mine\n');
    await cps.beginTool(); // a call that has staged the edit
    await editEnv();
    expect(heldBy(cps, cp)).toEqual(BEFORE);
    expect((await cps.planRestore(cp)).conflicts).toEqual(['a.md']);
  });

  it('and keeps its label, and the checkpoint before it', async () => {
    const { at, cps, cp, byQuail, editEnv } = await turnStarts();
    const log = (sha: string) => shadowGit(cps, 'log', '--format=%s', sha).trim().split('\n');
    const labels = log(cp.sha);
    await byQuail(() => writeFileSync(at('a.md'), 'a1\n'));
    await editEnv();
    expect(log(cp.sha)).toEqual(labels);
    const next = (await cps.snapshot('next turn', 1))!;
    expect(log(next.sha)).toEqual(['next turn', ...labels]);
  });
});
