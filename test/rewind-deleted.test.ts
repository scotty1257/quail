import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type Checkpoint, Checkpoints } from '../src/git/checkpoints';
import { tempDir } from './helpers';

/**
 * The owner writes a file between two turns, and quail deletes it in a later one. A rewind past both finds it neither
 * on disk nor in its checkpoint: the only copy is in a checkpoint the rewind drops (#536).
 */

// Several turns a test, some ten git commands each: past vitest's 5 s limit on a busy Mac.
vi.setConfig({ testTimeout: 30_000 });

const IDEAS = 'my first idea\nmy second idea\nmy third idea\n';

/** A project after one turn of quail's; `first` is the checkpoint from before that turn. */
async function afterOneTurn() {
  const cwd = tempDir('rewind-deleted');
  const at = (path: string) => join(cwd, path);
  const put = (path: string, text: string) => writeFileSync(at(path), text);
  const read = (path: string) => (existsSync(at(path)) ? readFileSync(at(path), 'utf8') : 'none');
  put('README.md', 'readme\n');
  put('plan.md', 'the plan\n');
  const cps = new Checkpoints(cwd);
  /** A turn in which quail makes these changes, one tool call each. */
  const turn = async (...calls: (() => void)[]): Promise<Checkpoint> => {
    const cp = await cps.snapshot(`turn ${cps.list.length + 1}`, cps.list.length);
    for (const call of calls) {
      const mark = await cps.beginTool();
      call();
      await cps.endTool(mark);
    }
    await cps.settle();
    return cp!;
  };
  /** Rewinds, keeping what the rewind asks about; answers with that. */
  const rewindKeeping = async (cp: Checkpoint) => {
    const { conflicts } = await cps.planRestore(cp);
    await cps.restore(cp, { keep: conflicts });
    return conflicts;
  };
  const first = await turn(() => put('made.md', 'made by quail\n'));
  return { cwd, at, put, read, cps, turn, rewindKeeping, first };
}

describe("a rewind asks about a file of the owner's that quail deleted in a later turn", () => {
  it('and puts it back when they keep it', async () => {
    const { at, put, read, cps, turn, rewindKeeping, first } = await afterOneTurn();
    put('ideas.md', IDEAS);
    await turn(() => rmSync(at('ideas.md')));
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts).toEqual(['ideas.md']);
    expect(await cps.conflicts(first, conflicts)).toEqual([
      { path: 'ideas.md', now: { kind: 'file', bytes: Buffer.from(IDEAS) }, restored: { kind: 'missing' }, gone: true },
    ]);
    await rewindKeeping(first);
    expect([read('ideas.md'), read('made.md')]).toEqual([IDEAS, 'none']);
  });

  it('and leaves it deleted when they say so', async () => {
    const { at, put, read, cps, turn, first } = await afterOneTurn();
    put('ideas.md', IDEAS);
    await turn(() => rmSync(at('ideas.md')));
    await cps.planRestore(first);
    await cps.restore(first);
    expect(read('ideas.md')).toBe('none');
  });

  it('after it put the words into another file, which goes back', async () => {
    const { at, put, read, turn, rewindKeeping, first } = await afterOneTurn();
    put('ideas.md', IDEAS);
    await turn(() => {
      put('README.md', `readme\n${IDEAS}`);
      rmSync(at('ideas.md'));
    });
    await turn(() => put('other.md', 'more work\n'));
    expect(await rewindKeeping(first)).toEqual(['ideas.md']);
    expect([read('ideas.md'), read('README.md')]).toEqual([IDEAS, 'readme\n']);
  });

  it('under the name quail had given it', async () => {
    const { at, put, read, turn, rewindKeeping, first } = await afterOneTurn();
    put('ideas.md', IDEAS);
    await turn(() => renameSync(at('ideas.md'), at('notes.md')));
    await turn(() => rmSync(at('notes.md')));
    expect(await rewindKeeping(first)).toEqual(['notes.md']);
    expect(read('notes.md')).toBe(IDEAS);
  });

  it('with the version they last saved, when the checkpoint has an older one', async () => {
    const { at, put, read, cps, turn, rewindKeeping, first } = await afterOneTurn();
    put('plan.md', 'the plan, as I changed it\n');
    await turn(() => rmSync(at('plan.md')));
    const { conflicts } = await cps.planRestore(first);
    expect(await cps.conflicts(first, conflicts)).toEqual([
      {
        path: 'plan.md',
        now: { kind: 'file', bytes: Buffer.from('the plan, as I changed it\n') },
        restored: { kind: 'file', bytes: Buffer.from('the plan\n') },
        gone: true,
      },
    ]);
    await rewindKeeping(first);
    expect(read('plan.md')).toBe('the plan, as I changed it\n');
  });

  it('also after the conversation was reopened, when the turn that deleted it was the last one', async () => {
    const { at, put, read, cwd, cps, turn, first } = await afterOneTurn();
    put('ideas.md', IDEAS);
    await turn(() => rmSync(at('ideas.md')));
    const reopened = new Checkpoints(cwd);
    await reopened.resume(cps.saved);
    const { conflicts } = await reopened.planRestore(first);
    expect(conflicts).toContain('ideas.md');
    await reopened.restore(first, { keep: ['ideas.md'] });
    expect(read('ideas.md')).toBe(IDEAS);
  });

  it('each of them, when there are several', async () => {
    const { at, put, read, turn, rewindKeeping, first } = await afterOneTurn();
    put('ideas.md', IDEAS);
    await turn(() => rmSync(at('ideas.md')));
    put('list.md', 'one\ntwo\n');
    put('more.md', 'and more\n');
    await turn(() => {
      rmSync(at('list.md'));
      rmSync(at('more.md'));
    });
    expect((await rewindKeeping(first)).sort()).toEqual(['ideas.md', 'list.md', 'more.md']);
    expect(['ideas.md', 'list.md', 'more.md'].map(read)).toEqual([IDEAS, 'one\ntwo\n', 'and more\n']);
  });

  it('but not a second time when the file it is asked about has the words', async () => {
    const { at, put, cps, turn, first } = await afterOneTurn();
    put('ideas.md', 'mine\n');
    await turn(() => {
      renameSync(at('ideas.md'), at('list.md'));
      put('list.md', 'mine, and then a good deal more that quail wrote\n');
    });
    expect((await cps.planRestore(first)).conflicts).toEqual(['list.md']);
  });

  it('and says so when a file and a folder of the same name cannot both come back', async () => {
    const { at, put, read, cps, turn, first } = await afterOneTurn();
    put('ideas', IDEAS);
    await turn(() => rmSync(at('ideas')));
    mkdirSync(at('ideas'));
    put('ideas/list.md', 'one\ntwo\n');
    await turn(() => rmSync(at('ideas'), { recursive: true }));
    const { conflicts } = await cps.planRestore(first);
    expect([...conflicts].sort()).toEqual(['ideas', 'ideas/list.md']);
    const refused = cps.restore(first, { keep: conflicts });
    await expect(refused).rejects.toThrow(/^Nothing was rewound: ideas\S* and ideas\S* can't both be put back/);
    await expect(refused).rejects.not.toThrow(/move it/);
    expect([read('made.md'), read('ideas')]).toEqual(['made by quail\n', 'none']);
  });

  it('and changes nothing when something stands where it was', async () => {
    const { at, put, read, cps, turn, first } = await afterOneTurn();
    mkdirSync(at('notes'));
    put('notes/ideas.md', IDEAS);
    await turn(() => rmSync(at('notes'), { recursive: true }));
    put('notes', 'a file of mine\n');
    const { conflicts } = await cps.planRestore(first);
    expect(conflicts.sort()).toEqual(['notes', 'notes/ideas.md']);
    await expect(cps.restore(first, { keep: conflicts })).rejects.toThrow(/^Nothing was rewound: notes\/ideas\.md/);
    expect([read('notes'), read('made.md')]).toEqual(['a file of mine\n', 'made by quail\n']);
  });
});

describe('a rewind does not bring up', () => {
  it('a file quail made and deleted', async () => {
    const { at, read, turn, rewindKeeping, first } = await afterOneTurn();
    await turn(() => rmSync(at('made.md')));
    expect(await rewindKeeping(first)).toEqual([]);
    expect(read('made.md')).toBe('none');
  });

  it.each(['between two turns', 'during a turn'])('a file its owner wrote and deleted %s', async (when) => {
    const { at, put, cps, turn, rewindKeeping, first } = await afterOneTurn();
    put('ideas.md', IDEAS);
    await turn(() => put('README.md', 'by quail\n'));
    if (when === 'during a turn') await cps.snapshot('turn 3', 2);
    rmSync(at('ideas.md'));
    if (when === 'during a turn') await cps.settle();
    await turn(() => put('made.md', 'again\n'));
    expect(await rewindKeeping(first)).toEqual([]);
  });

  it('the old name of a file quail renamed, whether or not it changed it too', async () => {
    const { at, put, read, turn, rewindKeeping, first } = await afterOneTurn();
    put('ideas.md', IDEAS);
    await turn(() => renameSync(at('ideas.md'), at('notes.md')));
    await turn(() => {
      renameSync(at('notes.md'), at('list.md'));
      put('list.md', IDEAS.replace('second', 'other'));
    });
    expect(await rewindKeeping(first)).toEqual(['list.md']);
    expect([read('ideas.md'), read('notes.md')]).toEqual(['none', 'none']);
  });

  it('a file that the checkpoint has, as its owner left it', async () => {
    const { at, read, turn, rewindKeeping, first } = await afterOneTurn();
    await turn(() => rmSync(at('plan.md')));
    expect(await rewindKeeping(first)).toEqual([]);
    expect(read('plan.md')).toBe('the plan\n');
  });

  it('an empty file', async () => {
    const { at, put, turn, rewindKeeping, first } = await afterOneTurn();
    put('empty.txt', '');
    await turn(() => rmSync(at('empty.txt')));
    expect(await rewindKeeping(first)).toEqual([]);
  });
});
