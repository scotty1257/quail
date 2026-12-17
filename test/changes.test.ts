import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Checkpoint } from '../src/git/checkpoints';
import { type ChangesSource, fitPatch, readChanges } from '../src/interaction/changes';
import { cmdDiff } from '../src/interaction/slash/history';
import type { CommandContext } from '../src/interaction/slash/host';

const fileA = ['diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-v1', '+v2', ''].join('\n');
const fileB = ['diff --git a/b.txt b/b.txt', '--- a/b.txt', '+++ b/b.txt', '@@ -1 +1 @@', '-x', '+y', ''].join('\n');

describe('fitPatch', () => {
  it('leaves a patch that fits as it is', () => {
    const patch = fileA + fileB;
    expect(fitPatch(patch, Buffer.byteLength(patch))).toEqual({ patch, truncated: false });
  });

  it('cuts at the last whole file that fits', () => {
    const patch = fileA + fileB;
    expect(fitPatch(patch, Buffer.byteLength(patch) - 1)).toEqual({ patch: fileA, truncated: true });
    expect(fitPatch(patch, Buffer.byteLength(fileA) + 3)).toEqual({ patch: fileA, truncated: true });
  });

  it('cuts the first file at a line when even it does not fit', () => {
    const { patch, truncated } = fitPatch(fileA + fileB, 40);
    expect(truncated).toBe(true);
    expect(patch).toBe('diff --git a/a.txt b/a.txt\n--- a/a.txt\n');
    expect(Buffer.byteLength(patch)).toBeLessThanOrEqual(40);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const wide = ['diff --git a/é.txt b/é.txt', '@@ -1 +1 @@', `+${'é'.repeat(20)}`, ''].join('\n');
    const patch = wide + fileB;
    // As characters the whole patch would fit in this many; as bytes it does not.
    expect(fitPatch(patch, patch.length)).toEqual({ patch: wide, truncated: true });
  });

  it('gives nothing when not even a line fits', () => {
    expect(fitPatch(fileA, 3)).toEqual({ patch: '', truncated: true });
  });
});

/** A file history with these checkpoints, whose diffSince names the checkpoint it was asked about. */
function history(labels: string[], diff = (cp: Checkpoint) => `diff --git a/${cp.label} b/${cp.label}\n`) {
  const checkpoints = labels.map((label, i) => ({ sha: `sha${i}`, label, messageCount: i, time: i }));
  return { checkpoints: vi.fn(async () => checkpoints), diffSince: vi.fn(async (cp: Checkpoint) => diff(cp)) };
}

const notARepo = () => mkdtempSync(join(tmpdir(), 'quail-changes-'));

describe('readChanges', () => {
  it('compares this session with its first checkpoint, and the last turn with its last', async () => {
    const s: ChangesSource = { cwd: notARepo(), history: history(['first', 'second', 'last']) };
    expect(await readChanges(s, 'session')).toEqual({
      heading: 'Changes this session',
      patch: 'diff --git a/first b/first\n',
    });
    expect(await readChanges(s, 'turn')).toEqual({
      heading: 'Changes since the start of “last”',
      patch: 'diff --git a/last b/last\n',
    });
  });

  it('says there are no changes when the patch is empty', async () => {
    const s = { cwd: notARepo(), history: history(['first'], () => '\n') };
    expect(await readChanges(s, 'session')).toEqual({ heading: 'No changes this session', patch: '' });
    expect(await readChanges(s, 'turn')).toEqual({ heading: 'No changes since the start of “first”', patch: '' });
  });

  it('says there is nothing to compare against with no checkpoints outside a git repository', async () => {
    const s = { cwd: notARepo(), history: history([]) };
    expect(await readChanges(s, 'session')).toEqual({
      heading: 'Nothing to compare against: no checkpoints yet and this is not a git repository',
      patch: '',
    });
    expect((await readChanges(s, 'git')).heading).toBe('Not a git repository (or no commits yet)');
    expect(s.history.checkpoints).toHaveBeenCalledTimes(1);
  });

  it('lets a failure through for the caller to report', async () => {
    const s = {
      cwd: notARepo(),
      history: {
        checkpoints: async () => [{ sha: 's', label: 'x', messageCount: 0, time: 0 }],
        diffSince: async () => {
          throw new Error('the shadow repository is locked');
        },
      },
    };
    await expect(readChanges(s, 'session')).rejects.toThrow('the shadow repository is locked');
  });
});

describe('/diff', () => {
  function run(arg: string, h: ReturnType<typeof history> | ChangesSource['history']) {
    const notice = vi.fn();
    const diff = vi.fn();
    const host = { session: () => ({ cwd: notARepo(), history: h }), notice, diff };
    return cmdDiff({ host, arg } as unknown as CommandContext).then(() => ({ notice, diff }));
  }

  it('heads the patch with what it covers, then shows it', async () => {
    const { notice, diff } = await run('turn', history(['one', 'two']));
    expect(notice).toHaveBeenCalledWith('Changes since the start of “two”', 'info');
    expect(diff).toHaveBeenCalledWith('diff --git a/two b/two\n');
  });

  it('says so when nothing changed, and shows no patch', async () => {
    const { notice, diff } = await run(
      '',
      history(['one'], () => ''),
    );
    expect(notice).toHaveBeenCalledWith('No changes this session', 'info');
    expect(diff).not.toHaveBeenCalled();
  });

  it('reports a failure as an error', async () => {
    const failing = {
      checkpoints: async () => [{ sha: 's', label: 'x', messageCount: 0, time: 0 }],
      diffSince: async () => {
        throw new Error('locked');
      },
    };
    const { notice, diff } = await run('', failing);
    expect(notice).toHaveBeenCalledWith("Couldn't get the diff: locked", 'error');
    expect(diff).not.toHaveBeenCalled();
  });
});
