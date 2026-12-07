import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Checkpoints } from '../src/checkpoints';

/** A file of `bytes` zeros, sparse so the test writes almost nothing to disk. */
function sparseFile(path: string, bytes: number) {
  const fd = openSync(path, 'w');
  ftruncateSync(fd, bytes);
  closeSync(fd);
}

describe('checkpoints: which folders are snapshotted', () => {
  it('refuses a folder directly under home that is not a git repository, like ~/Downloads', () => {
    // The test setup points HOME at a temp directory.
    const downloads = join(homedir(), 'Downloads');
    mkdirSync(downloads, { recursive: true });
    expect(new Checkpoints(downloads).eligible).toBe(false);
    expect(new Checkpoints(homedir()).eligible).toBe(false);
  });

  it('accepts a git repository directly under home, and any deeper folder', () => {
    const project = join(homedir(), 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    expect(new Checkpoints(project).eligible).toBe(true);
    const deeper = join(homedir(), 'Documents', 'notes');
    mkdirSync(deeper, { recursive: true });
    expect(new Checkpoints(deeper).eligible).toBe(true);
  });
});

describe('checkpoints: what a snapshot leaves out', () => {
  it('skips archives, model weights, media and any file over 50 MB', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-big-'));
    writeFileSync(join(cwd, 'a.txt'), 'keep');
    const skipped = [
      'x.zip',
      'x.tar.gz',
      'x.tgz',
      'x.dmg',
      'x.iso',
      'm.gguf',
      'm.safetensors',
      'v.mp4',
      'v.mov',
      'v.mkv',
      's.mp3',
      's.wav',
      'x.tar',
    ];
    for (const f of skipped) writeFileSync(join(cwd, f), 'blob');
    mkdirSync(join(cwd, 'data'));
    sparseFile(join(cwd, 'data', 'huge.csv'), 51 * 1024 * 1024);
    sparseFile(join(cwd, 'data', '#[odd] *name!.csv'), 51 * 1024 * 1024); // matched literally, not as a pattern
    sparseFile(join(cwd, 'small.csv'), 1024);
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('one', 0);
    expect(cp).toBeDefined();
    // Delete everything, then rewind: only what the checkpoint holds comes back.
    for (const f of [...skipped, 'a.txt', 'small.csv', 'data/huge.csv', 'data/#[odd] *name!.csv']) rmSync(join(cwd, f));
    await cps.restore(cp!);
    expect(existsSync(join(cwd, 'a.txt'))).toBe(true);
    expect(existsSync(join(cwd, 'small.csv'))).toBe(true);
    expect(existsSync(join(cwd, 'data', 'huge.csv'))).toBe(false);
    expect(existsSync(join(cwd, 'data', '#[odd] *name!.csv'))).toBe(false);
    for (const f of skipped) expect(existsSync(join(cwd, f)), f).toBe(false);
  });
});

describe('checkpoints: names of changed files', () => {
  it('lists a changed file with a non-ASCII name as the plain path, not git’s quoted form', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-name-'));
    writeFileSync(join(cwd, 'café.txt'), 'before');
    const cps = new Checkpoints(cwd);
    const cp = await cps.snapshot('one', 0);
    writeFileSync(join(cwd, 'café.txt'), 'after');
    expect(await cps.changedSince(cp!)).toEqual(['M\tcafé.txt']);
  });
});

describe('checkpoints: a repository removed while the session is open', () => {
  it('rebuilds the repository on the next snapshot instead of warning about a git error', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cp-gone-'));
    writeFileSync(join(cwd, 'a.txt'), 'one');
    const cps = new Checkpoints(cwd);
    expect(await cps.snapshot('first', 0)).toBeDefined();
    // Housekeeping deletes the repository of an idle project; the session stays open.
    rmSync((cps as unknown as { gitDir: string }).gitDir, { recursive: true, force: true });
    writeFileSync(join(cwd, 'a.txt'), 'two');
    const cp = await cps.snapshot('second', 1);
    expect(cp).toBeDefined();
    expect(cps.takeWarning()).toBeUndefined();
  });
});
