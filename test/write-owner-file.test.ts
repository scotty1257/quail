import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Runs just before the no-overwrite write links its temp file into place: the window a racing writer has. */
const race = vi.hoisted(() => ({ beforeLink: undefined as undefined | (() => void) }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    link: async (from: string, to: string) => {
      race.beforeLink?.();
      return real.link(from, to);
    },
  };
});

const { undoLast, writeOwnerFile } = await import('../src/tools/edit');

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
let dir = '';
let conversation = '';
let n = 0;

/** Asks to write over `target`, which it answers with the file it would replace. */
async function askedAbout(target: string): Promise<string | undefined> {
  const asked = await writeOwnerFile(conversation, target, Buffer.from('any'));
  return 'exists' in asked ? asked.exists : undefined;
}

beforeEach(() => {
  dir = temp('quail-ownerfile-');
  race.beforeLink = undefined;
  n += 1;
  conversation = `owner-file-${n}`;
});

describe('writeOwnerFile', () => {
  it('creates a file, its folders too, and /undo removes it', async () => {
    const target = join(dir, 'a', 'b.html');
    expect(await writeOwnerFile(conversation, target, Buffer.from('new'))).toEqual({
      created: true,
    });
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect((await undoLast(conversation))?.ok).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it('answers exists for a file made between the check and the write, and leaves it and no temp file', async () => {
    const target = join(dir, 'b.html');
    race.beforeLink = () => writeFileSync(target, 'theirs');
    expect(await writeOwnerFile(conversation, target, Buffer.from('mine'))).toEqual({
      exists: undefined, // it can't say which file that was
    });
    expect(readFileSync(target, 'utf8')).toBe('theirs');
    expect(readdirSync(dir)).toEqual(['b.html']);
    expect(await undoLast(conversation)).toBeUndefined();
  });

  it('replaces the file it asked about, and /undo puts it back', async () => {
    const target = join(dir, 'b.html');
    writeFileSync(target, 'old');
    const replaces = await askedAbout(target);
    expect(await writeOwnerFile(conversation, target, Buffer.from('new'), { replaces })).toEqual({
      created: false,
    });
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect((await undoLast(conversation))?.ok).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('old');
  });

  it('refuses a fifo in the target place rather than waiting on it', async () => {
    const target = join(dir, 'pipe.html');
    execFileSync('mkfifo', [target]);
    await expect(writeOwnerFile(conversation, target, Buffer.from('x'), { replaces: 'any' })).rejects.toThrow(
      /isn't a regular file/,
    );
  });

  it('leaves nothing to undo when the file already holds those bytes', async () => {
    const target = join(dir, 'x.html');
    writeFileSync(target, 'same');
    const replaces = await askedAbout(target);
    expect(await writeOwnerFile(conversation, target, Buffer.from('same'), { replaces })).toEqual({
      created: false,
    });
    expect(await undoLast(conversation)).toBeUndefined();
  });

  it('refuses a symlink in the target place', async () => {
    const outside = temp('quail-ownerfile-out-');
    writeFileSync(join(outside, 'x.html'), 'theirs');
    const target = join(dir, 'x.html');
    symlinkSync(join(outside, 'x.html'), target);
    await expect(writeOwnerFile(conversation, target, Buffer.from('x'), { replaces: 'any' })).rejects.toThrow();
    expect(readFileSync(join(outside, 'x.html'), 'utf8')).toBe('theirs');
  });

  it('writes nothing when a folder on the way became a symlink after the check', async () => {
    const outside = temp('quail-ownerfile-out-');
    symlinkSync(outside, join(dir, 'd'));
    // The caller resolved d/a.html when d did not exist; now d leads out.
    await expect(writeOwnerFile(conversation, join(dir, 'd', 'a.html'), Buffer.from('x'))).rejects.toThrow(
      /moved while quail was writing/,
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it('writes nothing when the folder is swapped for a symlink just before the file goes in', async () => {
    const outside = temp('quail-ownerfile-out-');
    mkdirSync(join(dir, 'd'));
    race.beforeLink = () => {
      execFileSync('mv', [join(dir, 'd'), join(dir, 'gone')]);
      symlinkSync(outside, join(dir, 'd'));
    };
    // The temp file moved away with the real folder, so the link through the symlink finds nothing to link.
    await expect(writeOwnerFile(conversation, join(dir, 'd', 'a.html'), Buffer.from('x'))).rejects.toThrow();
    expect(readdirSync(outside)).toEqual([]);
    expect(await undoLast(conversation)).toBeUndefined();
  });
});
